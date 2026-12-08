import assert from 'node:assert/strict'
import test from 'node:test'
import {
  dataOrigin,
  isClientServiceRecord,
  isLiveOperationalRecord,
  isVerifiedAggregateRecord,
} from '../frontend/src/utils/analyticsMetrics.js'

test('legacy and new operational records default to live analytics', () => {
  assert.equal(dataOrigin({}), 'live')
  assert.equal(isLiveOperationalRecord({ data_origin: 'live' }), true)
  assert.equal(isVerifiedAggregateRecord({ data_origin: 'live' }), true)
  assert.equal(isClientServiceRecord({ data_origin: 'live' }), true)
})

test('client logbook records count for totals and service demand, not customer or turnaround indicators', () => {
  const record = { data_origin: 'client_logbook' }
  assert.equal(isVerifiedAggregateRecord(record), true)
  assert.equal(isClientServiceRecord(record), true)
  assert.equal(isLiveOperationalRecord(record), false)
})

test('demo records are excluded from every analytics view', () => {
  const record = { data_origin: 'demo' }
  assert.equal(isVerifiedAggregateRecord(record), false)
  assert.equal(isClientServiceRecord(record), false)
  assert.equal(isLiveOperationalRecord(record), false)
})
