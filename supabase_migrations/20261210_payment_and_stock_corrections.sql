-- Administrator corrections for payments and stock, each with a required reason.
--
-- Payment correction
-- * An administrator can correct one payment entry that was recorded with the
--   wrong amount, or recorded by mistake (correct amount 0).
-- * The wrong entry is kept. It is marked voided with who voided it, when, and
--   why, and no longer counts toward the order's amount paid, the dashboards,
--   or analytics.
-- * When the correct amount is more than zero, a new entry with that amount is
--   added on the same payment date as the wrong one, so daily cash totals are
--   correct for the day the money was received.
-- * The order's amount paid and payment status are recalculated, and an
--   Audit Log entry records the amounts before and after and the reason.
--
-- Stock correction
-- * An administrator can set an item's current stock after a recount. A reason
--   is required. The change is saved as a stock correction with the stock
--   before and after, the reason, and who made it.
--
-- Safe to run more than once.
BEGIN;

-- Audit Log: allow the new "payment_corrected" action.
ALTER TABLE public.audit_logs DROP CONSTRAINT IF EXISTS audit_logs_action_check;
ALTER TABLE public.audit_logs ADD CONSTRAINT audit_logs_action_check CHECK (action = ANY (ARRAY[
  'insert', 'update', 'delete', 'restore', 'cancel', 'provision', 'credentials_reset',
  'password_changed', 'email_changed', 'order_transition', 'payment_collected',
  'inventory_restock', 'inventory_adjustment', 'system', 'payment_corrected']));

