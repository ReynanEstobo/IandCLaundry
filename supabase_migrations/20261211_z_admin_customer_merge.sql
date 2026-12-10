-- Administrator merge of two customer records (panel comment 97).
--
-- When the same customer was registered twice (for example under an old and a
-- new phone number), an administrator can merge the duplicate into the record
-- to keep. In one transaction:
-- * the duplicate's orders and loyalty rewards move to the kept record, so its
--   order history, loyalty progress and analytics stay complete;
-- * its branch links are combined with the kept record's;
-- * an empty email or address on the kept record is filled from the duplicate;
-- * the duplicate is archived (not deleted) and marked with the record it was
--   merged into, so it cannot be restored as a second, empty customer;
-- * an Audit Log entry records both records before the merge, what moved, who
--   merged them, and the required reason.
-- Loyalty rewards already earned are kept as they are; the next reward follows
-- the combined number of released orders.
--
-- Safe to run more than once.
BEGIN;

ALTER TABLE public.audit_logs DROP CONSTRAINT IF EXISTS audit_logs_action_check;
ALTER TABLE public.audit_logs ADD CONSTRAINT audit_logs_action_check CHECK (action = ANY (ARRAY[
  'insert', 'update', 'delete', 'restore', 'cancel', 'provision', 'credentials_reset',
  'password_changed', 'email_changed', 'order_transition', 'payment_collected',
  'inventory_restock', 'inventory_adjustment', 'system', 'payment_corrected', 'customer_merged']));

ALTER TABLE public.customers ADD COLUMN IF NOT EXISTS merged_into_customer_id UUID
  REFERENCES public.customers(id) ON DELETE RESTRICT;

CREATE OR REPLACE FUNCTION public.merge_customers(
  p_keep_id uuid, p_remove_id uuid, p_staff_id uuid, p_reason text)
RETURNS public.customers
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_staff public.staff;
  v_keep public.customers;
  v_remove public.customers;
  v_result public.customers;
  v_reason TEXT := trim(COALESCE(p_reason, ''));
  v_orders INTEGER;
  v_rewards INTEGER;
  v_branches INTEGER;
BEGIN
  IF v_reason = '' THEN RAISE EXCEPTION 'A reason for the merge is required'; END IF;
  IF length(v_reason) > 500 THEN RAISE EXCEPTION 'Keep the reason under 500 characters'; END IF;
  IF p_keep_id IS NULL OR p_remove_id IS NULL THEN RAISE EXCEPTION 'Choose the two customer records to merge'; END IF;
  IF p_keep_id = p_remove_id THEN RAISE EXCEPTION 'Choose two different customer records'; END IF;

  SELECT * INTO v_staff FROM public.staff WHERE id = p_staff_id AND deleted_at IS NULL;
  IF v_staff.id IS NULL OR lower(COALESCE(v_staff.role, 'staff')) <> 'admin' THEN
    RAISE EXCEPTION 'Only an administrator can merge customer records';
  END IF;

  -- Lock both records in a fixed order so two merges cannot deadlock.
  PERFORM 1 FROM public.customers WHERE id IN (p_keep_id, p_remove_id) ORDER BY id FOR UPDATE;
  SELECT * INTO v_keep FROM public.customers WHERE id = p_keep_id;
  SELECT * INTO v_remove FROM public.customers WHERE id = p_remove_id;
  IF v_keep.id IS NULL OR v_remove.id IS NULL THEN RAISE EXCEPTION 'Customer record not found'; END IF;
  IF v_keep.deleted_at IS NOT NULL THEN RAISE EXCEPTION 'The record to keep is archived. Restore it first.'; END IF;
  IF v_remove.deleted_at IS NOT NULL THEN RAISE EXCEPTION 'The duplicate record is already archived'; END IF;

  PERFORM set_config('app.audit_actor_staff_id', v_staff.id::TEXT, true);

  INSERT INTO public.customer_branches (customer_id, branch_id, first_served_at, last_served_at, order_count)
  SELECT p_keep_id, cb.branch_id, cb.first_served_at, cb.last_served_at, cb.order_count
  FROM public.customer_branches cb WHERE cb.customer_id = p_remove_id
  ON CONFLICT (customer_id, branch_id) DO UPDATE
  SET first_served_at = LEAST(public.customer_branches.first_served_at, EXCLUDED.first_served_at),
      last_served_at = GREATEST(public.customer_branches.last_served_at, EXCLUDED.last_served_at),
      order_count = COALESCE(public.customer_branches.order_count, 0) + COALESCE(EXCLUDED.order_count, 0);
  GET DIAGNOSTICS v_branches = ROW_COUNT;
  DELETE FROM public.customer_branches WHERE customer_id = p_remove_id;

  UPDATE public.orders SET customer_id = p_keep_id WHERE customer_id = p_remove_id;
  GET DIAGNOSTICS v_orders = ROW_COUNT;
  UPDATE public.loyalty_rewards SET customer_id = p_keep_id WHERE customer_id = p_remove_id;
  GET DIAGNOSTICS v_rewards = ROW_COUNT;

  UPDATE public.customers
  SET deleted_at = now(), deleted_by_staff_id = v_staff.id, merged_into_customer_id = p_keep_id
  WHERE id = p_remove_id;

  UPDATE public.customers
  SET email = COALESCE(NULLIF(trim(email), ''), NULLIF(trim(v_remove.email), '')),
      address = COALESCE(NULLIF(trim(address), ''), NULLIF(trim(v_remove.address), ''))
  WHERE id = p_keep_id
    AND ((NULLIF(trim(email), '') IS NULL AND NULLIF(trim(v_remove.email), '') IS NOT NULL)
      OR (NULLIF(trim(address), '') IS NULL AND NULLIF(trim(v_remove.address), '') IS NOT NULL));

  SELECT * INTO v_result FROM public.customers WHERE id = p_keep_id;
  INSERT INTO public.audit_logs(action, event_type, event_category, table_name, record_id,
    actor_staff_id, branch_id, before_data, after_data, reason, source)
  VALUES ('customer_merged', 'customer_records_merged', 'data_management', 'customers', p_keep_id,
    v_staff.id, v_keep.branch_id,
    jsonb_build_object('kept', to_jsonb(v_keep), 'merged', to_jsonb(v_remove)),
    jsonb_build_object('kept', to_jsonb(v_result), 'merged_customer_id', p_remove_id,
      'orders_moved', v_orders, 'rewards_moved', v_rewards, 'branch_links_combined', v_branches),
    v_reason, 'admin_merge');
  RETURN v_result;
END $function$;

REVOKE ALL ON FUNCTION public.merge_customers(uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.merge_customers(uuid, uuid, uuid, text) TO service_role;

COMMIT;
