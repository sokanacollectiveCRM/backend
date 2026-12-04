BEGIN;
ALTER TABLE public.doulas
  ADD COLUMN IF NOT EXISTS first_session_completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS profile_submitted_at timestamptz,
  ADD COLUMN IF NOT EXISTS date_of_birth date,
  ADD COLUMN IF NOT EXISTS npi text,
  ADD COLUMN IF NOT EXISTS business_name text,
  ADD COLUMN IF NOT EXISTS medicaid_gender text,
  ADD COLUMN IF NOT EXISTS certifications jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE public.doula_documents
  ADD COLUMN IF NOT EXISTS superseded_at timestamptz;

ALTER TABLE public.doula_documents
  DROP CONSTRAINT IF EXISTS doula_documents_document_type_check,
  ADD CONSTRAINT doula_documents_document_type_check CHECK (document_type IN (
    'training_certificate', 'background_check', 'liability_insurance_certificate',
    'illinois_medicaid_certification', 'siu_med_certificate', 'impact_approval_letter',
    'cpr', 'hipaa', 'miscellaneous', 'license', 'other', 'w9', 'direct_deposit_form'
  )) NOT VALID;
COMMIT;
