/**
 * Comprehensive tests for `routes/policies.ts`.
 *
 * @author Luca Ostinelli
 */

import express from 'express';
import request from 'supertest';

let currentUser: { id: number; role: 'admin' | 'manager' | 'employee'; email: string } = {
  id: 1,
  role: 'admin',
  email: 'admin@example',
};

jest.mock('../middleware/auth', () => ({
  requireModuleForUser: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  authenticate: (req: any, _res: any, next: any) => {
    req.user = { ...currentUser, isActive: true, permissions: require("./helpers/permissions").permissionsForRole(currentUser.role) };
    next();
  },
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
  requireModule: () => (_req: any, _res: any, next: any) => next(),
  userHasPermission: (user: any, code: string) =>
    Boolean(user && user.permissions && user.permissions.includes(code)),
}));

jest.mock('../services/PolicyService');
jest.mock('../services/PolicyExceptionService');
jest.mock('../services/ApprovalMatrixService');
jest.mock('../services/PolicyValidator');

import { PolicyService } from '../services/PolicyService';
import { PolicyExceptionService } from '../services/PolicyExceptionService';
import { ApprovalMatrixService } from '../services/ApprovalMatrixService';
import { PolicyValidator } from '../services/PolicyValidator';
import { createPoliciesRouter } from '../routes/policies';
import { ConflictError, ForbiddenError, NotFoundError } from '../errors';
import { errorHandler } from '../middleware/errorHandler';

const fakePool = {} as never;

const mountApp = (): express.Express => {
  const app = express();
  app.use(express.json());
  app.use('/api/policies', createPoliciesRouter(fakePool));
  app.use(errorHandler);
  return app;
};

beforeEach(() => {
  jest.clearAllMocks();
  currentUser = { id: 1, role: 'admin', email: 'admin@example' };
});

describe('validation endpoint', () => {
  it('200 with the result', async () => {
    (PolicyValidator.prototype.validateAssignment as jest.Mock) = jest
      .fn()
      .mockResolvedValue({ ok: true });
    const res = await request(mountApp())
      .post('/api/policies/validate/assignment')
      .send({ userId: 1, shiftId: 2 });
    expect(res.status).toBe(200);
  });

  it('404 when entity missing', async () => {
    (PolicyValidator.prototype.validateAssignment as jest.Mock) = jest
      .fn()
      .mockRejectedValue(new NotFoundError('Shift not found'));
    const res = await request(mountApp())
      .post('/api/policies/validate/assignment')
      .send({ userId: 1, shiftId: 2 });
    expect(res.status).toBe(404);
  });

  it('400 on validation error', async () => {
    (PolicyValidator.prototype.validateAssignment as jest.Mock) = jest
      .fn()
      .mockRejectedValue(new Error('bad'));
    const res = await request(mountApp())
      .post('/api/policies/validate/assignment')
      .send({});
    expect(res.status).toBe(400);
  });
});

describe('approval matrix', () => {
  it('GET 200', async () => {
    (ApprovalMatrixService.prototype.list as jest.Mock) = jest.fn().mockResolvedValue([]);
    const res = await request(mountApp()).get('/api/policies/approval-matrix');
    expect(res.status).toBe(200);
  });

  it('GET 500 on error', async () => {
    (ApprovalMatrixService.prototype.list as jest.Mock) = jest.fn().mockRejectedValue(new Error('x'));
    const res = await request(mountApp()).get('/api/policies/approval-matrix');
    expect(res.status).toBe(500);
  });

  it('PUT 200 on update and forwards approverRoleId to the service', async () => {
    const update = jest.fn().mockResolvedValue({ changeType: 'a' });
    (ApprovalMatrixService.prototype.update as jest.Mock) = update;
    const res = await request(mountApp())
      .put('/api/policies/approval-matrix/policy_change')
      .send({ approverScope: 'company_role', approverRoleId: 3 });
    expect(res.status).toBe(200);
    // Regression guard: the frontend contract is approverRoleId (a roles.id
    // FK). A stale field name here would be silently stripped by Zod and
    // this assertion is what would have caught it.
    expect(update).toHaveBeenCalledWith(
      'policy_change',
      expect.objectContaining({ approverRoleId: 3 })
    );
  });

  it('PUT 404 on not found', async () => {
    (ApprovalMatrixService.prototype.update as jest.Mock) = jest
      .fn()
      .mockRejectedValue(new NotFoundError('Approval matrix entry not found'));
    const res = await request(mountApp())
      .put('/api/policies/approval-matrix/policy_change')
      .send({});
    expect(res.status).toBe(404);
  });

  it('PUT 500 on unexpected service error', async () => {
    (ApprovalMatrixService.prototype.update as jest.Mock) = jest
      .fn()
      .mockRejectedValue(new Error('bad'));
    const res = await request(mountApp())
      .put('/api/policies/approval-matrix/policy_change')
      .send({});
    expect(res.status).toBe(500);
  });
});

