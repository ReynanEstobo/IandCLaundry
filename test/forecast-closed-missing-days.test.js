import assert from 'node:assert/strict'
import test from 'node:test'
import { configureRuntimeEnv } from '../backend/config/supabase.js'
import { generateForecast, HIGH_SUFFICIENCY_MIN_COMPLETENESS } from '../backend/services/aiService.js'
import { closedDatesFor, forecastHistory, localTrendForecast } from '../frontend/src/services/revenueForecast.js'
import { forecastPeak } from '../frontend/src/utils/forecastPeak.js'

// Panel comments 121, 123 and 131: missing records are not zero-order days,
// closed days are left out, and "high" data sufficiency needs a nearly
// complete history.

const isoDay = offset => new Date(Date.UTC(2026, 7, 1 + offset)).toISOString().slice(0, 10)

function mockGemini(t, reply) {
  configureRuntimeEnv({ GEMINI_API_KEY: 'test-key' })
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original; configureRuntimeEnv(null) })
  const prompts = []
  globalThis.fetch = async (_url, options) => {
    const prompt = JSON.parse(options.body).contents.at(-1).parts.map(part => part.text).join('')
    prompts.push(prompt)
    return Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(reply(prompt)) }] }, finishReason: 'STOP' }] })
  }
  return prompts
}

const sentHistory = prompt => JSON.parse(/Historical observations: (\[.*?\])\n/s.exec(prompt)[1])
const sentDates = prompt => JSON.parse(/Forecast dates: (\[.*?\])/s.exec(prompt)[1])

test('the browser marks open days with no record as missing, and closed days as closed', () => {
  const orders = []
  for (let i = 0; i < 10; i += 1) {
    if (i === 3 || i === 4) continue // no record: damaged logbook page
    for (let n = 0; n < 5; n += 1) orders.push({ id: `${i}-${n}`, status: 'released', branch: 'Main - Brgy 7', created_at: `${isoDay(i)}T09:00:00` })
  }
  const closures = [{ branch: 'Main - Brgy 7', date: isoDay(4), reason: 'Closed' }]
  const period = { start: new Date(`${isoDay(0)}T00:00:00`), end: new Date(`${isoDay(9)}T23:00:00`) }
  const history = forecastHistory(orders, [], period, 'weekly', new Date(`${isoDay(10)}T08:00:00`), { closures, branch: 'Main - Brgy 7' })
  assert.equal(history.find(d => d.date === isoDay(3)).status, 'missing')
  assert.equal(history.find(d => d.date === isoDay(4)).status, 'closed')
  assert.equal(history.filter(d => !d.status).length, 8)

  // The local estimate averages recorded days only: 5 orders a day, not 4.
  assert.equal(localTrendForecast(history, 'weekly', new Date(`${isoDay(10)}T08:00:00`))[0].predictedOrders, 5)
})

test('in the all-branches view a day is missing when one recording branch has no orders', () => {
  const orders = []
  for (let i = 0; i < 4; i += 1) {
    orders.push({ id: `a${i}`, status: 'released', branch: 'Main - Brgy 7', created_at: `${isoDay(i)}T09:00:00` })
    if (i !== 2) orders.push({ id: `b${i}`, status: 'released', branch: '3rd Branch - Nasugbu', created_at: `${isoDay(i)}T10:00:00` })
  }
  const period = { start: new Date(`${isoDay(0)}T00:00:00`), end: new Date(`${isoDay(3)}T23:00:00`) }
  const history = forecastHistory(orders, [], period, 'weekly', new Date(`${isoDay(4)}T08:00:00`), { branch: 'all' })
  assert.equal(history.find(d => d.date === isoDay(2)).status, 'missing', 'a partial total is not the whole business')
  // A branch closed that day does not make the total incomplete.
  const closed = forecastHistory(orders, [], period, 'weekly', new Date(`${isoDay(4)}T08:00:00`), {
    branch: 'all', closures: [{ branch: '3rd Branch - Nasugbu', date: isoDay(2) }],
  })
  assert.equal(closed.find(d => d.date === isoDay(2)).status, undefined)
})

