import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'

const MAIN = '00000000-0000-0000-0000-00000000000a'
const ADMIN = '00000000-0000-0000-0000-0000000000a0'
const STAFF = '00000000-0000-0000-0000-0000000000a1'
const OTHER_STAFF = '00000000-0000-0000-0000-0000000000a2'
const OTHER_BRANCH = '00000000-0000-0000-0000-00000000000b'

// Only the tables and triggers the correction migration touches.
async function database(t) {
  const db = new PGlite()
  t.after(() => db.close())
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TABLE public.staff (id uuid PRIMARY KEY, role text, branch_id uuid, deleted_at timestamptz);
    INSERT INTO public.staff VALUES ('${ADMIN}', 'admin', NULL, NULL), ('${STAFF}', 'staff', '${MAIN}', NULL),
      ('${OTHER_STAFF}', 'staff', '${OTHER_BRANCH}', NULL);
    CREATE TABLE public.settings (status_undo_seconds integer);
    INSERT INTO public.settings VALUES (60);
    CREATE TABLE public.orders (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_number text, status text,
      branch_id uuid, total_price numeric(12,2), amount_paid numeric(12,2) DEFAULT 0, payment_status text DEFAULT 'unpaid',
      last_updated_by_staff_id uuid);
    CREATE TABLE public.payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL REFERENCES public.orders(id),
      amount numeric(12,2) NOT NULL CHECK (amount > 0), payment_method text NOT NULL, payment_status text NOT NULL,
      payment_date timestamptz, paid_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now(), received_by_staff_id uuid,
      source text NOT NULL DEFAULT 'release_collection', updated_at timestamptz);
    CREATE FUNCTION public.prevent_payment_ledger_mutation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'append-only'; END $$;
    CREATE TRIGGER tr_payments_append_only BEFORE UPDATE OR DELETE ON public.payments
      FOR EACH ROW EXECUTE FUNCTION public.prevent_payment_ledger_mutation();
    CREATE TABLE public.audit_logs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), action text, event_type text, event_category text,
      table_name text, record_id uuid, actor_staff_id uuid, branch_id uuid, before_data jsonb, after_data jsonb,
      reason text, source text, CONSTRAINT audit_logs_action_check CHECK (action IN ('insert')));
    CREATE TABLE public.inventory_items (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, unit text,
      current_stock numeric, branch_id uuid, deleted_at timestamptz);
    CREATE TABLE public.inventory_adjustments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), item_id uuid NOT NULL,
      order_id uuid, branch_id uuid, quantity_change numeric NOT NULL, reason text NOT NULL, created_by_staff_id uuid,
      created_at timestamptz NOT NULL DEFAULT now());
  `)
  await db.exec(await readFile(new URL('../supabase_migrations/20261210_payment_and_stock_corrections.sql', import.meta.url), 'utf8'))
  await db.exec(await readFile(new URL('../supabase_migrations/20261210_z_staff_payment_correction_window.sql', import.meta.url), 'utf8'))
  return db
}

async function paidOrder(db, total, payments) {
  const { rows: [order] } = await db.query(
    `INSERT INTO public.orders(order_number, status, branch_id, total_price) VALUES ('IC-1', 'released', $1, $2) RETURNING id`, [MAIN, total])
  for (const [amount, paidAt] of payments) {
    await db.query(`INSERT INTO public.payments(order_id, amount, payment_method, payment_status, paid_at, received_by_staff_id)
      VALUES ($1, $2, 'cash', 'partial', $3, $4)`, [order.id, amount, paidAt, STAFF])
  }
  return order.id
}
const correct = (db, paymentId, staffId, amount, reason) =>
  db.query('SELECT * FROM public.correct_order_payment($1, $2, $3, $4)', [paymentId, staffId, amount, reason])

test('an administrator corrects a payment; the wrong entry is kept and the correct amount keeps its date', async t => {
  const db = await database(t)
  const orderId = await paidOrder(db, 220, [[220, '2026-12-01T03:00:00Z']])
  const { rows: [order0] } = await db.query('SELECT amount_paid, payment_status FROM public.orders WHERE id = $1', [orderId])
  assert.equal(Number(order0.amount_paid), 220)
  assert.equal(order0.payment_status, 'paid')
  const { rows: [wrong] } = await db.query('SELECT id FROM public.payments WHERE order_id = $1', [orderId])

  const { rows: [order] } = await correct(db, wrong.id, ADMIN, 200, 'Cash counted short by 20')
  assert.equal(Number(order.amount_paid), 200)
  assert.equal(order.payment_status, 'partial')

  const { rows: entries } = await db.query('SELECT * FROM public.payments WHERE order_id = $1 ORDER BY amount DESC', [orderId])
  assert.equal(entries.length, 2, 'the wrong entry stays on record')
  assert.equal(Number(entries[0].amount), 220)
  assert.ok(entries[0].voided_at)
  assert.equal(entries[0].voided_by_staff_id, ADMIN)
  assert.equal(entries[0].void_reason, 'Cash counted short by 20')
  assert.equal(Number(entries[1].amount), 200)
  assert.equal(entries[1].voided_at, null)
  assert.equal(entries[1].corrects_payment_id, wrong.id)
  assert.equal(new Date(entries[1].paid_at).toISOString(), '2026-12-01T03:00:00.000Z', 'same payment date as the wrong entry')

  const { rows: audit } = await db.query(`SELECT * FROM public.audit_logs WHERE action = 'payment_corrected'`)
  assert.equal(audit.length, 1)
  assert.equal(audit[0].reason, 'Cash counted short by 20')
  assert.equal(audit[0].actor_staff_id, ADMIN)
  assert.equal(Number(audit[0].before_data.payment_amount), 220)
  assert.equal(Number(audit[0].after_data.amount_paid), 200)

  await assert.rejects(correct(db, wrong.id, ADMIN, 210, 'again'), /already corrected/)
})

test('a payment recorded by mistake is corrected to zero', async t => {
  const db = await database(t)
  const orderId = await paidOrder(db, 300, [[100, '2026-12-01T03:00:00Z'], [100, '2026-12-02T03:00:00Z']])
  const { rows: [second] } = await db.query('SELECT id FROM public.payments WHERE order_id = $1 ORDER BY paid_at DESC LIMIT 1', [orderId])
  const { rows: [order] } = await correct(db, second.id, ADMIN, 0, 'Recorded twice')
  assert.equal(Number(order.amount_paid), 100)
  const { rows: [{ count }] } = await db.query('SELECT count(*)::int AS count FROM public.payments WHERE order_id = $1', [orderId])
  assert.equal(count, 2, 'no new entry is added for a zero amount')
})

test('payment corrections need a reason, and stay within the order total', async t => {
  const db = await database(t)
  const orderId = await paidOrder(db, 220, [[200, '2026-12-01T03:00:00Z']])
  const { rows: [entry] } = await db.query('SELECT id FROM public.payments WHERE order_id = $1', [orderId])
  await assert.rejects(correct(db, entry.id, ADMIN, 180, '   '), /reason/)
  await assert.rejects(correct(db, entry.id, ADMIN, 250, 'Too much'), /more than the order total/)
  await assert.rejects(correct(db, entry.id, ADMIN, 200, 'Same'), /same as the recorded amount/)
  await db.query(`UPDATE public.orders SET status = 'cancelled' WHERE id = $1`, [orderId])
  await assert.rejects(correct(db, entry.id, ADMIN, 180, 'Short'), /cancelled/)
  await assert.rejects(db.query('UPDATE public.payments SET amount = 1 WHERE id = $1', [entry.id]), /append-only/)
})

test('a stock correction needs an administrator and a reason, and records the stock before and after', async t => {
  const db = await database(t)
  const { rows: [item] } = await db.query(
    `INSERT INTO public.inventory_items(name, unit, current_stock, branch_id) VALUES ('Ariel', 'sachets', 53, $1) RETURNING id`, [MAIN])
  const run = (staffId, stock, reason) => db.query('SELECT * FROM public.correct_inventory_stock($1, $2, $3, $4)', [item.id, staffId, stock, reason])
  await assert.rejects(run(STAFF, 51, 'Recount'), /Only an administrator/)
  await assert.rejects(run(ADMIN, 51, ''), /reason/)
  await assert.rejects(run(ADMIN, -1, 'Recount'), /0 or more/)
  await assert.rejects(run(ADMIN, 53, 'Recount'), /same as the current stock/)
  const { rows: [updated] } = await run(ADMIN, 51, 'Recount found 2 fewer')
  assert.equal(Number(updated.current_stock), 51)
  const { rows: [adjustment] } = await db.query('SELECT * FROM public.inventory_adjustments WHERE item_id = $1', [item.id])
  assert.equal(Number(adjustment.stock_before), 53)
  assert.equal(Number(adjustment.stock_after), 51)
  assert.equal(Number(adjustment.quantity_change), -2)
  assert.equal(adjustment.reason, 'Recount found 2 fewer')
  assert.equal(adjustment.created_by_staff_id, ADMIN)
})

test('staff correct only their own payment, at their branch, within the correction window', async t => {
  const db = await database(t)
  const { rows: [{ staff_payment_correction_minutes: minutes }] } = await db.query('SELECT staff_payment_correction_minutes FROM public.settings')
  assert.equal(minutes, 10, 'the window starts at 10 minutes')
  await assert.rejects(db.query('UPDATE public.settings SET staff_payment_correction_minutes = 0'), /check/)

  const orderId = await paidOrder(db, 300, [[100, '2026-12-01T03:00:00Z'], [80, '2026-12-01T04:00:00Z']])
  const { rows: [first, second] } = await db.query('SELECT id FROM public.payments WHERE order_id = $1 ORDER BY paid_at', [orderId])
  await db.query(`INSERT INTO public.payments(order_id, amount, payment_method, payment_status, received_by_staff_id)
    VALUES ($1, 50, 'cash', 'partial', $2)`, [orderId, ADMIN])
  const { rows: [byAdmin] } = await db.query('SELECT id FROM public.payments WHERE received_by_staff_id = $1', [ADMIN])

  await assert.rejects(correct(db, byAdmin.id, STAFF, 40, 'Short'), /payment you recorded yourself/)
  await assert.rejects(correct(db, first.id, OTHER_STAFF, 90, 'Short'), /your branch/)

  const { rows: [order] } = await correct(db, second.id, STAFF, 70, 'Counted 10 short')
  assert.equal(Number(order.amount_paid), 220)
  const { rows: [fixed] } = await db.query('SELECT * FROM public.payments WHERE corrects_payment_id = $1', [second.id])
  assert.equal(fixed.source, 'staff_correction')
  await assert.rejects(correct(db, fixed.id, STAFF, 60, 'Again'), /payment you recorded yourself/, 'staff cannot re-correct a correction')
  const { rows: [audit] } = await db.query(`SELECT * FROM public.audit_logs WHERE action = 'payment_corrected'`)
  assert.equal(audit.actor_staff_id, STAFF)
  assert.equal(audit.source, 'staff_correction')

  await db.exec(`ALTER TABLE public.payments DISABLE TRIGGER tr_payments_append_only;
    UPDATE public.payments SET created_at = now() - interval '11 minutes' WHERE id = '${first.id}';
    ALTER TABLE public.payments ENABLE TRIGGER tr_payments_append_only;`)
  await assert.rejects(correct(db, first.id, STAFF, 90, 'Late'), /10 minute correction window .* has passed/)
  await db.query('UPDATE public.settings SET staff_payment_correction_minutes = 15')
  const { rows: [later] } = await correct(db, first.id, STAFF, 90, 'Counted 10 short')
  assert.equal(Number(later.amount_paid), 210)
  const { rows: [adminFix] } = await correct(db, byAdmin.id, ADMIN, 0, 'Recorded by mistake')
  assert.equal(Number(adminFix.amount_paid), 160, 'administrators have no time limit')
})