describe('exceptions', () => {
  it('GET 200 for admin (full filters)', async () => {
    (PolicyExceptionService.prototype.list as jest.Mock) = jest.fn().mockResolvedValue([]);
    const res = await request(mountApp()).get(
      '/api/policies/exceptions?policyId=1&targetType=user&targetId=2&status=pending&requestedByUserId=3'
    );
    expect(res.status).toBe(200);
  });

  it('GET 200 for employee (forces requester id)', async () => {
    currentUser = { id: 5, role: 'employee', email: 'e@x' };
    (PolicyExceptionService.prototype.list as jest.Mock) = jest.fn().mockResolvedValue([]);
    const res = await request(mountApp()).get('/api/policies/exceptions');
    expect(res.status).toBe(200);
  });

  it('GET 500 on error', async () => {
    (PolicyExceptionService.prototype.list as jest.Mock) = jest.fn().mockRejectedValue(new Error('x'));
    const res = await request(mountApp()).get('/api/policies/exceptions');
    expect(res.status).toBe(500);
  });

  it('POST 201 on create', async () => {
    (PolicyExceptionService.prototype.create as jest.Mock) = jest.fn().mockResolvedValue({ id: 1 });
    const res = await request(mountApp())
      .post('/api/policies/exceptions')
      .send({ policyId: 1, targetType: 'user', targetId: 2, reason: 'r' });
    expect(res.status).toBe(201);
  });

  it('POST 400 on error', async () => {
    (PolicyExceptionService.prototype.create as jest.Mock) = jest.fn().mockRejectedValue(new Error('bad'));
    const res = await request(mountApp()).post('/api/policies/exceptions').send({});
    expect(res.status).toBe(400);
  });

  for (const action of ['approve', 'reject'] as const) {
    describe(`POST /exceptions/:id/${action}`, () => {
      it('200', async () => {
        (PolicyExceptionService.prototype[action] as jest.Mock) = jest
          .fn()
          .mockResolvedValue({ id: 1 });
        const res = await request(mountApp())
          .post(`/api/policies/exceptions/1/${action}`)
          .send({ notes: 'ok' });
        expect(res.status).toBe(200);
      });

      it('404 not found', async () => {
        (PolicyExceptionService.prototype[action] as jest.Mock) = jest
          .fn()
          .mockRejectedValue(new NotFoundError('Exception not found'));
        const res = await request(mountApp()).post(`/api/policies/exceptions/1/${action}`).send({});
        expect(res.status).toBe(404);
      });

      it('403 forbidden', async () => {
        (PolicyExceptionService.prototype[action] as jest.Mock) = jest
          .fn()
          .mockRejectedValue(new ForbiddenError('Forbidden'));
        const res = await request(mountApp()).post(`/api/policies/exceptions/1/${action}`).send({});
        expect(res.status).toBe(403);
      });

      it('409 conflict', async () => {
        (PolicyExceptionService.prototype[action] as jest.Mock) = jest
          .fn()
          .mockRejectedValue(new ConflictError('already done'));
        const res = await request(mountApp()).post(`/api/policies/exceptions/1/${action}`).send({});
        expect(res.status).toBe(409);
      });
    });
  }

  describe('POST /exceptions/:id/cancel', () => {
    it('handles 200/404/403/409', async () => {
      const cancel = (mock: jest.Mock) => {
        (PolicyExceptionService.prototype.cancel as jest.Mock) = mock;
      };
      cancel(jest.fn().mockResolvedValue({ id: 1 }));
      let res = await request(mountApp()).post('/api/policies/exceptions/1/cancel');
      expect(res.status).toBe(200);

      cancel(jest.fn().mockRejectedValue(new NotFoundError('not found')));
      res = await request(mountApp()).post('/api/policies/exceptions/1/cancel');
      expect(res.status).toBe(404);

      cancel(jest.fn().mockRejectedValue(new ForbiddenError('Forbidden')));
      res = await request(mountApp()).post('/api/policies/exceptions/1/cancel');
      expect(res.status).toBe(403);

      cancel(jest.fn().mockRejectedValue(new ConflictError('already')));
      res = await request(mountApp()).post('/api/policies/exceptions/1/cancel');
      expect(res.status).toBe(409);
    });
  });
});

