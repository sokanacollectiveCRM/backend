import type { PoolClient } from 'pg';

import { logger } from '../../common/utils/logger';
import { contractNotifications } from '../../config/env';
import { getPool } from '../../db/cloudSqlPool';
import { isUuid } from '../../security/resolveAuthoritativeRole';
import { NodemailerService } from '../../services/emailService';
import { resolveBillingPath } from '../portal/domain/eligibility';
import {
  CREDENTIAL_DOCUMENT_TYPES,
  type CredentialDocument,
  type CredentialProfile,
  type CredentialingSettings,
  assessCredentials,
  dateInIllinois,
  documentLabels,
  settingsSchema,
} from './policy';

type Db = Pick<PoolClient, 'query'>;
export type RosterStatus = 'not_on_roster' | 'submitted' | 'added' | 'dropped';
type StoredRosterStatus = {
  mco: string;
  doula_id: string;
  status: RosterStatus;
  status_changed_at: string;
  note: string | null;
};
export type ChangeFilter = 'full' | 'added' | 'dropped' | 'both';
const ALL_MCOS = 'all';

async function transaction<T>(
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const db = await getPool().connect();
  try {
    await db.query('BEGIN');
    const result = await fn(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

export async function getCredentialingSettings(
  tenantId: string,
  db: Db = getPool()
): Promise<CredentialingSettings> {
  const result = await db.query<{ settings: unknown; slug: string }>(
    `SELECT config.settings, tenant.slug FROM public.tenants AS tenant
     LEFT JOIN public.medicaid_credentialing_settings AS config ON config.tenant_id = tenant.id
     WHERE tenant.id = $1`,
    [tenantId]
  );
  const row = result.rows[0];
  return settingsSchema.parse(
    row?.settings ??
      (['sokana360', 'sokana', 'sokana-collective'].includes(row?.slug ?? '')
        ? {}
        : { coordinator_email: '' })
  );
}

export async function saveCredentialingSettings(
  tenantId: string,
  settings: CredentialingSettings
) {
  await getPool().query(
    `INSERT INTO public.medicaid_credentialing_settings (tenant_id, settings) VALUES ($1, $2)
     ON CONFLICT (tenant_id) DO UPDATE SET settings = EXCLUDED.settings`,
    [tenantId, settings]
  );
}

async function profiles(tenantId: string, db: Db, doulaId?: string) {
  const result = await db.query<CredentialProfile>(
    `SELECT id, full_name, email, phone, date_of_birth::text, npi::text, medicaid_gender,
            languages_other_than_english, certifications
     FROM public.doulas WHERE tenant_id = $1 AND ($2::uuid IS NULL OR id = $2)
     ORDER BY full_name, id`,
    [tenantId, doulaId ?? null]
  );
  return result.rows;
}

async function documents(tenantId: string, db: Db, doulaId?: string) {
  const result = await db.query<CredentialDocument & { doula_id: string }>(
    `SELECT DISTINCT ON (doc.doula_id, doc.document_type)
       doc.id, doc.doula_id, doc.document_type, doc.status, doc.uploaded_at,
       (doc.expires_at AT TIME ZONE 'UTC')::date::text AS expires_at
     FROM public.doula_documents AS doc
     JOIN public.doulas AS doula ON doula.id::text = doc.doula_id::text AND doula.tenant_id = doc.tenant_id
     WHERE doc.tenant_id = $1 AND doc.superseded_at IS NULL AND ($2::text IS NULL OR doc.doula_id::text = $2)
       AND doc.document_type = ANY($3::text[])
     ORDER BY doc.doula_id, doc.document_type, doc.uploaded_at DESC, doc.id DESC`,
    [tenantId, doulaId ?? null, CREDENTIAL_DOCUMENT_TYPES]
  );
  return result.rows;
}

export async function getDoulaCredentialing(tenantId: string, doulaId: string) {
  const db = getPool();
  const [people, docs, settings] = await Promise.all([
    profiles(tenantId, db, doulaId),
    documents(tenantId, db, doulaId),
    getCredentialingSettings(tenantId, db),
  ]);
  const person = people[0];
  if (!person) return null;
  const status = assessCredentials(person, docs, settings);
  return {
    ...status,
    gender_options: settings.gender_options,
    medicaid_gender: person.medicaid_gender,
    impact_status:
      docs.find((doc) => doc.document_type === 'impact_approval_letter')
        ?.status ?? 'missing',
    siu_cert_expires_at:
      docs.find((doc) => doc.document_type === 'siu_med_certificate')
        ?.expires_at ?? null,
  };
}

export async function matchingCredentials(
  tenantId: string,
  clientId: string,
  doulaId?: string
) {
  if (!isUuid(clientId) || (doulaId && !isUuid(doulaId))) return null;
  const db = getPool();
  const result = await db.query<{ payment_method: string | null }>(
    `SELECT payment_method FROM public.phi_clients
     WHERE tenant_id = $1 AND (id = $2::uuid OR client_id = $2::uuid)
     ORDER BY (id = $2::uuid) DESC LIMIT 1`,
    [tenantId, clientId]
  );
  if (
    !result.rows[0] ||
    resolveBillingPath(result.rows[0].payment_method) !== 'medicaid'
  )
    return null;
  if (doulaId) {
    const status = await getDoulaCredentialing(tenantId, doulaId);
    return status ? [{ id: doulaId, reasons: status.matchingReasons }] : [];
  }
  const [people, docs, settings] = await Promise.all([
    profiles(tenantId, db),
    documents(tenantId, db),
    getCredentialingSettings(tenantId, db),
  ]);
  const byDoula = groupDocuments(docs);
  return people.map((person) => ({
    id: person.id,
    reasons: assessCredentials(person, byDoula.get(person.id) ?? [], settings)
      .matchingReasons,
  }));
}

function groupDocuments(
  docs: Array<CredentialDocument & { doula_id: string }>
) {
  const map = new Map<string, CredentialDocument[]>();
  for (const doc of docs) {
    const existing = map.get(doc.doula_id);
    if (existing) existing.push(doc);
    else map.set(doc.doula_id, [doc]);
  }
  return map;
}

function expirationItems(
  profile: CredentialProfile,
  docs: CredentialDocument[]
) {
  return [
    ...docs
      .filter((doc) => doc.status !== 'rejected' && doc.expires_at)
      .map((doc) => ({
        key: doc.id,
        label: documentLabels[doc.document_type],
        date: doc.expires_at!,
      })),
    ...(profile.certifications ?? [])
      .filter(
        (cert) => cert.name && cert.expiration_date && !cert.no_expiration
      )
      .map((cert) => ({
        key: [
          'cert',
          cert.name.trim().toLowerCase(),
          cert.issuingOrganization?.trim().toLowerCase() ?? '',
        ].join(':'),
        label: 'Listed certification',
        date: cert.expiration_date!,
      })),
  ];
}

async function queueEmail(
  db: Db,
  tenantId: string,
  profile: CredentialProfile,
  settings: CredentialingSettings,
  eventKey: string,
  subject: string,
  detail: string
) {
  if (!settings.coordinator_email) return;
  const link = new URL(
    '/medicaid-credentialing',
    contractNotifications.frontendUrl
  );
  link.searchParams.set('doula', profile.id);
  await db.query(
    `INSERT INTO public.medicaid_credentialing_email (tenant_id, doula_id, event_key, recipient, subject, message)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
    [
      tenantId,
      profile.id,
      eventKey,
      settings.coordinator_email,
      subject,
      profile.full_name + '\n\n' + detail + '\n\n' + link.toString(),
    ]
  );
}

export async function reconcileCredentialing(
  tenantId: string,
  doulaId?: string,
  expirationNotices = false
) {
  await transaction(async (db) => {
    // Serialize state transitions, settings changes and export snapshots per tenant.
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      tenantId,
    ]);
    const settings = await getCredentialingSettings(tenantId, db);
    const people = await profiles(tenantId, db, doulaId);
    const docs = groupDocuments(await documents(tenantId, db, doulaId));
    const previous = await db.query<{
      doula_id: string;
      ready: boolean;
      docs_complete: boolean;
    }>(
      `SELECT doula_id, ready, docs_complete FROM public.medicaid_credentialing_state
       WHERE tenant_id = $1 AND ($2::uuid IS NULL OR doula_id = $2)`,
      [tenantId, doulaId ?? null]
    );
    const byId = new Map(previous.rows.map((entry) => [entry.doula_id, entry]));
    const today = dateInIllinois();
    for (const person of people) {
      const currentDocs = docs.get(person.id) ?? [];
      const status = assessCredentials(person, currentDocs, settings, today);
      const prior = byId.get(person.id);
      const newlyComplete = status.docs_complete && !prior?.docs_complete;
      if (status.medicaid_ready !== (prior?.ready ?? false)) {
        await db.query(
          'INSERT INTO public.medicaid_roster_event (tenant_id, doula_id, kind) VALUES ($1, $2, $3)',
          [tenantId, person.id, status.medicaid_ready ? 'added' : 'dropped']
        );
      }
      if (
        !prior ||
        prior.ready !== status.medicaid_ready ||
        prior.docs_complete !== status.docs_complete
      ) {
        const result = await db.query<{ docs_completed_at: string | null }>(
          `INSERT INTO public.medicaid_credentialing_state (tenant_id, doula_id, ready, docs_complete, docs_completed_at)
           VALUES ($1, $2, $3, $4, CASE WHEN $4 THEN clock_timestamp() ELSE NULL END)
           ON CONFLICT (tenant_id, doula_id) DO UPDATE SET ready = EXCLUDED.ready,
             docs_complete = EXCLUDED.docs_complete,
             docs_completed_at = CASE WHEN NOT EXCLUDED.docs_complete THEN NULL
               WHEN medicaid_credentialing_state.docs_complete THEN medicaid_credentialing_state.docs_completed_at
               ELSE clock_timestamp() END
           RETURNING docs_completed_at::text`,
          [tenantId, person.id, status.medicaid_ready, status.docs_complete]
        );
        if (newlyComplete) {
          await queueEmail(
            db,
            tenantId,
            person,
            settings,
            'docs:' + result.rows[0].docs_completed_at,
            'Medicaid documents on file',
            'SIU Med certificate and IMPACT approval letter are on file. ' +
              (status.medicaid_ready
                ? 'The doula is Medicaid ready.'
                : status.reasons.join('. ') + '.')
          );
        }
      }
      if (expirationNotices) {
        for (const item of expirationItems(person, currentDocs)) {
          const days = Math.round(
            (Date.parse(item.date) - Date.parse(today)) / 86_400_000
          );
          if (
            !Number.isFinite(days) ||
            days > settings.credential_expiration_reminder_days
          )
            continue;
          const expired = days <= 0;
          await queueEmail(
            db,
            tenantId,
            person,
            settings,
            [item.key, item.date, expired ? 'expired' : 'reminder'].join(':'),
            expired
              ? 'Doula credential expired'
              : 'Doula credential expiration reminder',
            item.label +
              (expired ? ' expired on ' : ' expires on ') +
              item.date +
              '.'
          );
        }
      }
    }
  });
}

export async function sendCredentialingEmails(
  tenantId: string,
  doulaId?: string
) {
  return transaction(async (db) => {
    const { rows } = await db.query<{
      doula_id: string;
      event_key: string;
      recipient: string;
      subject: string;
      message: string;
    }>(
      `SELECT doula_id, event_key, recipient, subject, message FROM public.medicaid_credentialing_email
       WHERE tenant_id = $1 AND ($2::uuid IS NULL OR doula_id = $2) AND sent_at IS NULL
       ORDER BY created_at LIMIT 30 FOR UPDATE SKIP LOCKED`,
      [tenantId, doulaId ?? null]
    );
    const email = new NodemailerService();
    let sent = 0;
    for (const row of rows) {
      try {
        await email.sendEmail(row.recipient, row.subject, row.message);
        await db.query(
          'UPDATE public.medicaid_credentialing_email SET sent_at = clock_timestamp() WHERE tenant_id = $1 AND doula_id = $2 AND event_key = $3',
          [tenantId, row.doula_id, row.event_key]
        );
        sent += 1;
      } catch {
        logger.warn(
          { context: 'MedicaidCredentialing' },
          'Could not deliver credentialing email'
        );
      }
    }
    return sent;
  });
}

export async function refreshCredentialing(
  tenantId: string | undefined,
  doulaId: string,
  email = false
) {
  if (!tenantId) return;
  try {
    await reconcileCredentialing(tenantId, doulaId);
    if (email) await sendCredentialingEmails(tenantId, doulaId);
  } catch {
    logger.warn(
      { context: 'MedicaidCredentialing' },
      'Credentialing refresh failed'
    );
  }
}

export async function setRosterStatus(
  tenantId: string,
  doulaId: string,
  mco: string,
  status: RosterStatus,
  actor: string,
  note: string | null
): Promise<boolean> {
  return transaction(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      tenantId,
    ]);
    const [person] = await profiles(tenantId, db, doulaId);
    if (
      !person ||
      !(await getCredentialingSettings(tenantId, db)).mcos.includes(mco)
    )
      return false;
    const previous = await db.query<{ status: RosterStatus }>(
      'SELECT status FROM public.medicaid_roster_status WHERE tenant_id = $1 AND doula_id = $2 AND mco = $3',
      [tenantId, doulaId, mco]
    );
    await db.query(
      `INSERT INTO public.medicaid_roster_status (tenant_id, doula_id, mco, status, actor, note)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (tenant_id, doula_id, mco) DO UPDATE SET status = EXCLUDED.status,
         status_changed_at = CASE WHEN medicaid_roster_status.status <> EXCLUDED.status
           THEN clock_timestamp() ELSE medicaid_roster_status.status_changed_at END,
         actor = EXCLUDED.actor, note = EXCLUDED.note`,
      [tenantId, doulaId, mco, status, actor, note]
    );
    if (status !== (previous.rows[0]?.status ?? 'not_on_roster')) {
      const kind =
        status === 'dropped'
          ? 'dropped'
          : status === 'not_on_roster'
            ? 'status'
            : 'added';
      await db.query(
        'INSERT INTO public.medicaid_roster_event (tenant_id, doula_id, mco, kind, status, actor) VALUES ($1, $2, $3, $4, $5, $6)',
        [tenantId, doulaId, mco, kind, status, actor]
      );
    }
    return true;
  });
}

async function coordinatorRows(
  tenantId: string,
  db: Db,
  settings: CredentialingSettings
) {
  const people = await profiles(tenantId, db);
  const docs = groupDocuments(await documents(tenantId, db));
  const statuses = await db.query<StoredRosterStatus>(
    `SELECT doula_id, mco, status, status_changed_at, note FROM public.medicaid_roster_status WHERE tenant_id = $1`,
    [tenantId]
  );
  const state = await db.query<{
    doula_id: string;
    docs_completed_at: string | null;
  }>(
    'SELECT doula_id, docs_completed_at FROM public.medicaid_credentialing_state WHERE tenant_id = $1',
    [tenantId]
  );
  const completedAt = new Map(
    state.rows.map((row) => [row.doula_id, row.docs_completed_at])
  );
  return people.map((profile) => {
    const currentDocs = docs.get(profile.id) ?? [];
    return {
      profile,
      documents: currentDocs,
      ...assessCredentials(profile, currentDocs, settings),
      expirations: expirationItems(profile, currentDocs).map(
        ({ date, label }) => ({ date, label })
      ),
      docs_completed_at: completedAt.get(profile.id) ?? null,
      rosters: settings.mcos.map((mco) => {
        const row = statuses.rows.find(
          (entry) => entry.doula_id === profile.id && entry.mco === mco
        );
        return {
          mco,
          status: row?.status ?? 'not_on_roster',
          status_changed_at: row?.status_changed_at ?? null,
          note: row?.note ?? null,
        };
      }),
    };
  });
}

export async function getCoordinatorView(tenantId: string, canManage: boolean) {
  if (canManage) await reconcileCredentialing(tenantId);
  const db = getPool();
  const settings = await getCredentialingSettings(tenantId, db);
  const rows = await coordinatorRows(tenantId, db, settings);
  return {
    settings: canManage ? settings : null,
    today: dateInIllinois(),
    rows: rows.map(({ profile, ...row }) => ({
      ...row,
      profile: {
        id: profile.id,
        full_name: profile.full_name,
        email: profile.email,
        phone: profile.phone,
        npi: profile.npi,
      },
      ...(canManage
        ? {}
        : {
            documents: [],
            expirations: [],
            rosters: [],
            docs_completed_at: null,
          }),
    })),
  };
}

export function csvCell(value: unknown): string {
  let text = value instanceof Date ? value.toISOString() : String(value ?? '');
  if (/^\s*[=+@-]|^[\t\r\n]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}

const columns = [
  'First name',
  'Last name',
  'NPI',
  'Date of birth',
  'Gender',
  'Languages',
  'Liability insurance on file',
  'Liability insurance expiration',
  'SIU document status',
  'SIU expiration',
  'IMPACT document status',
  'IMPACT expiration',
  'Medicaid ready',
  'MCO',
  'Roster status',
  'Roster status changed at',
  'Change',
];

export async function rosterExport(
  tenantId: string,
  scope: string,
  filter: ChangeFilter
) {
  await reconcileCredentialing(tenantId);
  return transaction(async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      tenantId,
    ]);
    const settings = await getCredentialingSettings(tenantId, db);
    if (scope !== ALL_MCOS && !settings.mcos.includes(scope)) return null;
    const cutoff = await db.query<{ value: string }>(
      'SELECT clock_timestamp()::text AS value'
    );
    const asOf = cutoff.rows[0].value;
    const cursor = await db.query<{ last_exported_at: string }>(
      'SELECT last_exported_at::text FROM public.medicaid_roster_export WHERE tenant_id = $1 AND scope = $2',
      [tenantId, scope]
    );
    const lastExportedAt = cursor.rows[0]?.last_exported_at ?? null;
    const changes = await db.query<{
      doula_id: string;
      mco: string | null;
      kind: 'added' | 'dropped';
    }>(
      `SELECT DISTINCT doula_id, mco, kind FROM public.medicaid_roster_event
       WHERE tenant_id = $1 AND happened_at > COALESCE($2::timestamptz, '-infinity')
         AND happened_at <= $3::timestamptz AND kind IN ('added', 'dropped')`,
      [tenantId, lastExportedAt, asOf]
    );
    const changed = new Set(
      changes.rows.map((entry) =>
        JSON.stringify([entry.doula_id, entry.mco, entry.kind])
      )
    );
    const rows = await coordinatorRows(tenantId, db, settings);
    const csv = [columns.map(csvCell).join(',')];
    let added = 0;
    let dropped = 0;
    for (const row of rows) {
      const { profile } = row;
      const [first, ...last] = profile.full_name.trim().split(/\s+/);
      const liability = row.documents.find(
        (doc) => doc.document_type === 'liability_insurance_certificate'
      );
      const siu = row.documents.find(
        (doc) => doc.document_type === 'siu_med_certificate'
      );
      const impact = row.documents.find(
        (doc) => doc.document_type === 'impact_approval_letter'
      );
      for (const roster of row.rosters.filter(
        (value) => scope === ALL_MCOS || value.mco === scope
      )) {
        const hasChange = (kind: 'added' | 'dropped') =>
          [null, roster.mco].some((mco) =>
            changed.has(JSON.stringify([profile.id, mco, kind]))
          );
        const adds = hasChange('added');
        const drops = hasChange('dropped');
        added += Number(adds);
        dropped += Number(drops);
        const include =
          filter === 'full'
            ? row.medicaid_ready
            : filter === 'added'
              ? adds
              : filter === 'dropped'
                ? drops
                : adds || drops;
        if (!include) continue;
        csv.push(
          [
            first,
            last.join(' '),
            profile.npi,
            profile.date_of_birth,
            profile.medicaid_gender,
            (profile.languages_other_than_english ?? []).join('; '),
            liability && liability.status !== 'rejected' ? 'yes' : 'no',
            liability?.expires_at,
            siu?.status ?? 'missing',
            siu?.expires_at,
            impact?.status ?? 'missing',
            impact?.expires_at,
            row.medicaid_ready ? 'yes' : 'no',
            roster.mco,
            roster.status,
            roster.status_changed_at,
            [adds ? 'added' : '', drops ? 'dropped' : '']
              .filter(Boolean)
              .join(', '),
          ]
            .map(csvCell)
            .join(',')
        );
      }
    }
    return {
      asOf,
      lastExportedAt,
      added,
      dropped,
      rowCount: csv.length - 1,
      csv: csv.join('\r\n') + '\r\n',
    };
  });
}

export async function recordRosterExport(
  tenantId: string,
  scope: string,
  asOf: string,
  actor: string
) {
  await getPool().query(
    `INSERT INTO public.medicaid_roster_export (tenant_id, scope, last_exported_at, actor) VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id, scope) DO UPDATE SET last_exported_at = EXCLUDED.last_exported_at, actor = EXCLUDED.actor
     WHERE medicaid_roster_export.last_exported_at < EXCLUDED.last_exported_at`,
    [tenantId, scope, asOf, actor]
  );
}