test('closed and missing days are not sent to Gemini; closed forecast dates get no estimate', async t => {
  const history = Array.from({ length: 40 }, (_, i) => ({ date: isoDay(i), orders: 10 + (i % 3), revenue: 3000 + i }))
  history[5] = { ...history[5], orders: 0, revenue: 0, status: 'missing' }
  history[6] = { ...history[6], orders: 0, revenue: 0, status: 'closed' }
  const forecastDates = [isoDay(41), isoDay(42), isoDay(43)]
  const prompts = mockGemini(t, prompt => ({
    predictions: sentDates(prompt).map(date => ({ date, predictedRevenue: 3300, predictedOrders: 11, confidence: 'medium' })),
    insights: [], method: 'test',
  }))
  const result = await generateForecast({ history, forecastDates, closedDates: [isoDay(42)], branch: 'Main - Brgy 7', range: 'weekly' })
  const sent = sentHistory(prompts[0])
  assert.equal(sent.length, 38)
  assert.ok(!sent.some(d => d.date === isoDay(5) || d.date === isoDay(6)))
  assert.ok(sent.every(d => !('status' in d)))
  assert.deepEqual(sentDates(prompts[0]), [isoDay(41), isoDay(43)])
  assert.deepEqual(result.predictions.map(p => p.date), forecastDates)
  const closedDay = result.predictions[1]
  assert.equal(closedDay.closed, true)
  assert.equal(closedDay.predictedOrders, 0)
})

test('a closed day cannot be the forecast peak', () => {
  const points = [
    { date: 'Mon', predictedOrders: 10 },
    { date: 'Tue', predictedOrders: 30, closed: true },
    { date: 'Wed', predictedOrders: 20 },
    { date: 'Thu', predictedOrders: 10 },
  ]
  const peak = forecastPeak(points)
  assert.equal(peak.label, 'Wed')
  assert.equal(peak.index, 2, 'the index still points into the full list for the chart')
})

test('high data sufficiency needs at least 90% of open days recorded (the Calzada case)', async t => {
  assert.equal(HIGH_SUFFICIENCY_MIN_COMPLETENESS, 0.9)
  // 131 open days, 34 without records, steady orders on the rest.
  const history = Array.from({ length: 131 }, (_, i) => (i % 4 === 0 && i < 136
    ? { date: isoDay(i), orders: 0, revenue: 0, status: 'missing' }
    : { date: isoDay(i), orders: 8, revenue: 2400 + (i % 5) }))
  assert.equal(history.filter(d => d.status === 'missing').length, 33)
  history[1] = { ...history[1], orders: 0, revenue: 0, status: 'missing' }
  const forecastDates = [isoDay(140), isoDay(141)]
  mockGemini(t, () => ({
    predictions: forecastDates.map(date => ({ date, predictedRevenue: 2400, predictedOrders: 8, confidence: 'high' })),
    insights: [], method: 'test',
  }))
  const incomplete = await generateForecast({ history, forecastDates, branch: '2nd Branch - Brgy Calzada', range: 'weekly' })
  assert.ok(incomplete.completeness < 0.9)
  assert.deepEqual(incomplete.predictions.map(p => p.confidence), ['medium', 'medium'])

  // The same number of recorded days with no gaps can be high.
  const complete = Array.from({ length: 97 }, (_, i) => ({ date: isoDay(i), orders: 8, revenue: 2400 + (i % 7) }))
  const full = await generateForecast({ history: complete, forecastDates: [isoDay(100), isoDay(101)], branch: 'x', range: 'weekly', refresh: true })
  assert.equal(full.completeness, 1)
  assert.deepEqual(full.predictions.map(p => p.confidence), ['high', 'high'])
})

test('a closure for all branches applies to every branch; branch closures only to that branch', () => {
  const closures = [{ branch: 'all', date: '2026-11-01' }, { branch: 'Main - Brgy 7', date: '2026-11-05' }]
  assert.deepEqual(closedDatesFor(closures, 'Main - Brgy 7', ['2026-11-01', '2026-11-05', '2026-11-06']), ['2026-11-01', '2026-11-05'])
  assert.deepEqual(closedDatesFor(closures, '3rd Branch - Nasugbu', ['2026-11-01', '2026-11-05']), ['2026-11-01'])
  assert.deepEqual(closedDatesFor(closures, 'all', ['2026-11-01', '2026-11-05']), ['2026-11-01'])
})
