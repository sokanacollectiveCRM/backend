BEGIN;

ALTER TABLE public.doulas
  DROP CONSTRAINT IF EXISTS doulas_background_check_status_check,
  ADD CONSTRAINT doulas_background_check_status_check
    CHECK (background_check_status IN (
      'form_needed', 'form_received', 'sent_to_state',
      'not_cleared', 'cleared', 'rejected'
    ));

ALTER TABLE public.doula_background_check_events
  DROP CONSTRAINT IF EXISTS doula_background_check_events_status_check,
  ADD CONSTRAINT doula_background_check_events_status_check
    CHECK (status IN ('not_cleared', 'cleared', 'rejected'));

COMMIT;
