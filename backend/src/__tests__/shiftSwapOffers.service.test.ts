/**
 * ShiftSwapOfferService — open shift board unit tests.
 *
 * Covers posting an assignment as an open offer, listing/scoping the board,
 * cancelling an offer, and claiming one (which produces a real shift-swap
 * request through the same approval machinery the targeted flow uses).
 */

import { swapParties } from './helpers/swapParties';
import { ShiftSwapService } from '../services/ShiftSwapService';
import { ShiftSwapOfferService } from '../services/ShiftSwapOfferService';
import { findUnplaceable } from '../services/placement';

jest.mock('../services/placement', () => ({ ...jest.requireActual('../services/placement'), findUnplaceable: jest.fn() }));

type Tuple = [unknown, unknown];

const assignmentRow = (overrides: Record<string, unknown> = {}) => ({
  id: 100,
  user_id: 7,
  status: 'confirmed',
  date: '2099-01-01',
  ...overrides,
});

const offerRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  assignment_id: 100,
  user_id: 7,
  notes: null,
  status: 'open',
  claimed_by_swap_request_id: null,
  created_at: 't',
  updated_at: 't',
  ...overrides,
});

const swapRow = (overrides: Record<string, unknown> = {}) => ({
  ...swapParties,
  id: 501,
  requester_user_id: 7,
  requester_assignment_id: 100,
  target_user_id: 9,
  target_assignment_id: 200,
  status: 'pending',
  declined_by: null,
  notes: null,
  reviewer_id: null,
  reviewed_at: null,
  review_notes: null,
  created_at: 't',
  updated_at: 't',
  ...overrides,
});

const workflow = {
  id: 10,
  changeType: 'ShiftSwap.Request',
  description: null,
  steps: [{ id: 20, workflowId: 10, stepOrder: 1, approverScope: 'unit_structure' }],
};

const makePool = () => {
  const execute = jest.fn().mockResolvedValue([[], null]);
  const conn = {
    execute: jest.fn(),
    beginTransaction: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
    release: jest.fn(),
  };
  const getConnection = jest.fn().mockResolvedValue(conn);
  return { pool: { execute, getConnection } as never, execute, conn };
};

/** Builds a `ShiftSwapOfferService` wired to a real `ShiftSwapService` over the same pool. */
const makeOfferService = (pool: unknown) => new ShiftSwapOfferService(pool as never, new ShiftSwapService(pool as never));

describe('ShiftSwapOfferService.createOpenOffer', () => {
  it('throws when the assignment does not exist', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = makeOfferService(pool);
    await expect(svc.createOpenOffer(7, 100)).rejects.toThrow('Assignment not found');
  });

  it('refuses an assignment the caller does not own', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[assignmentRow({ user_id: 99 })], null] as Tuple);
    const svc = makeOfferService(pool);
    await expect(svc.createOpenOffer(7, 100)).rejects.toThrow('You can only offer your own assignment');
  });

  it('refuses an assignment that is not pending or confirmed', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[assignmentRow({ status: 'cancelled' })], null] as Tuple);
    const svc = makeOfferService(pool);
    await expect(svc.createOpenOffer(7, 100)).rejects.toThrow(/Cannot offer an assignment in status/);
  });

  it('refuses a shift that has already passed', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[assignmentRow({ date: '2020-01-01' })], null] as Tuple)
      .mockResolvedValueOnce([[{ today: '2099-06-01' }], null] as Tuple);
    const svc = makeOfferService(pool);
    await expect(svc.createOpenOffer(7, 100)).rejects.toThrow('Cannot offer a shift that has already passed');
  });

  it('refuses a second concurrent open offer on the same assignment', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[assignmentRow()], null] as Tuple)
      .mockResolvedValueOnce([[{ today: '2020-01-01' }], null] as Tuple)
      .mockResolvedValueOnce([[{ id: 5 }], null] as Tuple); // an open offer already exists
    const svc = makeOfferService(pool);
    await expect(svc.createOpenOffer(7, 100)).rejects.toThrow('already posted as an open offer');
  });

  it('creates the offer and audits it', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[assignmentRow()], null] as Tuple)
      .mockResolvedValueOnce([[{ today: '2020-01-01' }], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple) // no existing open offer
      .mockResolvedValueOnce([{ insertId: 9 }, null] as Tuple) // INSERT
      .mockResolvedValueOnce([[offerRow({ id: 9 })], null] as Tuple); // getOpenOfferById
    const svc = makeOfferService(pool);
    const created = await svc.createOpenOffer(7, 100, 'flexible on timing');
    expect(created.id).toBe(9);
    expect(created.status).toBe('open');
  });

  it('throws when getOpenOfferById cannot find the row just inserted', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[assignmentRow()], null] as Tuple)
      .mockResolvedValueOnce([[{ today: '2020-01-01' }], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([{ insertId: 9 }, null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple); // getOpenOfferById -> null
    const svc = makeOfferService(pool);
    await expect(svc.createOpenOffer(7, 100)).rejects.toThrow('Failed to retrieve created open offer');
  });
});

