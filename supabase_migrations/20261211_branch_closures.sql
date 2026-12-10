-- Closed days for forecasting (panel comments 121 and 123).
-- The Administrator lists the days a branch did not open, past or future, in
-- Settings: [{ "branch": "<branch name or all>", "date": "YYYY-MM-DD", "reason": "..." }].
-- The forecast leaves these days out of the history it learns from (they are
-- not zero-order days) and gives no estimate for a closed future date, so a
-- closed day can never be named the busiest day.
BEGIN;

ALTER TABLE public.settings
  ADD COLUMN IF NOT EXISTS branch_closures JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE public.settings DROP CONSTRAINT IF EXISTS settings_branch_closures_is_list;
ALTER TABLE public.settings ADD CONSTRAINT settings_branch_closures_is_list
  CHECK (jsonb_typeof(branch_closures) = 'array');

COMMENT ON COLUMN public.settings.branch_closures IS
  'Days a branch was or will be closed: [{branch, date, reason}]. branch = branch name or all. Used by the forecast so closed days are not treated as zero-order days.';

-- The three branches were all closed on November 1 and 2, 2026, and the
-- Calzada branch on October 11, 2026 (Table 8 of the manuscript).
UPDATE public.settings
SET branch_closures = '[
  {"branch": "2nd Branch - Brgy Calzada", "date": "2026-10-11", "reason": "Branch closed (logbook)"},
  {"branch": "all", "date": "2026-11-01", "reason": "All branches closed (logbook)"},
  {"branch": "all", "date": "2026-11-02", "reason": "All branches closed (logbook)"}
]'::jsonb
WHERE branch_closures = '[]'::jsonb;

COMMIT;
