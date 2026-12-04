import { z } from 'zod';

import { isValidNpi } from '../doulas/domain/profileFields';
import type { DoulaCertification } from '../doulas/domain/profileFields';

// ONB-02/03/04/05/07/08 are provisional tenant policy settings.
export const settingsSchema = z.object({
  medicaid_matching: z
    .object({
      require_npi: z.boolean().default(true),
      require_siu_and_impact: z.boolean().default(true),
      require_liability_insurance: z.boolean().default(false),
      require_medicaid_ready: z.boolean().default(true),
    })
    .default({}),
  medicaid_ready: z
    .object({ require_doc_approval: z.boolean().default(false) })
    .default({}),
  gender_options: z
    .array(z.string().trim().min(1).max(80))
    .min(1)
    .max(30)
    .default(['Female', 'Male', 'Unspecified']),
  mcos: z
    .array(z.string().trim().min(1).max(120))
    .min(1)
    .max(50)
    .refine(
      (names) => new Set(names).size === names.length && !names.includes('all'),
      'MCO names must be unique.'
    )
    .default(['DEV Placeholder MCO A', 'DEV Placeholder MCO B']),
  credential_expiration_reminder_days: z
    .number()
    .int()
    .min(1)
    .max(365)
    .default(30),
  coordinator_email: z
    .union([z.string().email(), z.literal('')])
    .default('teisha@sokanacollective.com'),
});

export type CredentialingSettings = z.infer<typeof settingsSchema>;

export const CREDENTIAL_DOCUMENT_TYPES = [
  'siu_med_certificate',
  'impact_approval_letter',
  'liability_insurance_certificate',
] as const;
export type CredentialType = (typeof CREDENTIAL_DOCUMENT_TYPES)[number];
export const documentLabels: Record<CredentialType, string> = {
  siu_med_certificate: 'SIU Med certificate',
  impact_approval_letter: 'IMPACT approval letter',
  liability_insurance_certificate: 'Liability insurance',
};

export interface CredentialDocument {
  id: string;
  document_type: CredentialType;
  status: string;
  uploaded_at: string;
  expires_at: string | null;
}

export interface CredentialProfile {
  id: string;
  full_name: string;
  email?: string | null;
  phone?: string | null;
  date_of_birth: string | null;
  npi: string | null;
  medicaid_gender: string | null;
  languages_other_than_english: string[] | null;
  certifications: DoulaCertification[] | null;
}

export function dateInIllinois(now = new Date()): string {
  const fields = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const part = (type: string) =>
    fields.find((field) => field.type === type)?.value;
  return [part('year'), part('month'), part('day')].join('-');
}

export function assessCredentials(
  profile: CredentialProfile,
  documents: CredentialDocument[],
  settings: CredentialingSettings,
  today = dateInIllinois()
) {
  const docs = new Map(documents.map((doc) => [doc.document_type, doc]));
  const onFile = (type: CredentialType) => {
    const doc = docs.get(type);
    return Boolean(
      doc && ['uploaded', 'approved', 'pending'].includes(doc.status)
    );
  };
  const checkDocument = (
    type: 'siu_med_certificate' | 'impact_approval_letter'
  ) => {
    const doc = docs.get(type);
    const label = documentLabels[type];
    if (!onFile(type)) return label + ' not on file';
    if (type === 'siu_med_certificate' && !doc?.expires_at)
      return label + ' expiration date missing';
    if (doc?.expires_at && doc.expires_at <= today) return label + ' expired';
    if (
      settings.medicaid_ready.require_doc_approval &&
      doc?.status !== 'approved'
    )
      return label + ' pending approval';
    return null;
  };
  const documentReasons = (
    ['siu_med_certificate', 'impact_approval_letter'] as const
  )
    .map(checkDocument)
    .filter((reason): reason is string => reason !== null);
  const rosterReasons: string[] = [];
  if (profile.full_name.trim().split(/\s+/).length < 2)
    rosterReasons.push('Missing first or last name');
  if (!profile.date_of_birth) rosterReasons.push('Missing birthday');
  if (
    !profile.medicaid_gender ||
    !settings.gender_options.includes(profile.medicaid_gender)
  )
    rosterReasons.push('Missing roster gender');
  const expiredCertifications = (profile.certifications ?? []).filter(
    (item) =>
      !item.no_expiration &&
      item.name &&
      item.expiration_date &&
      item.expiration_date <= today
  );
  if (expiredCertifications.length)
    rosterReasons.push('An onboarding certification expired');

  const validNpi = Boolean(profile.npi && isValidNpi(profile.npi));
  const reasons = [
    ...documentReasons,
    ...rosterReasons,
    ...(validNpi ? [] : ['Missing NPI']),
  ];
  const gates = settings.medicaid_matching;
  const matchingReasons = [
    ...(gates.require_npi && !validNpi ? ['Missing NPI'] : []),
    ...(gates.require_siu_and_impact ? documentReasons : []),
    ...(gates.require_medicaid_ready &&
    (documentReasons.length ||
      rosterReasons.length ||
      (gates.require_npi && !validNpi))
      ? ['Not Medicaid ready', ...rosterReasons, ...documentReasons]
      : []),
  ];
  const insurance = docs.get('liability_insurance_certificate');
  if (
    gates.require_liability_insurance &&
    (!onFile('liability_insurance_certificate') ||
      !insurance?.expires_at ||
      insurance.expires_at <= today)
  ) {
    matchingReasons.push('Liability insurance missing or expired');
  }

  return {
    medicaid_ready: reasons.length === 0,
    reasons,
    matchingReasons: [...new Set(matchingReasons)],
    docs_complete:
      onFile('siu_med_certificate') && onFile('impact_approval_letter'),
  };
}
