-- One order email per event (panel comment 103).
--
-- Before an order email is sent, the server claims a key for it here. The key
-- is unique, so two requests for the same email (a double click, a repeated
-- submission, or two staff at once) cannot both send it:
--   order_received:<order>:<email>        one "order received" email per order
--   ready_for_pickup:<order>:<email>:<n>  one "ready" email per ready cycle; n is
--                                         the number of "not ready yet"
--                                         corrections sent before it
--   ready_correction:<order>:<email>:<n>  one correction per "ready" email
-- A corrected address (a typo fixed by staff) is a different key.
-- When the provider refuses the email, the claim is removed so it can be
-- retried. Custom (manual) emails are not limited.
-- The Email Delivery Audit stays append-only; this table only holds claims.
--
-- Safe to run more than once.
BEGIN;

CREATE TABLE IF NOT EXISTS public.email_send_claims (
  dedupe_key TEXT PRIMARY KEY,
  order_id UUID REFERENCES public.orders(id) ON DELETE CASCADE,
  notification_type TEXT NOT NULL,
  recipient_email TEXT,
  claimed_by_staff_id UUID REFERENCES public.staff(id) ON DELETE SET NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_email_send_claims_order ON public.email_send_claims(order_id);

-- Only the server (service role) reads or writes claims.
ALTER TABLE public.email_send_claims ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.email_send_claims FROM anon, authenticated;

COMMENT ON TABLE public.email_send_claims IS
  'One row per order email that was sent or is being sent. The unique key stops the same order email from being sent twice.';

COMMIT;
