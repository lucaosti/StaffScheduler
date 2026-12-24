/**
 * Route handler tests for `routes/approvalWorkflows.ts`.
 *
 * Auth middleware is stubbed so that req.user is configurable per test.
 * ApprovalWorkflowService and ApprovalDecisionService are fully mocked. Auth rejection is simulated by
 * controlling `authMode` (pass | reject401 | reject403).
 *
 * @author Luca Ostinelli
 */

import express from 'express';
import request from 'supertest';

// Shared mutable auth state — mutated per test via helpers below.
const authState = { mode: 'pass' as 'pass' | 'reject401' | 'reject403' };

jest.mock('../middleware/auth', () => ({
  authenticate: (req: any, res: any, next: any) => {
    if (authState.mode === 'reject401') {
      return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'No token' } });
    }
    req.user = { id: 1, role: 'admin', isActive: true, permissions: ['approval.manage'] };
    next();
  },
  requirePermission: () => (_req: any, res: any, next: any) => {
    if (authState.mode === 'reject403') {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Missing permission' } });
    }
    next();
  },
  requireModule: () => (_req: any, _res: any, next: any) => next(),
  requireModuleForUser: () => (_req: any, _res: any, next: any) => next(),
  userHasPermission: (user: any, code: string) =>
    Boolean(user && user.permissions && user.permissions.includes(code)),
}));

jest.mock('../services/ApprovalWorkflowService');
jest.mock('../services/ApprovalDecisionService');

import { ApprovalWorkflowService } from '../services/ApprovalWorkflowService';
import { ApprovalDecisionService } from '../services/ApprovalDecisionService';
import { createApprovalWorkflowsRouter } from '../routes/approvalWorkflows';
import { ConflictError, NotFoundError } from '../errors';
import { errorHandler } from '../middleware/errorHandler';

const fakePool = {} as never;

const mountApp = (): express.Express => {
  const app = express();
  app.use(express.json());
  app.use('/api/approval-workflows', createApprovalWorkflowsRouter(fakePool));
  app.use(errorHandler);
  return app;
};

beforeEach(() => {
  jest.clearAllMocks();
  authState.mode = 'pass';
});

// ── GET / ─────────────────────────────────────────────────────────────────────

