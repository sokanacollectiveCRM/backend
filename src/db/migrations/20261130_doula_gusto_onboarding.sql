ALTER TABLE public.doulas
  ADD COLUMN IF NOT EXISTS gusto_onboarding_complete boolean NOT NULL DEFAULT false;