describe('ShiftSwapOfferService.listOpenOffers', () => {
  it('matches no offer when the caller has no visible org units', async () => {
    const { pool, execute } = makePool();
    const svc = makeOfferService(pool);
    expect(await svc.listOpenOffers(7, [])).toEqual([]);
    expect(execute.mock.calls[0][0]).toMatch(/1 = 0/);
  });

  it('scopes the query to the caller org units, and leaves out their own offers and those they cannot take', async () => {
    const { pool, execute } = makePool();
    const offered = (id: number, shift_id: number) => ({
      ...offerRow({ id, user_id: 9, assignment_id: 100 + id }),
      user_name: 'Jane Doe',
      shift_id,
      date: '2099-01-02',
      start_time: '08:00',
      end_time: '16:00',
      department_name: 'ICU',
    });
    execute
      .mockResolvedValueOnce([[offered(2, 55), offered(3, 56)], null] as Tuple)
      .mockResolvedValueOnce([[{ id: 300 }], null] as Tuple); // what the caller could give back
    (findUnplaceable as jest.Mock).mockResolvedValueOnce([{ userId: 7, shiftId: 56, message: 'absent', violations: [] }]);
    const svc = makeOfferService(pool);
    const offers = await svc.listOpenOffers(7, [1, 2]);
    expect(offers.map((offer) => [offer.id, offer.userName])).toEqual([[2, 'Jane Doe']]);
    expect(findUnplaceable).toHaveBeenCalledWith(pool, [{ userId: 7, shiftId: 55 }, { userId: 7, shiftId: 56 }], {
      moving: [102, 103],
      choices: true,
      givesBack: [300],
    });
    const [sql, params] = execute.mock.calls[0];
    expect(sql).toMatch(/o\.user_id != \?/);
    expect(sql).toMatch(/org_unit_id IN \(\?, \?\)/);
    expect(params).toEqual([1, 2, 7]);
  });

  it('restricts to the caller own offers when mine is true', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[offerRow({ id: 2, date: '2099-01-02' })], null] as Tuple);
    const svc = makeOfferService(pool);
    (findUnplaceable as jest.Mock).mockClear();
    expect((await svc.listOpenOffers(7, [], true)).map((offer) => offer.id)).toEqual([2]);
    expect(findUnplaceable).not.toHaveBeenCalled();
    const [sql] = execute.mock.calls[0];
    expect(sql).toMatch(/o\.user_id = \?/);
    expect(sql).not.toMatch(/org_unit_id/);
  });
});

describe('ShiftSwapOfferService.cancelOpenOffer', () => {
  it('cancels successfully', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple)
      .mockResolvedValueOnce([[offerRow({ status: 'cancelled' })], null] as Tuple);
    const svc = makeOfferService(pool);
    const cancelled = await svc.cancelOpenOffer(1, 7);
    expect(cancelled.status).toBe('cancelled');
  });

  it('throws NotFound when the offer does not exist', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);
    const svc = makeOfferService(pool);
    await expect(svc.cancelOpenOffer(1, 7)).rejects.toThrow('Open shift offer not found');
  });

  it('throws Forbidden when the caller does not own the offer', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple)
      .mockResolvedValueOnce([[offerRow({ user_id: 99 })], null] as Tuple);
    const svc = makeOfferService(pool);
    await expect(svc.cancelOpenOffer(1, 7)).rejects.toThrow('Forbidden');
  });

  it('throws Conflict when the offer is not open', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple)
      .mockResolvedValueOnce([[offerRow({ status: 'claimed' })], null] as Tuple);
    const svc = makeOfferService(pool);
    await expect(svc.cancelOpenOffer(1, 7)).rejects.toThrow(/Cannot cancel offer in status/);
  });
});