describe('approval workflows GET /', () => {
  it('returns 401 when not authenticated', async () => {
    authState.mode = 'reject401';
    const res = await request(mountApp()).get('/api/approval-workflows');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  it('returns 403 when permission missing', async () => {
    authState.mode = 'reject403';
    const res = await request(mountApp()).get('/api/approval-workflows');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('returns 200 with workflow list', async () => {
    (ApprovalWorkflowService.prototype.listWorkflows as jest.Mock) = jest
      .fn()
      .mockResolvedValue([{ id: 1, changeType: 'ShiftSwap.Request' }, { id: 2, changeType: 'TimeOff.Request' }]);

    const res = await request(mountApp()).get('/api/approval-workflows');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveLength(2);
  });

  it('returns 200 with empty list', async () => {
    (ApprovalWorkflowService.prototype.listWorkflows as jest.Mock) = jest
      .fn()
      .mockResolvedValue([]);

    const res = await request(mountApp()).get('/api/approval-workflows');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(0);
  });

  it('returns 500 on service error', async () => {
    (ApprovalWorkflowService.prototype.listWorkflows as jest.Mock) = jest
      .fn()
      .mockRejectedValue(new Error('db error'));

    const res = await request(mountApp()).get('/api/approval-workflows');
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
  });
});

// ── GET /:type ────────────────────────────────────────────────────────────────

describe('approval workflows GET /:type', () => {
  it('returns 200 when workflow found', async () => {
    (ApprovalWorkflowService.prototype.getWorkflowByChangeType as jest.Mock) = jest
      .fn()
      .mockResolvedValue({ id: 1, changeType: 'ShiftSwap.Request', steps: [] });

    const res = await request(mountApp()).get('/api/approval-workflows/ShiftSwap.Request');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.changeType).toBe('ShiftSwap.Request');
  });

  it('returns 404 when workflow not found', async () => {
    (ApprovalWorkflowService.prototype.getWorkflowByChangeType as jest.Mock) = jest
      .fn()
      .mockResolvedValue(null);

    const res = await request(mountApp()).get('/api/approval-workflows/nonexistent');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('returns 500 on service error', async () => {
    (ApprovalWorkflowService.prototype.getWorkflowByChangeType as jest.Mock) = jest
      .fn()
      .mockRejectedValue(new Error('db error'));

    const res = await request(mountApp()).get('/api/approval-workflows/ShiftSwap.Request');
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
  });
});

// ── POST / ───────────────────────────────────────────────────────────────────

describe('approval workflows POST /', () => {
  const validBody = {
    changeType: 'ShiftSwap.Request',
    description: 'Shift swap approval',
    steps: [{ stepOrder: 1, approverScope: 'company_user' }],
  };

  it('returns 201 on successful creation', async () => {
    (ApprovalWorkflowService.prototype.createWorkflow as jest.Mock) = jest
      .fn()
      .mockResolvedValue({ id: 5, ...validBody });

    const res = await request(mountApp())
      .post('/api/approval-workflows')
      .send(validBody);

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.id).toBe(5);
    expect(res.body.message).toBe('Workflow created');
  });

  it('returns 400 when changeType is missing', async () => {
    const res = await request(mountApp())
      .post('/api/approval-workflows')
      .send({ steps: [{ stepOrder: 1, approverScope: 'company_user' }] });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 400 when changeType is not one of the request types', async () => {
    const res = await request(mountApp())
      .post('/api/approval-workflows')
      .send({ ...validBody, changeType: 'ShiftSwap.Requests' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 400 when steps array is empty', async () => {
    const res = await request(mountApp())
      .post('/api/approval-workflows')
      .send({ changeType: 'ShiftSwap.Request', steps: [] });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 400 when steps is missing', async () => {
    const res = await request(mountApp())
      .post('/api/approval-workflows')
      .send({ changeType: 'ShiftSwap.Request' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 409 on duplicate change type', async () => {
    (ApprovalWorkflowService.prototype.createWorkflow as jest.Mock) = jest
      .fn()
      .mockRejectedValue(new ConflictError('Workflow for this change type already exists'));

    const res = await request(mountApp())
      .post('/api/approval-workflows')
      .send(validBody);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
  });

  it('returns 500 on unknown service error', async () => {
    (ApprovalWorkflowService.prototype.createWorkflow as jest.Mock) = jest
      .fn()
      .mockRejectedValue(new Error('db failure'));

    const res = await request(mountApp())
      .post('/api/approval-workflows')
      .send(validBody);

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
  });

  it('returns 401 when not authenticated', async () => {
    authState.mode = 'reject401';
    const res = await request(mountApp())
      .post('/api/approval-workflows')
      .send(validBody);
    expect(res.status).toBe(401);
  });

  it('returns 403 when permission missing', async () => {
    authState.mode = 'reject403';
    const res = await request(mountApp())
      .post('/api/approval-workflows')
      .send(validBody);
    expect(res.status).toBe(403);
  });
});

// ── PUT /:id ──────────────────────────────────────────────────────────────────

describe('approval workflows PUT /:id', () => {
  it('returns 200 on successful update', async () => {
    (ApprovalWorkflowService.prototype.updateWorkflow as jest.Mock) = jest
      .fn()
      .mockResolvedValue({ id: 3, changeType: 'TimeOff.Request', steps: [] });

    const res = await request(mountApp())
      .put('/api/approval-workflows/3')
      .send({ description: 'Updated' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.id).toBe(3);
    expect(res.body.message).toBe('Workflow updated');
  });

  it('returns 404 when workflow not found', async () => {
    (ApprovalWorkflowService.prototype.updateWorkflow as jest.Mock) = jest
      .fn()
      .mockRejectedValue(new NotFoundError('Workflow not found'));

    const res = await request(mountApp())
      .put('/api/approval-workflows/99')
      .send({ description: 'Updated' });

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('returns 400 for invalid (zero) id param', async () => {
    const res = await request(mountApp())
      .put('/api/approval-workflows/0')
      .send({});
    expect(res.status).toBe(400);
  });

  it('returns 500 on unexpected error', async () => {
    (ApprovalWorkflowService.prototype.updateWorkflow as jest.Mock) = jest
      .fn()
      .mockRejectedValue(new Error('db error'));

    const res = await request(mountApp())
      .put('/api/approval-workflows/3')
      .send({ description: 'Updated' });

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
  });
});

// ── DELETE /:id ───────────────────────────────────────────────────────────────

describe('approval workflows DELETE /:id', () => {
  it('returns 200 on successful delete', async () => {
    (ApprovalWorkflowService.prototype.deleteWorkflow as jest.Mock) = jest
      .fn()
      .mockResolvedValue(undefined);

    const res = await request(mountApp()).delete('/api/approval-workflows/3');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe('Workflow deleted');
  });

  it('returns 404 when workflow not found', async () => {
    (ApprovalWorkflowService.prototype.deleteWorkflow as jest.Mock) = jest
      .fn()
      .mockRejectedValue(new NotFoundError('Workflow not found'));

    const res = await request(mountApp()).delete('/api/approval-workflows/99');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('returns 400 for invalid (zero) id param', async () => {
    const res = await request(mountApp()).delete('/api/approval-workflows/0');
    expect(res.status).toBe(400);
  });

  it('returns 500 on unexpected error', async () => {
    (ApprovalWorkflowService.prototype.deleteWorkflow as jest.Mock) = jest
      .fn()
      .mockRejectedValue(new Error('db failure'));

    const res = await request(mountApp()).delete('/api/approval-workflows/3');
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
  });
});

// ── POST /escalate ────────────────────────────────────────────────────────────

describe('approval workflows POST /escalate', () => {
  it('returns 200 with overdue escalations', async () => {
    const mockResult = { escalated: 1, items: [{ pendingApprovalId: 10, entityRef: { timeOffRequestId: 5 }, escalatedToUserId: 3 }] };
    (ApprovalDecisionService.prototype.processEscalations as jest.Mock) = jest
      .fn()
      .mockResolvedValue(mockResult);

    const res = await request(mountApp())
      .post('/api/approval-workflows/escalate')
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.escalated).toBe(1);
    expect(res.body.data.items).toHaveLength(1);
  });

  it('returns 200 with no escalations', async () => {
    const mockResult = { escalated: 0, items: [] };
    (ApprovalDecisionService.prototype.processEscalations as jest.Mock) = jest
      .fn()
      .mockResolvedValue(mockResult);

    const res = await request(mountApp())
      .post('/api/approval-workflows/escalate')
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.data.escalated).toBe(0);
    expect(ApprovalDecisionService.prototype.processEscalations).toHaveBeenCalledWith();
  });

  it('returns 500 on service error', async () => {
    (ApprovalDecisionService.prototype.processEscalations as jest.Mock) = jest
      .fn()
      .mockRejectedValue(new Error('db error during escalation sweep'));

    const res = await request(mountApp())
      .post('/api/approval-workflows/escalate')
      .send({});

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
  });

  it('returns 401 when not authenticated', async () => {
    authState.mode = 'reject401';
    const res = await request(mountApp())
      .post('/api/approval-workflows/escalate')
      .send({});
    expect(res.status).toBe(401);
  });

  it('returns 403 when permission missing', async () => {
    authState.mode = 'reject403';
    const res = await request(mountApp())
      .post('/api/approval-workflows/escalate')
      .send({});
    expect(res.status).toBe(403);
  });
});
