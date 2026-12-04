BEGIN;
ALTER TABLE public.memberships DROP CONSTRAINT IF EXISTS memberships_role_check;
ALTER TABLE public.memberships ADD CONSTRAINT memberships_role_check
  CHECK (role IN ('admin', 'billing', 'doula', 'client', 'hr', 'medicaid_coordinator'));

CREATE TABLE IF NOT EXISTS public.medicaid_credentialing_settings (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenants(id),
  settings jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS public.medicaid_credentialing_state (
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  doula_id uuid NOT NULL REFERENCES public.doulas(id) ON DELETE CASCADE,
  ready boolean NOT NULL DEFAULT false,
  docs_complete boolean NOT NULL DEFAULT false,
  docs_completed_at timestamptz,
  PRIMARY KEY (tenant_id, doula_id)
);
CREATE TABLE IF NOT EXISTS public.medicaid_roster_status (
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  doula_id uuid NOT NULL REFERENCES public.doulas(id) ON DELETE CASCADE,
  mco text NOT NULL,
  status text NOT NULL CHECK (status IN ('not_on_roster', 'submitted', 'added', 'dropped')),
  status_changed_at timestamptz NOT NULL DEFAULT now(),
  actor text NOT NULL,
  note text,
  PRIMARY KEY (tenant_id, doula_id, mco)
);
CREATE TABLE IF NOT EXISTS public.medicaid_roster_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  doula_id uuid NOT NULL REFERENCES public.doulas(id) ON DELETE CASCADE,
  mco text,
  kind text NOT NULL CHECK (kind IN ('added', 'dropped', 'status')),
  status text,
  actor text,
  happened_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS medicaid_roster_event_tenant_time ON public.medicaid_roster_event (tenant_id, happened_at);
CREATE TABLE IF NOT EXISTS public.medicaid_roster_export (
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  scope text NOT NULL,
  last_exported_at timestamptz NOT NULL,
  actor text NOT NULL,
  PRIMARY KEY (tenant_id, scope)
);
CREATE TABLE IF NOT EXISTS public.medicaid_credentialing_email (
  tenant_id uuid NOT NULL REFERENCES public.tenants(id),
  doula_id uuid NOT NULL REFERENCES public.doulas(id) ON DELETE CASCADE,
  event_key text NOT NULL,
  recipient text NOT NULL,
  subject text NOT NULL,
  message text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  PRIMARY KEY (tenant_id, doula_id, event_key)
);
GRANT SELECT, INSERT, UPDATE ON
  public.medicaid_credentialing_settings, public.medicaid_credentialing_state,
  public.medicaid_roster_status, public.medicaid_roster_event,
  public.medicaid_roster_export, public.medicaid_credentialing_email TO app_user;
GRANT USAGE ON SEQUENCE public.medicaid_roster_event_id_seq TO app_user;
COMMIT;