describe('ShiftSwapOfferService.claimOpenOffer', () => {
  const internalsOf = (service: ShiftSwapOfferService) =>
    service as unknown as {
      workflows: { getWorkflowByChangeType: (t: string) => unknown };
      resolution: {
        resolvePrimaryOrgUnitForUser: (u: number) => unknown;
        canCreatePendingApprovalForStep: (s: unknown, c: unknown) => unknown;
      };
      decisions: {
        createPendingApprovalForStep: (w: number, s: unknown, l: unknown, c: unknown) => unknown;
      };
    };

  const spyWorkflowResolution = (service: ShiftSwapOfferService, canCreate = true) => {
    const internals = internalsOf(service);
    jest.spyOn(internals.workflows, 'getWorkflowByChangeType').mockResolvedValue(workflow as never);
    jest.spyOn(internals.resolution, 'resolvePrimaryOrgUnitForUser').mockResolvedValue(3 as never);
    jest.spyOn(internals.resolution, 'canCreatePendingApprovalForStep').mockResolvedValue(canCreate as never);
    return internals;
  };

  it('throws when the offer does not exist', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = makeOfferService(pool);
    await expect(svc.claimOpenOffer(1, 9, 200, [3])).rejects.toThrow('Open shift offer not found');
  });

  it('throws when the offer is not open', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[offerRow({ status: 'claimed' })], null] as Tuple);
    const svc = makeOfferService(pool);
    await expect(svc.claimOpenOffer(1, 9, 200, [3])).rejects.toThrow(/Cannot claim offer in status/);
  });

  it('refuses a caller claiming their own offer', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[offerRow({ user_id: 9 })], null] as Tuple);
    const svc = makeOfferService(pool);
    await expect(svc.claimOpenOffer(1, 9, 200, [3])).rejects.toThrow('cannot claim your own open offer');
  });

  it('throws when the claimer assignment does not exist', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[offerRow()], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);
    const svc = makeOfferService(pool);
    await expect(svc.claimOpenOffer(1, 9, 200, [3])).rejects.toThrow('Claimer assignment not found');
  });

  it('throws when the claimer does not own the offered assignment', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[offerRow()], null] as Tuple)
      .mockResolvedValueOnce([[{ id: 200, user_id: 999 }], null] as Tuple);
    const svc = makeOfferService(pool);
    await expect(svc.claimOpenOffer(1, 9, 200, [3])).rejects.toThrow('Claimer does not own the offered assignment');
  });

  it('refuses a claim when one of the two cannot take the other shift', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[offerRow()], null] as Tuple)
      .mockResolvedValueOnce([[{ user_id: 9, shift_id: 20, offered_shift_id: 10 }], null] as Tuple)
      .mockResolvedValueOnce([[{ 1: 1 }], null] as Tuple) // the claimer can
      .mockResolvedValueOnce([[], null] as Tuple); // the owner cannot
    await expect(makeOfferService(pool).claimOpenOffer(1, 9, 200, [3])).rejects.toThrow(/cannot take the other shift/);
  });

  it('refuses upfront when no approver can be resolved for the offer owner', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[offerRow()], null] as Tuple)
      .mockResolvedValueOnce([[{ id: 200, user_id: 9 }], null] as Tuple)
      .mockResolvedValue([[{ 1: 1 }], null] as Tuple); // both can take the other shift
    const svc = makeOfferService(pool);
    spyWorkflowResolution(svc, false);
    await expect(svc.claimOpenOffer(1, 9, 200, [3])).rejects.toThrow(/No approver could be resolved/);
  });

  it('diagnoses a concurrent claim on the same offer', async () => {
    const { pool, execute, conn } = makePool();
    execute
      .mockResolvedValueOnce([[offerRow()], null] as Tuple)
      .mockResolvedValueOnce([[{ id: 200, user_id: 9 }], null] as Tuple)
      .mockResolvedValue([[{ 1: 1 }], null] as Tuple); // both can take the other shift
    conn.execute.mockResolvedValueOnce([[{ status: 'claimed' }], null]); // locked re-check
    const svc = makeOfferService(pool);
    spyWorkflowResolution(svc);
    await expect(svc.claimOpenOffer(1, 9, 200, [3])).rejects.toThrow(/Cannot claim offer in status/);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('rolls the claim back when approver resolution changes mid-flight', async () => {
    const { pool, execute, conn } = makePool();
    execute
      .mockResolvedValueOnce([[offerRow()], null] as Tuple) // getOpenOfferById
      .mockResolvedValueOnce([[{ id: 200, user_id: 9 }], null] as Tuple); // claimer assignment
    conn.execute
      .mockResolvedValueOnce([[{ status: 'open' }], null]) // locked re-check
      .mockResolvedValueOnce([{ insertId: 501 }, null]) // INSERT shift_swap_requests
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]); // UPDATE offer -> claimed
    execute.mockResolvedValue([[swapRow()], null] as Tuple); // getById + cleanup UPDATEs fall through
    const svc = makeOfferService(pool);
    const internals = spyWorkflowResolution(svc);
    jest.spyOn(internals.decisions, 'createPendingApprovalForStep').mockResolvedValue(null as never);

    await expect(svc.claimOpenOffer(1, 9, 200, [3])).rejects.toThrow(/approver resolution changed/);

    const revertOffer = execute.mock.calls.find((c) =>
      String(c[0]).includes("UPDATE shift_swap_offers SET status = 'open'")
    );
    expect(revertOffer).toBeDefined();
  });

  it('approves at once a step that belongs to the offer owner', async () => {
    const { pool, execute, conn } = makePool();
    execute
      .mockResolvedValueOnce([[offerRow()], null] as Tuple)
      .mockResolvedValueOnce([[{ id: 200, user_id: 9 }], null] as Tuple);
    conn.execute
      .mockResolvedValueOnce([[{ status: 'open' }], null])
      .mockResolvedValueOnce([{ insertId: 501 }, null])
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    execute.mockResolvedValue([[swapRow()], null] as Tuple);
    const swaps = new ShiftSwapService(pool as never);
    const svc = new ShiftSwapOfferService(pool as never, swaps);
    const internals = spyWorkflowResolution(svc);
    jest.spyOn(internals.decisions, 'createPendingApprovalForStep').mockResolvedValue({ id: 900, autoApprove: true } as never);
    const approve = jest.spyOn(swaps, 'approve').mockResolvedValue({ id: 501, status: 'approved' } as never);

    expect((await svc.claimOpenOffer(1, 9, 200, [3])).status).toBe('approved');
    expect(approve).toHaveBeenCalledWith(501, offerRow().user_id, expect.stringContaining('auto-approved'));
  });

  it('claims the offer end to end', async () => {
    const { pool, execute, conn } = makePool();
    execute
      .mockResolvedValueOnce([[offerRow()], null] as Tuple)
      .mockResolvedValueOnce([[{ id: 200, user_id: 9 }], null] as Tuple);
    conn.execute
      .mockResolvedValueOnce([[{ status: 'open' }], null])
      .mockResolvedValueOnce([{ insertId: 501 }, null])
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    execute.mockResolvedValue([[swapRow()], null] as Tuple);
    const svc = makeOfferService(pool);
    const internals = spyWorkflowResolution(svc);
    jest.spyOn(internals.decisions, 'createPendingApprovalForStep').mockResolvedValue({ id: 900 } as never);

    const created = await svc.claimOpenOffer(1, 9, 200, [3], 'happy to take this one');
    expect(created.id).toBe(501);
    expect(created.status).toBe('pending');
    expect(execute.mock.calls[0][0]).toMatch(/d\.org_unit_id IN \(\?\)/);
    expect(execute.mock.calls[0][1]).toEqual([1, 3]);
    expect(conn.commit).toHaveBeenCalled();
  });
});
