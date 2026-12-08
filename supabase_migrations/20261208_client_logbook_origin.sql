-- The August 1 to November 5, 2026 orders were encoded from the client's paper
-- logbooks. The date, laundry service, weight, and amount of each transaction
-- come from the logbooks; some logbook entries were damaged or lost, so only
-- the entries still available when the records were gathered are included.
-- The logbooks had no times, so the times attached to these orders are not used
-- for ETA or turnaround. The linked customer profiles are the client's real
-- customers ('client_record'); their creation dates are not sign-up dates, so
-- they are not counted as new customers. This replaces the earlier
-- 'aggregate_reconstruction' label from 20261122_analytics_data_origin.sql.
BEGIN;

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_data_origin_check;
ALTER TABLE public.customers DROP CONSTRAINT IF EXISTS customers_data_origin_check;
ALTER TABLE public.expenses DROP CONSTRAINT IF EXISTS expenses_data_origin_check;

UPDATE public.orders SET data_origin = 'client_logbook'
WHERE data_origin = 'aggregate_reconstruction';
UPDATE public.customers SET data_origin = 'client_record'
WHERE data_origin = 'aggregate_reconstruction';
UPDATE public.expenses SET data_origin = 'client_logbook'
WHERE data_origin = 'aggregate_reconstruction';

ALTER TABLE public.orders ADD CONSTRAINT orders_data_origin_check
  CHECK (data_origin IN ('live', 'client_logbook', 'demo'));
ALTER TABLE public.customers ADD CONSTRAINT customers_data_origin_check
  CHECK (data_origin IN ('live', 'client_record', 'demo'));
ALTER TABLE public.expenses ADD CONSTRAINT expenses_data_origin_check
  CHECK (data_origin IN ('live', 'client_logbook', 'demo'));

COMMENT ON COLUMN public.orders.data_origin IS
  'live = order recorded in the system; client_logbook = transaction encoded from the client paper logbook (date, service, weight, amount; no times); demo = test/demo record';
COMMENT ON COLUMN public.customers.data_origin IS
  'live = customer registered in the system; client_record = client customer linked to logbook orders before the system was used; demo = test/demo record';

-- ETA estimates learn only from orders recorded in the system. Logbook orders
-- have no real processing or ready times, so they are left out.
CREATE OR REPLACE FUNCTION public.estimate_order_processing_minutes(p_branch_id uuid, p_service_type_id uuid, p_weight_kg numeric)
 RETURNS TABLE(minutes integer, source text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_default INTEGER;
  v_buffer INTEGER;
  v_min_samples INTEGER;
  v_bucket_average NUMERIC;
  v_bucket_count INTEGER;
  v_service_average NUMERIC;
  v_service_count INTEGER;
  v_weight_bucket INTEGER := GREATEST(1, CEIL(COALESCE(p_weight_kg, 1) / 4.0));
BEGIN
  SELECT default_processing_minutes, eta_buffer_minutes, eta_min_completed_orders
  INTO v_default, v_buffer, v_min_samples FROM public.settings LIMIT 1;
  v_default := GREATEST(COALESCE(v_default, 100), 1);
  v_buffer := GREATEST(COALESCE(v_buffer, 15), 0);
  v_min_samples := GREATEST(COALESCE(v_min_samples, 5), 1);

  SELECT
    AVG(EXTRACT(EPOCH FROM (ready_at - processing_started_at)) / 60.0)
      FILTER (WHERE CEIL(COALESCE(weight_kg, 1) / 4.0) = v_weight_bucket),
    COUNT(*) FILTER (WHERE CEIL(COALESCE(weight_kg, 1) / 4.0) = v_weight_bucket),
    AVG(EXTRACT(EPOCH FROM (ready_at - processing_started_at)) / 60.0),
    COUNT(*)
  INTO v_bucket_average, v_bucket_count, v_service_average, v_service_count
  FROM public.orders
  WHERE branch_id = p_branch_id
    AND service_type_id IS NOT DISTINCT FROM p_service_type_id
    AND data_origin = 'live'
    AND status IN ('ready', 'released')
    AND processing_started_at IS NOT NULL
    AND ready_at IS NOT NULL
    AND ready_at > processing_started_at;

  IF COALESCE(v_bucket_count, 0) >= v_min_samples AND v_bucket_average IS NOT NULL THEN
    RETURN QUERY SELECT GREATEST(1, CEIL(v_bucket_average)::INTEGER + v_buffer), 'historical_service_branch'::TEXT;
  ELSIF COALESCE(v_service_count, 0) >= v_min_samples AND v_service_average IS NOT NULL THEN
    RETURN QUERY SELECT GREATEST(1, CEIL(v_service_average)::INTEGER + v_buffer), 'historical_service_branch_any_weight'::TEXT;
  ELSE
    RETURN QUERY SELECT v_default + v_buffer, 'branch_default'::TEXT;
  END IF;
END $function$;

COMMIT;
