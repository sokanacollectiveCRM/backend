import { type Response, Router } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

import { logger } from '../../common/utils/logger';
import { getPool } from '../../db/cloudSqlPool';
import authMiddleware from '../../middleware/authMiddleware';
import authorizeRoles from '../../middleware/authorizeRoles';
import type { AuthRequest } from '../../types';
import { runWithTenant } from '../tenancy';
import { settingsSchema } from './policy';
import {
  getCoordinatorView,
  matchingCredentials,
  reconcileCredentialing,
  recordRosterExport,
  rosterExport,
  saveCredentialingSettings,
  sendCredentialingEmails,
  setRosterStatus,
} from './store';

function cronSecretMatches(expected?: string, received?: string): boolean {
  if (!expected || !received) return false;
  const hash = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(hash(expected), hash(received));
}

function scoped(
  roles: string[],
  handler: (req: AuthRequest, res: Response, tenantId: string) => Promise<void>
) {
  return [
    authMiddleware,
    (
      req: AuthRequest,
      res: Response,
      next: Parameters<typeof authorizeRoles>[2]
    ) => authorizeRoles(req, res, next, roles),
    async (req: AuthRequest, res: Response) => {
      if (!req.tenant?.id) {
        res.status(403).json({
          error: 'Select an organization to manage Medicaid credentials.',
        });
        return;
      }
      try {
        await handler(req, res, req.tenant.id);
      } catch {
        logger.error(
          { context: 'MedicaidCredentialing' },
          'Credentialing request failed'
        );
        res.status(500).json({
          error: 'The Medicaid credentialing request could not be completed.',
        });
      }
    },
  ];
}

const coordinatorRoles = ['admin', 'medicaid_coordinator'];

export const credentialingRoutes = Router();

credentialingRoutes.get(
  '/',
  ...scoped([...coordinatorRoles, 'billing'], async (req, res, tenantId) => {
    res
      .set('Cache-Control', 'no-store')
      .json(await getCoordinatorView(tenantId, req.user?.role !== 'billing'));
  })
);

credentialingRoutes.put(
  '/settings',
  ...scoped(coordinatorRoles, async (req, res, tenantId) => {
    const parsed = settingsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0].message });
      return;
    }
    await saveCredentialingSettings(tenantId, parsed.data);
    await reconcileCredentialing(tenantId);
    res.json({ success: true });
  })
);

const rosterStatusSchema = z.object({
  mco: z.string().trim().min(1).max(120),
  status: z.enum(['not_on_roster', 'submitted', 'added', 'dropped']),
  note: z.string().trim().max(500).nullish(),
});

credentialingRoutes.put(
  '/roster/:doulaId',
  ...scoped(coordinatorRoles, async (req, res, tenantId) => {
    const parsed = rosterStatusSchema.safeParse(req.body);
    const id = z.string().uuid().safeParse(req.params.doulaId);
    if (!parsed.success || !id.success) {
      res
        .status(400)
        .json({ error: 'Enter a configured MCO and a valid roster status.' });
      return;
    }
    const { mco, status, note } = parsed.data;
    const ok = await setRosterStatus(
      tenantId,
      id.data,
      mco,
      status,
      String(req.user!.id),
      note || null
    );
    if (!ok) res.status(404).json({ error: 'Doula or MCO not found.' });
    else res.json({ success: true });
  })
);

const exportSchema = z.object({
  mco: z.string().min(1).max(120).default('all'),
  change: z.enum(['full', 'added', 'dropped', 'both']).default('full'),
  preview: z.enum(['true', 'false']).default('false'),
});

credentialingRoutes.get(
  '/export',
  ...scoped(coordinatorRoles, async (req, res, tenantId) => {
    const parsed = exportSchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'Choose a valid MCO and change filter.' });
      return;
    }
    const { mco, change, preview } = parsed.data;
    const snapshot = await rosterExport(tenantId, mco, change);
    if (!snapshot) {
      res.status(404).json({ error: 'MCO not found.' });
      return;
    }
    const { lastExportedAt, added, dropped, rowCount, csv, asOf } = snapshot;
    res.set('Cache-Control', 'no-store');
    if (preview === 'true') {
      res.json({ lastExportedAt, added, dropped, rowCount });
      return;
    }
    const actor = String(req.user!.id);
    res.once('finish', () => {
      void runWithTenant(tenantId, () =>
        recordRosterExport(tenantId, mco, asOf, actor)
      ).catch(() => {
        logger.error(
          { context: 'MedicaidCredentialing' },
          'Could not record roster download'
        );
      });
    });
    res.attachment('medicaid-roster.csv').type('text/csv').send(csv);
  })
);

credentialingRoutes.get(
  '/matching/:clientId',
  ...scoped(['admin'], async (req, res, tenantId) => {
    const id = z.string().uuid().safeParse(req.params.clientId);
    if (!id.success) {
      res.status(400).json({ error: 'Invalid client identifier.' });
      return;
    }
    const candidates = await matchingCredentials(tenantId, id.data);
    res
      .set('Cache-Control', 'no-store')
      .json({ medicaid: candidates !== null, candidates: candidates ?? [] });
  })
);

export const credentialingCronRoutes = Router();

credentialingCronRoutes.post('/credential-expirations', async (req, res) => {
  if (
    process.env.CREDENTIALING_CRON_ENABLED !== 'true' ||
    !cronSecretMatches(
      process.env.CRON_CREDENTIALING_SECRET,
      req.header('x-cron-secret')
    )
  ) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  try {
    const { rows } = await getPool().query<{ id: string }>(
      'SELECT id FROM public.tenants'
    );
    let sent = 0;
    for (const { id } of rows) {
      sent += await runWithTenant(id, async () => {
        await reconcileCredentialing(id, undefined, true);
        return sendCredentialingEmails(id);
      });
    }
    res.json({ sent });
  } catch {
    logger.error(
      { context: 'MedicaidCredentialing' },
      'Credentialing cron failed'
    );
    res
      .status(500)
      .json({ error: 'Credentialing reminders could not be processed.' });
  }
});
