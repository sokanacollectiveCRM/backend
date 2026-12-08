// Canonical P-22 configuration. Generate the frontend copy with scripts/sync-document-policy.cjs.
export const UPLOADABLE_DOULA_DOCUMENT_TYPES = [
  'training_certificate',
  'background_check',
  'siu_med_certificate',
  'impact_approval_letter',
  'liability_insurance_certificate',
  'illinois_medicaid_certification',
  'cpr',
  'hipaa',
  'miscellaneous',
  'license',
  'other',
] as const;
export type UploadableDocumentType =
  (typeof UPLOADABLE_DOULA_DOCUMENT_TYPES)[number];
export const GUSTO_DOULA_DOCUMENT_TYPES = [
  'w9',
  'direct_deposit_form',
] as const;

export function isGustoDoulaDocumentType(type: string): boolean {
  return (GUSTO_DOULA_DOCUMENT_TYPES as readonly string[]).includes(type);
}

// Background check clearance is a separate onboarding review gate.
export const PROFILE_REQUIREMENTS: readonly (
  | UploadableDocumentType
  | 'background_check_cleared'
)[] = ['training_certificate', 'background_check_cleared'];
export const BACKGROUND_CHECK_REQUIRED = PROFILE_REQUIREMENTS.includes(
  'background_check_cleared'
);
export const REQUIRED_DOULA_DOCUMENT_TYPES = PROFILE_REQUIREMENTS.filter(
  (type) => type !== 'background_check_cleared'
);
export const OPTIONAL_DOULA_DOCUMENT_TYPES =
  UPLOADABLE_DOULA_DOCUMENT_TYPES.filter(
    (type) => !REQUIRED_DOULA_DOCUMENT_TYPES.includes(type)
  );
// Legacy license/other remain accepted and visible when present; new miscellaneous uploads use miscellaneous.
export const PORTAL_DOULA_DOCUMENT_TYPES =
  UPLOADABLE_DOULA_DOCUMENT_TYPES.filter(
    (type) =>
      type !== 'license' && type !== 'other' && type !== 'background_check'
  );
export function isRequiredDocument(type: string): boolean {
  return (REQUIRED_DOULA_DOCUMENT_TYPES as readonly string[]).includes(type);
}
export function backgroundCheckSatisfied(
  status: unknown,
  required = BACKGROUND_CHECK_REQUIRED
): boolean {
  return !required || status === 'cleared';
}
