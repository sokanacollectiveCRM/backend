import type { Response } from 'express';

import { DoulaController } from '../features/doulas/http/doulaController';
import type { AuthRequest } from '../types';

const member = {
  id: 'fictional',
  role: 'doula',
  firstname: 'Jordan',
  lastname: 'Testdoula',
  phone_number: '2025550100',
  address: '1 Test Street',
  city: 'Test City',
  state: 'IL',
  country: 'US',
  zip_code: '00000',
  date_of_birth: '1990-01-01',
  bio: 'Fictional test profile',
  pronouns: 'they/them',
  race_ethnicity: ['white'],
  languages_other_than_english: ['Spanish'],
  profile_review_status: 'draft',
};

function setup(fields = {}, status = 'uploaded') {
  const team = {
    getTeamMemberById: jest.fn().mockResolvedValue({ ...member, ...fields }),
    updateTeamMember: jest.fn().mockResolvedValue({ ...member, ...fields }),
    submitDoulaProfile: jest.fn().mockResolvedValue(true),
  };
  const email = jest.fn().mockResolvedValue(undefined);
  const controller = Object.assign(Object.create(DoulaController.prototype), {
    cloudSqlTeamService: team,
    completenessService: {
      getCompleteness: jest.fn().mockResolvedValue({ items: [{ status }] }),
    },
    doulaAvailabilityService: {
      getCurrentAvailabilityStatus: jest.fn().mockResolvedValue(undefined),
    },
    notifyDoulaProfileSubmitted: email,
  }) as DoulaController;
  const req = {
    user: { id: 'fictional' },
    get: () => 'true',
    header: () => 'true',
    body: {},
  } as unknown as AuthRequest;
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  return {
    controller,
    team,
    email,
    req,
    res,
    response: res as unknown as Response,
  };
}

it('saves an incomplete draft without submitting it or notifying reviewers', async () => {
  const { controller, team, email, req, response, res } = setup(
    { date_of_birth: null },
    'missing'
  );
  req.body = { date_of_birth: '', npi: '', address: '' };
  await controller.updateMyProfile(req, response);
  expect(res.json).toHaveBeenCalledWith(
    expect.objectContaining({ success: true })
  );
  expect(team.updateTeamMember).toHaveBeenCalledWith(
    'fictional',
    expect.objectContaining({ date_of_birth: null, npi: null })
  );
  expect(team.submitDoulaProfile).not.toHaveBeenCalled();
  expect(email).not.toHaveBeenCalled();
});