describe('policies CRUD', () => {
  it('GET / 200', async () => {
    (PolicyService.prototype.list as jest.Mock) = jest.fn().mockResolvedValue([]);
    const res = await request(mountApp()).get('/api/policies');
    expect(res.status).toBe(200);
  });

  it('GET / 500 on error', async () => {
    (PolicyService.prototype.list as jest.Mock) = jest.fn().mockRejectedValue(new Error('x'));
    const res = await request(mountApp()).get('/api/policies');
    expect(res.status).toBe(500);
  });

  it('GET /:id 404 missing', async () => {
    (PolicyService.prototype.getById as jest.Mock) = jest.fn().mockResolvedValue(null);
    const res = await request(mountApp()).get('/api/policies/9');
    expect(res.status).toBe(404);
  });

  it('GET /:id 200 found', async () => {
    (PolicyService.prototype.getById as jest.Mock) = jest.fn().mockResolvedValue({ id: 9 });
    const res = await request(mountApp()).get('/api/policies/9');
    expect(res.status).toBe(200);
  });

  it('GET /:id 500 on error', async () => {
    (PolicyService.prototype.getById as jest.Mock) = jest.fn().mockRejectedValue(new Error('x'));
    const res = await request(mountApp()).get('/api/policies/9');
    expect(res.status).toBe(500);
  });

  it('POST 201', async () => {
    (PolicyService.prototype.create as jest.Mock) = jest.fn().mockResolvedValue({ id: 1 });
    const res = await request(mountApp())
      .post('/api/policies')
      .send({ scopeType: 'global', policyKey: 'k', policyValue: '1' });
    expect(res.status).toBe(201);
  });

  it('POST 400 on error', async () => {
    (PolicyService.prototype.create as jest.Mock) = jest.fn().mockRejectedValue(new Error('bad'));
    const res = await request(mountApp()).post('/api/policies').send({});
    expect(res.status).toBe(400);
  });

  describe('PUT /:id', () => {
    it('404 when missing', async () => {
      (PolicyService.prototype.getById as jest.Mock) = jest.fn().mockResolvedValue(null);
      const res = await request(mountApp()).put('/api/policies/9').send({});
      expect(res.status).toBe(404);
    });

    it('403 when not owner and not admin', async () => {
      currentUser = { id: 8, role: 'manager', email: 'm@x' };
      (PolicyService.prototype.getById as jest.Mock) = jest
        .fn()
        .mockResolvedValue({ id: 9, imposedByUserId: 999 });
      const res = await request(mountApp()).put('/api/policies/9').send({});
      expect(res.status).toBe(403);
    });

    it('200 when admin updates anyone', async () => {
      (PolicyService.prototype.getById as jest.Mock) = jest
        .fn()
        .mockResolvedValue({ id: 9, imposedByUserId: 999 });
      (PolicyService.prototype.update as jest.Mock) = jest.fn().mockResolvedValue({ id: 9 });
      const res = await request(mountApp()).put('/api/policies/9').send({ policyValue: 'v' });
      expect(res.status).toBe(200);
    });

    it('500 on unexpected service error', async () => {
      (PolicyService.prototype.getById as jest.Mock) = jest
        .fn()
        .mockResolvedValue({ id: 9, imposedByUserId: 1 });
      (PolicyService.prototype.update as jest.Mock) = jest.fn().mockRejectedValue(new Error('bad'));
      const res = await request(mountApp()).put('/api/policies/9').send({});
      expect(res.status).toBe(500);
    });

    it('404 on service "not found"', async () => {
      (PolicyService.prototype.getById as jest.Mock) = jest
        .fn()
        .mockResolvedValue({ id: 9, imposedByUserId: 1 });
      (PolicyService.prototype.update as jest.Mock) = jest
        .fn()
        .mockRejectedValue(new NotFoundError('Policy not found'));
      const res = await request(mountApp()).put('/api/policies/9').send({});
      expect(res.status).toBe(404);
    });
  });

  describe('DELETE /:id', () => {
    it('404 when missing', async () => {
      (PolicyService.prototype.getById as jest.Mock) = jest.fn().mockResolvedValue(null);
      const res = await request(mountApp()).delete('/api/policies/9');
      expect(res.status).toBe(404);
    });

    it('403 when not owner and not admin', async () => {
      currentUser = { id: 8, role: 'manager', email: 'm@x' };
      (PolicyService.prototype.getById as jest.Mock) = jest
        .fn()
        .mockResolvedValue({ id: 9, imposedByUserId: 999 });
      const res = await request(mountApp()).delete('/api/policies/9');
      expect(res.status).toBe(403);
    });

    it('200 on success (admin or owner)', async () => {
      (PolicyService.prototype.getById as jest.Mock) = jest
        .fn()
        .mockResolvedValue({ id: 9, imposedByUserId: 1 });
      (PolicyService.prototype.remove as jest.Mock) = jest.fn().mockResolvedValue(undefined);
      const res = await request(mountApp()).delete('/api/policies/9');
      expect(res.status).toBe(200);
    });

    it('500 on unexpected service error', async () => {
      (PolicyService.prototype.getById as jest.Mock) = jest
        .fn()
        .mockResolvedValue({ id: 9, imposedByUserId: 1 });
      (PolicyService.prototype.remove as jest.Mock) = jest.fn().mockRejectedValue(new Error('bad'));
      const res = await request(mountApp()).delete('/api/policies/9');
      expect(res.status).toBe(500);
    });
  });
});

