-- Staff payment corrections within a time limit.
--
-- A staff member may correct a payment they recorded themselves, at their own
-- branch, within the "Staff payment correction window" set in Settings
-- (minutes, counted from when the payment was recorded). After that, only an
-- administrator can correct it. A reason is always required and every
-- correction is recorded in the Audit Log, the same as an administrator's.

ALTER TABLE public.settings
  ADD COLUMN IF NOT EXISTS staff_payment_correction_minutes INTEGER NOT NULL DEFAULT 10;
UPDATE public.settings SET staff_payment_correction_minutes = 10
WHERE staff_payment_correction_minutes IS NULL OR staff_payment_correction_minutes < 1;
ALTER TABLE public.settings DROP CONSTRAINT IF EXISTS settings_staff_payment_correction_minutes_check;
ALTER TABLE public.settings ADD CONSTRAINT settings_staff_payment_correction_minutes_check
  CHECK (staff_payment_correction_minutes BETWEEN 1 AND 1440);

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
  v_is_admin BOOLEAN;
  v_window INTEGER;
  v_source TEXT;
BEGIN
  IF v_reason = '' THEN RAISE EXCEPTION 'A reason for the correction is required'; END IF;
  IF length(v_reason) > 500 THEN RAISE EXCEPTION 'Keep the reason under 500 characters'; END IF;
  IF v_amount IS NULL OR v_amount < 0 THEN RAISE EXCEPTION 'Enter the correct amount (0 or more)'; END IF;

  SELECT * INTO v_staff FROM public.staff WHERE id = p_staff_id AND deleted_at IS NULL;
  IF v_staff.id IS NULL THEN RAISE EXCEPTION 'Staff account not found'; END IF;
  v_is_admin := lower(COALESCE(v_staff.role, 'staff')) = 'admin';
  v_source := CASE WHEN v_is_admin THEN 'admin_correction' ELSE 'staff_correction' END;

  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF v_payment.id IS NULL THEN RAISE EXCEPTION 'Payment not found'; END IF;
  IF v_payment.voided_at IS NOT NULL THEN RAISE EXCEPTION 'This payment was already corrected'; END IF;
  IF v_amount = v_payment.amount THEN RAISE EXCEPTION 'The correct amount is the same as the recorded amount'; END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = v_payment.order_id FOR UPDATE;
  IF v_order.status = 'cancelled' THEN
    RAISE EXCEPTION 'Payments on cancelled orders cannot be corrected because their cash was already refunded';
  END IF;

  IF NOT v_is_admin THEN
    SELECT GREATEST(COALESCE((SELECT s.staff_payment_correction_minutes FROM public.settings s LIMIT 1), 10), 1)
      INTO v_window;
    IF v_staff.branch_id IS NULL OR v_order.branch_id IS DISTINCT FROM v_staff.branch_id THEN
      RAISE EXCEPTION 'You can only correct payments on orders assigned to your branch';
    END IF;
    IF v_payment.received_by_staff_id IS DISTINCT FROM v_staff.id OR v_payment.corrects_payment_id IS NOT NULL THEN
      RAISE EXCEPTION 'You can only correct a payment you recorded yourself. Ask an administrator to correct this payment';
    END IF;
    IF v_payment.created_at < now() - make_interval(mins => v_window) THEN
      RAISE EXCEPTION 'The % minute correction window for this payment has passed. Ask an administrator to correct it', v_window;
    END IF;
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
      v_source, v_payment.id);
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
    v_reason, v_source);
  RETURN v_result;
END $function$;

REVOKE ALL ON FUNCTION public.correct_order_payment(uuid, uuid, numeric, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.correct_order_payment(uuid, uuid, numeric, text) TO service_role;
