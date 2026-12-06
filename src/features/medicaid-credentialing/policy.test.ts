import {
  doulaProfileFieldsSchema,
  isValidNpi,
} from '../doulas/domain/profileFields';
import {
  type CredentialDocument,
  type CredentialProfile,
  assessCredentials,
  settingsSchema,
} from './policy';
import { csvCell } from './store';

const today = '2030-01-01';
const profile: CredentialProfile = {
  id: '11111111-1111-4111-8111-111111111111',
  full_name: 'Jordan Testdoula',
  date_of_birth: '1990-01-01',
  npi: '1234567893',
  medicaid_gender: 'Unspecified',
  languages_other_than_english: [],
  certifications: [],
};

const doc = (
  document_type: CredentialDocument['document_type'],
  expires_at: string | null
): CredentialDocument => ({
  id: document_type,
  document_type,
  expires_at,
  uploaded_at: '2029-11-01',
  status: 'uploaded',
});
const siu = doc('siu_med_certificate', '2031-01-01');
const impact = doc('impact_approval_letter', null);
const insurance = doc('liability_insurance_certificate', '2031-01-01');
const settings = settingsSchema.parse({});

describe('Medicaid credentialing', () => {
  it('accepts the fictional test NPI and rejects bad check digits', () => {
    expect(isValidNpi('1234567893')).toBe(true);
    expect(isValidNpi('1234567890')).toBe(false);
    expect(isValidNpi('123456789')).toBe(false);
    expect(
      doulaProfileFieldsSchema.parse({ npi: '', business_name: '' })
    ).toEqual({ npi: null, business_name: null });
  });

  it('round-trips certification expiration and an explicit no-expiration choice', () => {
    const entries = [
      {
        name: 'Test Training',
        issuingOrganization: 'Fictional Training Center',
        no_expiration: false,
        expiration_date: '2030-01-01',
        year: 2029,
      },
      {
        name: 'Test Workshop',
        issuingOrganization: 'Fictional Training Center',
        no_expiration: true,
        expiration_date: null,
      },
    ];
    expect(
      doulaProfileFieldsSchema.parse({ certifications: entries }).certifications
    ).toEqual(entries);
  });

  it.each([
    [{}, [impact], 'SIU Med certificate not on file'],
    [{}, [siu], 'IMPACT approval letter not on file'],
    [{ npi: null }, [siu, impact], 'Missing NPI'],
    [{ date_of_birth: null }, [siu, impact], 'Missing birthday'],
    [
      {},
      [{ ...siu, expires_at: today }, impact],
      'SIU Med certificate expired',
    ],
    [
      {},
      [siu, { ...impact, expires_at: today }],
      'IMPACT approval letter expired',
    ],
  ] as const)(
    'requires the roster fields and both current credential documents (%#)',
    (fields, docs, reason) => {
      const result = assessCredentials(
        { ...profile, ...fields },
        [...docs],
        settings,
        today
      );
      expect(result.medicaid_ready).toBe(false);
      expect(result.reasons).toContain(reason);
    }
  );

  it('allows readiness and matching with no roster gender', () => {
    expect(
      assessCredentials(
        { ...profile, medicaid_gender: null },
        [siu, impact],
        settings,
        today
      )
    ).toMatchObject({ medicaid_ready: true, reasons: [], matchingReasons: [] });
  });

  it('matches without insurance by default and enforces it when configured', () => {
    expect(
      assessCredentials(profile, [siu, impact], settings, today)
    ).toMatchObject({
      medicaid_ready: true,
      matchingReasons: [],
    });
    const enforceInsurance = settingsSchema.parse({
      medicaid_matching: { require_liability_insurance: true },
    });
    expect(
      assessCredentials(
        profile,
        [siu, impact, { ...insurance, expires_at: today }],
        enforceInsurance,
        today
      ).matchingReasons
    ).toEqual(['Liability insurance missing or expired']);
    expect(
      assessCredentials(
        profile,
        [siu, impact, insurance],
        enforceInsurance,
        today
      ).matchingReasons
    ).toEqual([]);
  });

  it('lets the NPI matching switch override the NPI part of readiness for matching only', () => {
    const noNpi = settingsSchema.parse({
      medicaid_matching: { require_npi: false },
    });
    expect(
      assessCredentials({ ...profile, npi: null }, [siu, impact], noNpi, today)
    ).toMatchObject({
      medicaid_ready: false,
      reasons: ['Missing NPI'],
      matchingReasons: [],
    });
  });

  it('checks document approval when the tenant enables it', () => {
    const approval = settingsSchema.parse({
      medicaid_ready: { require_doc_approval: true },
    });
    expect(
      assessCredentials(profile, [siu, impact], approval, today)
    ).toMatchObject({
      medicaid_ready: false,
      docs_complete: true,
    });
    expect(
      assessCredentials(
        profile,
        [siu, impact].map((item) => ({ ...item, status: 'approved' })),
        approval,
        today
      ).medicaid_ready
    ).toBe(true);
  });

  it('checks listed certification expiration without charging the liability gate to readiness', () => {
    const certifications = [
      {
        name: 'Test Training',
        issuingOrganization: 'Fictional School',
        expiration_date: today,
        no_expiration: false,
      },
    ];
    const result = assessCredentials(
      { ...profile, certifications },
      [siu, impact],
      settings,
      today
    );
    expect(result.reasons).toEqual(['An onboarding certification expired']);
  });

  it('neutralizes formula cells and quotes CSV fields', () => {
    expect(csvCell('=1+1')).toBe('"\'=1+1"');
    expect(csvCell('Test "Roster", 1')).toBe('"Test ""Roster"", 1"');
  });
});
