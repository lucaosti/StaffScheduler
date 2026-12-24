/**
 * The re-plan review (#1025): who the pending plan adds, removes and keeps,
 * compared with the live assignments, and the decision on it.
 *
 * @author Luca Ostinelli
 */

import { fireEvent, render, screen, within } from '../../test-utils/renderWithClient';
import ReplanReviewModal from './ReplanReviewModal';
import type { Employee, ReplanProposal } from '../../types';

const mockGetReplanProposals = jest.fn();
const mockGetShifts = jest.fn();
const mockGetAssignments = jest.fn();

jest.mock('../../services/scheduleService', () => ({
  getReplanProposals: (...args: unknown[]) => mockGetReplanProposals(...args),
}));
jest.mock('../../services/shiftService', () => ({ getShifts: (...args: unknown[]) => mockGetShifts(...args) }));
jest.mock('../../services/assignmentService', () => ({
  getAssignments: (...args: unknown[]) => mockGetAssignments(...args),
}));

const ok = <T,>(data: T) => ({ success: true as const, data });

const proposal = (overrides: Partial<ReplanProposal> = {}): ReplanProposal => ({
  id: 8,
  scheduleId: 5,
  proposedBy: 1,
  status: 'pending',
  engine: 'or-tools',
  payload: {
    assignments: [
      { shiftId: 101, userId: 1 },
      { shiftId: 100, userId: 1 },
      { shiftId: 100, userId: 2 },
    ],
    brokenCommitments: [],
    keptCommitments: 1,
    totalShifts: 2,
  },
  decidedBy: null,
  decisionReason: null,
  createdAt: '2026-03-01T00:00:00Z',
  ...overrides,
});

const employees = [
  { id: 1, firstName: 'Ada', lastName: 'Lovelace' },
  { id: 2, firstName: 'Grace', lastName: 'Hopper' },
] as Employee[];

const onDecide = jest.fn();
const renderModal = (decideError: string | null = null) =>
  render(
    <ReplanReviewModal
      scheduleId={5}
      employees={employees}
      isDeciding={false}
      decideError={decideError}
      onDecide={onDecide}
      onClose={jest.fn()}
    />
  );

/** The people listed under a section, in order. */
const listed = async (title: string) => {
  const section = (await screen.findByText(title)).closest('details')!;
  return within(section).queryAllByRole('listitem', { hidden: true }).map((li) => li.textContent);
};

beforeEach(() => {
  jest.clearAllMocks();
  mockGetReplanProposals.mockResolvedValue(ok([proposal()]));
  mockGetShifts.mockResolvedValue(
    ok([
      { id: 100, date: '2026-03-16', startTime: '08:00:00', endTime: '16:00:00' },
      { id: 101, date: '2026-03-17', startTime: '08:00:00', endTime: '16:00:00' },
    ])
  );
  mockGetAssignments.mockResolvedValue(
    ok([
      { id: 1, shiftId: 100, userId: 2, userName: 'Grace Hopper', status: 'confirmed' },
      // Nobody in the employee list: the name comes from the assignment.
      { id: 2, shiftId: 101, userId: 3, userName: 'Alan Turing', status: 'pending' },
      { id: 3, shiftId: 101, userId: 1, userName: 'Ada Lovelace', status: 'cancelled' },
      { id: 4, shiftId: 101, userId: 4, userName: 'Mary Shelley', status: 'completed' },
    ])
  );
});

it('names who the plan adds, removes and keeps, in shift order', async () => {
  renderModal();

  const added = await listed('Added (2)');
  expect(added[0]).toMatch(/^Ada Lovelace, .*16.* 08:00 to 16:00$/);
  expect(added[1]).toMatch(/^Ada Lovelace, .*17.* 08:00 to 16:00$/);
  expect(await listed('Removed (1)')).toEqual([expect.stringMatching(/^Alan Turing, .*17/)]);
  expect(await listed('Kept (1)')).toEqual([expect.stringMatching(/^Grace Hopper, .*16/)]);
  expect(mockGetAssignments).toHaveBeenCalledWith({ scheduleId: 5 });
});

it.each([
  ['Apply plan', 'apply', '', undefined],
  ['Reject plan', 'reject', ' Too disruptive ', 'Too disruptive'],
])('%s decides the pending proposal', async (button, decision, typed, reason) => {
  renderModal();
  fireEvent.change(await screen.findByLabelText(/^Reason/), { target: { value: typed } });

  fireEvent.click(await screen.findByRole('button', { name: button }));

  expect(onDecide).toHaveBeenCalledWith({ scheduleId: 5, proposalId: 8, decision, reason });
});

it('offers no decision when every proposal is already decided', async () => {
  mockGetReplanProposals.mockResolvedValue(ok([proposal({ status: 'applied' }), proposal({ status: 'superseded' })]));
  renderModal();

  expect(await screen.findByText(/no re-plan is waiting for a decision/i)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Apply plan' })).not.toBeInTheDocument();
});

it('says when the plan is not the optimal one', async () => {
  mockGetReplanProposals.mockResolvedValue(ok([proposal({ engine: 'greedy' })]));
  renderModal();
  expect(await screen.findByText(/greedy draft engine/i)).toBeInTheDocument();
});

it('shows why a decision was refused', async () => {
  renderModal('Shift 3 has changed');
  expect(screen.getByText('Shift 3 has changed')).toBeInTheDocument();
  expect(await screen.findByRole('button', { name: 'Apply plan' })).toBeInTheDocument();
});