describe('compliance presets', () => {
  it('GET /presets lists the available presets without touching the DB', async () => {
    const res = await request(mountApp()).get('/api/policies/presets');
    expect(res.status).toBe(200);
    expect(res.body.data.some((p: { key: string }) => p.key === 'eu_working_time_directive')).toBe(true);
    expect(PolicyService.prototype.list).not.toHaveBeenCalled();
  });

  it('POST /presets/:code/apply creates a row per rule when none exists yet', async () => {
    (PolicyService.prototype.list as jest.Mock) = jest.fn().mockResolvedValue([]);
    (PolicyService.prototype.create as jest.Mock) = jest
      .fn()
      .mockImplementation((input) => Promise.resolve({ id: Math.random(), ...input }));

    const res = await request(mountApp()).post('/api/policies/presets/eu_working_time_directive/apply');

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(3);
    expect(PolicyService.prototype.create).toHaveBeenCalledTimes(3);
    // Every rule lands as a global policy, not scoped to a schedule/org unit.
    for (const call of (PolicyService.prototype.create as jest.Mock).mock.calls) {
      expect(call[0].scopeType).toBe('global');
    }
  });

  it('POST /presets/:code/apply updates the existing global policy instead of duplicating it', async () => {
    (PolicyService.prototype.list as jest.Mock) = jest.fn().mockResolvedValue([
      { id: 5, scopeType: 'global', policyKey: 'min_rest_hours', policyValue: { hours: 8 } },
    ]);
    (PolicyService.prototype.update as jest.Mock) = jest
      .fn()
      .mockImplementation((id, patch) => Promise.resolve({ id, scopeType: 'global', policyKey: 'min_rest_hours', ...patch }));
    (PolicyService.prototype.create as jest.Mock) = jest
      .fn()
      .mockImplementation((input) => Promise.resolve({ id: Math.random(), ...input }));

    const res = await request(mountApp()).post('/api/policies/presets/eu_working_time_directive/apply');

    expect(res.status).toBe(200);
    expect(PolicyService.prototype.update).toHaveBeenCalledWith(
      5,
      expect.objectContaining({ policyValue: { hours: 11 } })
    );
    // The other two rules (no existing row) still go through create.
    expect(PolicyService.prototype.create).toHaveBeenCalledTimes(2);
  });

  it('POST /presets/:code/apply 400s for an unknown preset key', async () => {
    const res = await request(mountApp()).post('/api/policies/presets/not-a-real-preset/apply');
    expect(res.status).toBe(400);
  });
});
