import express from 'express';
import request from 'supertest';

import { credentialingRoutes } from './routes';
import { recordRosterExport, rosterExport, setRosterStatus } from './store';

jest.mock('../../middleware/authMiddleware', () => ({
  __esModule: true,
  default: (req: any, _res: unknown, next: () => void) => {
    req.user = {
      id: 'fictional-actor',
      email: 'staff@example.test',
      role: req.get('test-role'),
    };
    req.tenant = { id: 'fictional-tenant' };
    next();
  },
}));

jest.mock('./store', () => ({
  getCoordinatorView: jest.fn(),
  matchingCredentials: jest.fn(),
  reconcileCredentialing: jest.fn(),
  recordRosterExport: jest.fn().mockResolvedValue(undefined),
  rosterExport: jest.fn(),
  saveCredentialingSettings: jest.fn(),
  sendCredentialingEmails: jest.fn(),
  setRosterStatus: jest.fn().mockResolvedValue(true),
}));

const app = express()
  .use(express.json())
  .use('/credentialing', credentialingRoutes);
const doulaId = '11111111-1111-4111-8111-111111111111';
const snapshot = {
  asOf: '2030-01-02T12:00:00Z',
  lastExportedAt: '2030-01-01T12:00:00Z',
  added: 1,
  dropped: 0,
  rowCount: 1,
  csv: '"First name","Last name"\r\n"Jordan","Testdoula"\r\n',
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(rosterExport).mockResolvedValue(snapshot);
});

it.each(['doula', 'billing', 'client'])(
  'denies roster downloads by %s',
  async (role) => {
    await request(app)
      .get('/credentialing/export')
      .set('test-role', role)
      .expect(403);
    expect(rosterExport).not.toHaveBeenCalled();
  }
);

it('previews filtered changes without moving the cursor', async () => {
  const query = {
    mco: 'DEV Placeholder MCO A',
    change: 'added',
    preview: 'true',
  };
  const response = await request(app)
    .get('/credentialing/export')
    .query(query)
    .set('test-role', 'medicaid_coordinator')
    .expect(200);
  expect(response.body).toEqual({
    lastExportedAt: snapshot.lastExportedAt,
    added: 1,
    dropped: 0,
    rowCount: 1,
  });
  expect(rosterExport).toHaveBeenCalledWith(
    'fictional-tenant',
    query.mco,
    query.change
  );
  expect(recordRosterExport).not.toHaveBeenCalled();
});

it('records the coordinator and scope once the CSV response finishes', async () => {
  const query = { mco: 'DEV Placeholder MCO B', change: 'dropped' };
  const response = await request(app)
    .get('/credentialing/export')
    .query(query)
    .set('test-role', 'medicaid_coordinator')
    .expect(200);
  expect(response.headers['content-disposition']).toContain(
    'medicaid-roster.csv'
  );
  expect(response.text).toBe(snapshot.csv);
  expect(recordRosterExport).toHaveBeenCalledWith(
    'fictional-tenant',
    query.mco,
    snapshot.asOf,
    'fictional-actor'
  );
});

it('records the roster status for the requested tenant and MCO', async () => {
  const payload = {
    mco: 'DEV Placeholder MCO A',
    status: 'submitted',
    note: 'Fictional roster test',
  };
  await request(app)
    .put('/credentialing/roster/' + doulaId)
    .send(payload)
    .set('test-role', 'medicaid_coordinator')
    .expect(200);
  expect(setRosterStatus).toHaveBeenCalledWith(
    'fictional-tenant',
    doulaId,
    payload.mco,
    payload.status,
    'fictional-actor',
    payload.note
  );
});
