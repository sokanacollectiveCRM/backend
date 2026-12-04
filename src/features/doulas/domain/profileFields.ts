import { z } from 'zod';

export function isValidNpi(value: string): boolean {
  if (!/^\d{10}$/.test(value)) return false;
  return (
    [...('80840' + value)].reverse().reduce((sum, digit, index) => {
      const amount = Number(digit) * (index % 2 === 0 ? 1 : 2);
      return sum + (amount > 9 ? amount - 9 : amount);
    }, 0) %
      10 ===
    0
  );
}

export function isDateOnly(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return (
    Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}

const optionalDate = z
  .string()
  .trim()
  .refine((value) => !value || isDateOnly(value), 'Enter a valid date.')
  .transform((value) => value || null);

const certification = z
  .object({
    name: z.string().trim().max(200),
    issuingOrganization: z.string().trim().max(200),
    expiration_date: optionalDate.nullable(),
    year: z.union([z.number(), z.string(), z.null()]).optional(),
    no_expiration: z.boolean(),
  })
  .transform((item) => ({
    ...item,
    expiration_date: item.no_expiration ? null : item.expiration_date,
  }));

export type DoulaCertification = z.output<typeof certification>;

export const doulaProfileFieldsSchema = z.object({
  date_of_birth: optionalDate
    .refine(
      (value) =>
        !value ||
        (value >= '1900-01-01' &&
          value <= new Date().toISOString().slice(0, 10)),
      'Enter a valid date of birth.'
    )
    .optional(),
  npi: z
    .string()
    .trim()
    .refine(
      (value) => !value || isValidNpi(value),
      'Enter a valid 10-digit NPI.'
    )
    .transform((value) => value || null)
    .optional(),
  business_name: z
    .string()
    .trim()
    .max(200)
    .refine(
      (value) => !/\d[\d -]{7,}\d/.test(value),
      'Enter the business name only.'
    )
    .transform((value) => value || null)
    .optional(),
  certifications: z.array(certification).max(30).optional(),
  medicaid_gender: z
    .string()
    .trim()
    .max(80)
    .transform((value) => value || null)
    .optional(),
});
