import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { database } from '../backend/config/supabase.js'
import { mergeCustomers } from '../backend/controllers/customerController.js'
import { describeAuditEvent, restoreRecord } from '../backend/controllers/auditController.js'

// Panel comment 97: an administrator can merge two records of one customer,
// with a reason, in one database transaction that is audited.

const admin = { role: 'admin', staffId: 'admin-1' }

function stubRpc(t, reply = { data: { id: 'keep' }, error: null }) {
  const original = database.rpc
  t.after(() => { database.rpc = original })
  const calls = []
  database.rpc = async (name, args) => { calls.push({ name, args }); return reply }
  return calls
}

test('only an administrator can merge, and a reason and two different records are required', async t => {
  const calls = stubRpc(t)
  const body = { keepId: 'keep', removeId: 'dup', reason: 'Registered again with a new number' }
  await assert.rejects(mergeCustomers(body, { role: 'staff', staffId: 's1' }), error => error.status === 403)
  await assert.rejects(mergeCustomers({ ...body, reason: '  ' }, admin), /reason/)
  await assert.rejects(mergeCustomers({ ...body, removeId: 'keep' }, admin), /two different/)
  await assert.rejects(mergeCustomers({ ...body, reason: 'x'.repeat(501) }, admin), /500/)
  assert.equal(calls.length, 0)

  await mergeCustomers(body, admin)
  assert.deepEqual(calls, [{ name: 'merge_customers', args: { p_keep_id: 'keep', p_remove_id: 'dup', p_staff_id: 'admin-1', p_reason: 'Registered again with a new number' } }])
})

test('a database refusal is shown to the administrator', async t => {
  stubRpc(t, { data: null, error: { message: 'The duplicate record is already archived' } })
  await assert.rejects(mergeCustomers({ keepId: 'a', removeId: 'b', reason: 'dup' }, admin), /already archived/)
})

test('the Audit Log names both records, the orders moved and the reason', () => {
  const text = describeAuditEvent({
    action: 'customer_merged', table_name: 'customers', reason: 'Same customer, new number.',
    before_data: { kept: { name: 'Ana Cruz', phone: '09171234567' }, merged: { name: 'Ana C.', phone: '09181234567' } },
    after_data: { orders_moved: 14 },
  })
  assert.equal(text, 'Customer Ana C. (09181234567) was merged into Ana Cruz (09171234567); 14 orders moved. Reason: Same customer, new number.')
})

test('a merged record cannot be restored as a second, empty customer', async t => {
  const originalFrom = database.from
  t.after(() => { database.from = originalFrom })
  database.from = () => {
    const query = {}
    for (const method of ['select', 'eq', 'not', 'is', 'neq', 'limit']) query[method] = () => query
    query.maybeSingle = async () => ({ data: { id: 'dup', phone: '09181234567', deleted_at: '2026-12-11', merged_into_customer_id: 'keep' }, error: null })
    return query
  }
  await assert.rejects(restoreRecord({ table: 'customers', id: 'dup' }, admin), error => error.status === 409 && /merged/.test(error.message))
})

test('the merge migration moves every table that points to a customer and locks the records', async () => {
  const sql = await readFile(new URL('../supabase_migrations/20261211_z_admin_customer_merge.sql', import.meta.url), 'utf8')
  for (const table of ['orders', 'loyalty_rewards', 'customer_branches']) assert.match(sql, new RegExp(`public\\.${table}`))
  assert.match(sql, /FOR UPDATE/)
  assert.match(sql, /'customer_merged'/)
  assert.match(sql, /merged_into_customer_id = p_keep_id/)
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.merge_customers\(uuid, uuid, uuid, text\) TO service_role/)
  assert.doesNotMatch(sql, /TO (anon|authenticated)/)
})