-- Payments ------------------------------------------------------------------

ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ;
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS voided_by_staff_id UUID REFERENCES public.staff(id) ON DELETE SET NULL;
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS void_reason TEXT;
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS corrects_payment_id UUID REFERENCES public.payments(id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS idx_payments_active_order ON public.payments(order_id) WHERE voided_at IS NULL;

-- Entries stay append-only. The only change allowed is voiding an entry
-- through correct_order_payment, which sets the three void fields once.
CREATE OR REPLACE FUNCTION public.prevent_payment_ledger_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
BEGIN
  IF TG_OP = 'UPDATE'
     AND COALESCE(current_setting('app.payment_correction', true), '') = 'true'
     AND OLD.voided_at IS NULL AND NEW.voided_at IS NOT NULL
     AND COALESCE(trim(NEW.void_reason), '') <> ''
     AND (to_jsonb(OLD) - ARRAY['voided_at', 'voided_by_staff_id', 'void_reason', 'updated_at'])
       = (to_jsonb(NEW) - ARRAY['voided_at', 'voided_by_staff_id', 'void_reason', 'updated_at']) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Payment ledger entries are append-only. Use the payment correction workflow for corrections.';
END $function$;

-- The order's amount paid counts only entries that are not voided.
CREATE OR REPLACE FUNCTION public.refresh_order_payment_summary()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_order_id UUID := COALESCE(NEW.order_id, OLD.order_id);
  v_total NUMERIC(12,2);
  v_price NUMERIC(12,2);
  v_previous_sync TEXT := COALESCE(current_setting('app.payment_ledger_sync', true), '');
BEGIN
  SELECT COALESCE(SUM(amount), 0) INTO v_total FROM public.payments
  WHERE order_id = v_order_id AND voided_at IS NULL;
  SELECT total_price INTO v_price FROM public.orders WHERE id = v_order_id FOR UPDATE;
  PERFORM set_config('app.payment_ledger_sync', 'true', true);
  UPDATE public.orders SET amount_paid = v_total,
    payment_status = CASE WHEN v_total <= 0 THEN 'unpaid' WHEN v_total >= v_price THEN 'paid' ELSE 'partial' END,
    last_updated_by_staff_id = COALESCE(NEW.voided_by_staff_id, NEW.received_by_staff_id, last_updated_by_staff_id)
  WHERE id = v_order_id
    AND (amount_paid IS DISTINCT FROM v_total
      OR payment_status IS DISTINCT FROM CASE WHEN v_total <= 0 THEN 'unpaid' WHEN v_total >= v_price THEN 'paid' ELSE 'partial' END);
  PERFORM set_config('app.payment_ledger_sync', v_previous_sync, true);
  RETURN COALESCE(NEW, OLD);
END $function$;

DROP TRIGGER IF EXISTS tr_refresh_order_payment_summary ON public.payments;
CREATE TRIGGER tr_refresh_order_payment_summary AFTER INSERT OR UPDATE ON public.payments
FOR EACH ROW EXECUTE FUNCTION public.refresh_order_payment_summary();

CREATE OR REPLACE FUNCTION public.correct_order_payment(
  p_payment_id uuid, p_staff_id uuid, p_correct_amount numeric, p_reason text)
RETURNS public.orders
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_staff public.staff;
  v_payment public.payments;
  v_order public.orders;
  v_result public.orders;
  v_reason TEXT := trim(COALESCE(p_reason, ''));
  v_amount NUMERIC(12,2) := ROUND(p_correct_amount, 2);
  v_new_paid NUMERIC(12,2);
BEGIN
  IF v_reason = '' THEN RAISE EXCEPTION 'A reason for the correction is required'; END IF;
  IF length(v_reason) > 500 THEN RAISE EXCEPTION 'Keep the reason under 500 characters'; END IF;
  IF v_amount IS NULL OR v_amount < 0 THEN RAISE EXCEPTION 'Enter the correct amount (0 or more)'; END IF;

  SELECT * INTO v_staff FROM public.staff WHERE id = p_staff_id AND deleted_at IS NULL;
  IF v_staff.id IS NULL OR lower(COALESCE(v_staff.role, 'staff')) <> 'admin' THEN
    RAISE EXCEPTION 'Only an administrator can correct a payment';
  END IF;

  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF v_payment.id IS NULL THEN RAISE EXCEPTION 'Payment not found'; END IF;
  IF v_payment.voided_at IS NOT NULL THEN RAISE EXCEPTION 'This payment was already corrected'; END IF;
  IF v_amount = v_payment.amount THEN RAISE EXCEPTION 'The correct amount is the same as the recorded amount'; END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = v_payment.order_id FOR UPDATE;
  IF v_order.status = 'cancelled' THEN
    RAISE EXCEPTION 'Payments on cancelled orders cannot be corrected because their cash was already refunded';
  END IF;
  v_new_paid := COALESCE(v_order.amount_paid, 0) - v_payment.amount + v_amount;
  IF v_new_paid > COALESCE(v_order.total_price, 0) THEN
    RAISE EXCEPTION 'The corrected payments would be more than the order total of %', ROUND(v_order.total_price, 2);
  END IF;

  PERFORM set_config('app.audit_actor_staff_id', v_staff.id::TEXT, true);
  PERFORM set_config('app.payment_correction', 'true', true);
  UPDATE public.payments
  SET voided_at = now(), voided_by_staff_id = v_staff.id, void_reason = v_reason
  WHERE id = v_payment.id;
  PERFORM set_config('app.payment_correction', '', true);

  IF v_amount > 0 THEN
    INSERT INTO public.payments(order_id, amount, payment_method, payment_status, paid_at, payment_date,
      received_by_staff_id, source, corrects_payment_id)
    VALUES (v_order.id, v_amount, 'cash',
      CASE WHEN v_new_paid >= v_order.total_price THEN 'paid' ELSE 'partial' END,
      v_payment.paid_at, v_payment.payment_date, v_payment.received_by_staff_id,
      'admin_correction', v_payment.id);
  END IF;

  SELECT * INTO v_result FROM public.orders WHERE id = v_order.id;
  INSERT INTO public.audit_logs(action, event_type, event_category, table_name, record_id,
    actor_staff_id, branch_id, before_data, after_data, reason, source)
  VALUES ('payment_corrected', 'order_payment_corrected', 'financial', 'orders', v_order.id,
    v_staff.id, v_order.branch_id,
    jsonb_build_object('order_number', v_order.order_number, 'payment_id', v_payment.id,
      'payment_amount', v_payment.amount, 'paid_at', v_payment.paid_at,
      'amount_paid', v_order.amount_paid, 'payment_status', v_order.payment_status),
    jsonb_build_object('order_number', v_order.order_number, 'payment_amount', v_amount,
      'amount_paid', v_result.amount_paid, 'payment_status', v_result.payment_status),
    v_reason, 'admin_correction');
  RETURN v_result;
END $function$;

-- Stock -----------------------------------------------------------------------

ALTER TABLE public.inventory_adjustments ADD COLUMN IF NOT EXISTS stock_before NUMERIC;
ALTER TABLE public.inventory_adjustments ADD COLUMN IF NOT EXISTS stock_after NUMERIC;

CREATE OR REPLACE FUNCTION public.correct_inventory_stock(
  p_item_id uuid, p_staff_id uuid, p_new_stock numeric, p_reason text)
RETURNS public.inventory_items
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_staff public.staff;
  v_item public.inventory_items;
  v_before NUMERIC;
  v_reason TEXT := trim(COALESCE(p_reason, ''));
BEGIN
  IF v_reason = '' THEN RAISE EXCEPTION 'A reason for the stock change is required'; END IF;
  IF length(v_reason) > 500 THEN RAISE EXCEPTION 'Keep the reason under 500 characters'; END IF;
  IF p_new_stock IS NULL OR p_new_stock < 0 THEN RAISE EXCEPTION 'Enter a stock of 0 or more'; END IF;

  SELECT * INTO v_staff FROM public.staff WHERE id = p_staff_id AND deleted_at IS NULL;
  IF v_staff.id IS NULL OR lower(COALESCE(v_staff.role, 'staff')) <> 'admin' THEN
    RAISE EXCEPTION 'Only an administrator can change the current stock';
  END IF;

  SELECT * INTO v_item FROM public.inventory_items WHERE id = p_item_id AND deleted_at IS NULL FOR UPDATE;
  IF v_item.id IS NULL THEN RAISE EXCEPTION 'Inventory item not found'; END IF;
  v_before := v_item.current_stock;
  IF v_before = p_new_stock THEN RAISE EXCEPTION 'The new stock is the same as the current stock'; END IF;

  PERFORM set_config('app.audit_actor_staff_id', v_staff.id::TEXT, true);
  UPDATE public.inventory_items SET current_stock = p_new_stock WHERE id = p_item_id RETURNING * INTO v_item;
  INSERT INTO public.inventory_adjustments(item_id, branch_id, quantity_change, reason,
    created_by_staff_id, stock_before, stock_after)
  VALUES (p_item_id, v_item.branch_id, p_new_stock - v_before, v_reason, v_staff.id, v_before, p_new_stock);
  RETURN v_item;
END $function$;

REVOKE ALL ON FUNCTION public.correct_order_payment(uuid, uuid, numeric, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.correct_order_payment(uuid, uuid, numeric, text) TO service_role;
REVOKE ALL ON FUNCTION public.correct_inventory_stock(uuid, uuid, numeric, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.correct_inventory_stock(uuid, uuid, numeric, text) TO service_role;
REVOKE ALL ON FUNCTION public.prevent_payment_ledger_mutation() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.refresh_order_payment_summary() FROM PUBLIC, anon, authenticated;

COMMIT;
