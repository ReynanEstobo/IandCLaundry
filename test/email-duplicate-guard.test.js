// Panel comment 103: a repeated submission or status change sends one email only.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { configureRuntimeEnv, database } from '../backend/config/supabase.js'
import { orderEmailEvent, retryEmailDelivery, sendAuditedEmail } from '../backend/controllers/notificationController.js'

const admin = { role: 'admin', staffId: 'admin-a' }
const ORDER = { id: 'order-1', order_number: 'IC-1', branch_id: 'b1', branch: 'Main', order_items: [] }

// A small in-memory database: the delivery audit, the claims table with a
// unique key, and one order. `slowSend` lets two sends overlap.
function fakeShop(t, { relayFails = 0, slowSend = false } = {}) {
  const audit = []
  const claims = new Map()
  let sends = 0
  let failuresLeft = relayFails
  const originalFrom = database.from
  t.after(() => { database.from = originalFrom; configureRuntimeEnv(null) })
  configureRuntimeEnv({ GOOGLE_APPS_SCRIPT_EMAIL_URL: 'https://relay.example.test', EMAIL_RELAY_SECRET: 'secret' })
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async () => {
    if (slowSend) await new Promise(resolve => setTimeout(resolve, 20))
    if (failuresLeft > 0) { failuresLeft -= 1; return Response.json({ success: false }, { status: 500 }) }
    sends += 1
    return Response.json({ success: true })
  }
  database.from = table => {
    const filters = []
    let inserted = null
    let deleting = false
    const run = single => {
      if (table === 'orders') return { data: single ? ORDER : [ORDER], error: null }
      if (table === 'email_send_claims') {
        if (deleting) { for (const [key, value] of filters) if (key === 'dedupe_key') claims.delete(value); return { data: null, error: null } }
        if (claims.has(inserted.dedupe_key)) return { data: null, error: { code: '23505', message: 'duplicate key' } }
        claims.set(inserted.dedupe_key, inserted)
        return { data: null, error: null }
      }
      if (inserted) {
        const row = { id: `audit-${audit.length + 1}`, attempted_at: new Date(Date.now() + audit.length).toISOString(), ...inserted }
        audit.push(row)
        return { data: single ? { id: row.id } : [row], error: null }
      }
      const rows = audit.filter(row => filters.every(([key, value, op]) => (op === 'in' ? value.includes(row[key]) : row[key] === value)))
      return { data: single ? rows[0] || null : rows, error: null }
    }
    const query = {
      select: () => query, order: () => query, range: () => query, limit: () => query, gte: () => query, lte: () => query,
      eq: (key, value) => { filters.push([key, value]); return query },
      in: (key, value) => { filters.push([key, value, 'in']); return query },
      insert: row => { inserted = row; return query },
      delete: () => { deleting = true; return query },
      single: async () => run(true), maybeSingle: async () => run(true),
      then: (resolve, reject) => Promise.resolve(run(false)).then(resolve, reject),
    }
    return query
  }
  return { audit, claims, sent: () => sends }
}

const email = (type, to = 'ana@example.com') => ({ to, subject: 'Subject', body: 'Body', orderId: ORDER.id, notificationType: type })

test('the same order-received email is sent once, even when the request is repeated', async t => {
  const shop = fakeShop(t)
  const first = await sendAuditedEmail(email('order_received'), admin)
  assert.equal(first.success, true)
  assert.equal(first.duplicate, undefined)
  const second = await sendAuditedEmail(email('order_received'), admin)
  assert.equal(second.duplicate, true)
  assert.match(second.message, /already sent to ana@example.com/)
  assert.equal(shop.sent(), 1)
  assert.equal(shop.audit.length, 1, 'a refused duplicate is not a delivery attempt')
})

test('two requests at the same moment send one email', async t => {
  const shop = fakeShop(t, { slowSend: true })
  const results = await Promise.all([sendAuditedEmail(email('ready_for_pickup'), admin), sendAuditedEmail(email('ready_for_pickup'), admin)])
  assert.equal(shop.sent(), 1)
  assert.equal(results.filter(result => result.duplicate).length, 1)
})

test('an order moved back and made ready again gets a new ready email after the correction', async t => {
  const shop = fakeShop(t)
  await sendAuditedEmail(email('ready_for_pickup'), admin)
  assert.equal((await sendAuditedEmail(email('ready_for_pickup'), admin)).duplicate, true)
  await sendAuditedEmail(email('ready_correction'), admin)
  assert.equal((await sendAuditedEmail(email('ready_correction'), admin)).duplicate, true, 'one correction per ready email')
  const again = await sendAuditedEmail(email('ready_for_pickup'), admin)
  assert.equal(again.duplicate, undefined)
  assert.equal(shop.sent(), 3)
})

test('a corrected address still gets the email, and custom emails are not limited', async t => {
  const shop = fakeShop(t)
  await sendAuditedEmail(email('order_received', 'ana@exmaple.com'), admin)
  assert.equal((await sendAuditedEmail(email('order_received', 'ana@example.com'), admin)).duplicate, undefined)
  assert.equal((await sendAuditedEmail(email('order_received', 'ANA@example.com'), admin)).duplicate, true, 'the address is compared without case')
  await sendAuditedEmail({ ...email('manual'), orderId: null }, admin)
  await sendAuditedEmail({ ...email('manual'), orderId: null }, admin)
  assert.equal(shop.sent(), 4)
})

test('a failed email releases its claim, so it can be retried and sent once', async t => {
  const shop = fakeShop(t, { relayFails: 1 })
  await assert.rejects(sendAuditedEmail(email('order_received'), admin))
  assert.equal(shop.claims.size, 0)
  const failed = shop.audit.find(row => row.status === 'failed')
  const retried = await retryEmailDelivery({ deliveryId: failed.id }, admin)
  assert.equal(retried.success, true)
  assert.equal(shop.sent(), 1)
  assert.equal((await sendAuditedEmail(email('order_received'), admin)).duplicate, true)
})

test('event keys follow the ready cycle', () => {
  const at = (type, minute) => ({ notification_type: type, recipient_email: 'a@x.com', attempted_at: `2026-12-11T00:0${minute}:00Z` })
  assert.equal(orderEmailEvent('ready_for_pickup', 'o', 'a@x.com', []).key, 'ready_for_pickup:o:a@x.com:0')
  const history = [at('order_received', 0), at('ready_for_pickup', 1), at('ready_correction', 2)]
  assert.equal(orderEmailEvent('ready_for_pickup', 'o', 'A@x.com', history).key, 'ready_for_pickup:o:a@x.com:1')
  assert.equal(orderEmailEvent('ready_for_pickup', 'o', 'a@x.com', history).earlier, null)
  assert.ok(orderEmailEvent('order_received', 'o', 'a@x.com', history).earlier)
})

test('the claims table refuses a second claim for the same email', async t => {
  const db = new PGlite()
  t.after(() => db.close())
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated;
    CREATE TABLE orders (id UUID PRIMARY KEY); CREATE TABLE staff (id UUID PRIMARY KEY);`)
  const sql = await readFile(new URL('../supabase_migrations/20261211_zz_email_duplicate_guard.sql', import.meta.url), 'utf8')
  await db.exec(sql)
  await db.exec(sql)
  await db.query("INSERT INTO email_send_claims (dedupe_key, notification_type) VALUES ('order_received:o:a@x.com', 'order_received')")
  await assert.rejects(db.query("INSERT INTO email_send_claims (dedupe_key, notification_type) VALUES ('order_received:o:a@x.com', 'order_received')"), /duplicate key/)
})
