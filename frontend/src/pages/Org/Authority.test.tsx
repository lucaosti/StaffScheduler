/**
 * The Authority page.
 *
 * The case carrying the most weight is the unresolved step. A workflow step
 * whose approver resolves to nobody means requests of that kind cannot be
 * decided at all, it is silent everywhere else in the product, and this is the
 * only screen that can show it — so rendering it as an ordinary empty cell would
 * be the failure this page exists to prevent.
 *
 * The rest is about not lying: the lookup field appears only for someone the
 * server would actually answer, and the "because" column names the scope, since
 * "Anna decides this" invites the question that "because she manages your unit"
 * answers.
 *
 * @author Luca Ostinelli
 */

import { render, screen, within } from '../../test-utils/renderWithClient';
import userEvent from '@testing-library/user-event';
import Authority from './Authority';

const mockUseAuth = jest.fn();
jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => mockUseAuth(),
}));

const mockQuery = jest.fn();
jest.mock('../../hooks/useOrg', () => ({
  useAuthorityQuery: (...args: unknown[]) => mockQuery(...args),
}));

const mockPeople = jest.fn();
jest.mock('../../hooks/useEmployees', () => ({
  useEmployeesPage: (...args: unknown[]) => mockPeople(...args),
}));

const person = (id: number, first = 'Anna', last = 'Rossi') => ({
  id,
  firstName: first,
  lastName: last,
  email: `u${id}@x.y`,
});

const profile = (over: Record<string, unknown> = {}) => ({
  subject: person(9, 'Mario', 'Bianchi'),
  managerChain: [{ unitId: 10, unitName: 'Ward A', manager: person(2) }],
  roleAdministrators: [person(3, 'Carla', 'Neri')],
  approvals: [
    {
      changeType: 'TimeOff.Request',
      description: null,
      steps: [
        {
          stepOrder: 1,
          approverScope: 'unit_manager',
          permissionCode: null,
          approver: person(2),
          dependsOnRequest: false,
        },
      ],
    },
  ],
  ...over,
});

const result = (data: unknown) => ({
  data,
  isLoading: false,
  isError: false,
  error: null,
  refetch: jest.fn(),
});

beforeEach(() => {
  jest.clearAllMocks();
  mockUseAuth.mockReturnValue({ user: { id: 9, permissions: [] } });
  mockPeople.mockReturnValue(result({
    employees: [
      { id: 9, firstName: 'Mario', lastName: 'Bianchi' },
      { id: 4, firstName: 'Elena', lastName: 'Costa' },
    ],
    total: 2,
  }));
  mockQuery.mockReturnValue(result(profile()));
});

describe('<Authority />', () => {
  it('opens on the caller, asking for no particular user', () => {
    render(<Authority />);
    // null is "mine", which is why the hook is not gated on a selection.
    expect(mockQuery).toHaveBeenCalledWith(null);
  });

  it('shows the manager chain in order, nearest first', () => {
    mockQuery.mockReturnValue(
      result(
        profile({
          // Names distinct from the default approver, so a match here can only
          // have come from the chain.
          managerChain: [
            { unitId: 10, unitName: 'Ward A', manager: person(6, 'Sofia', 'Marino') },
            { unitId: 1, unitName: 'Hospital', manager: person(4, 'Luca', 'Verdi') },
          ],
        })
      )
    );
    render(<Authority />);

    expect(screen.getByText('Sofia Marino')).toBeInTheDocument();
    expect(screen.getByText('Luca Verdi')).toBeInTheDocument();
    expect(screen.getByText('Ward A')).toBeInTheDocument();
  });

  it('flags a unit whose manager is not set', () => {
    mockQuery.mockReturnValue(
      result(profile({ managerChain: [{ unitId: 10, unitName: 'Ward A', manager: null }] }))
    );
    render(<Authority />);
    expect(screen.getByText('No manager set')).toBeInTheDocument();
  });

  it('says plainly when there is no org-unit membership at all', () => {
    mockQuery.mockReturnValue(result(profile({ managerChain: [] })));
    render(<Authority />);
    expect(screen.getByText(/no org-unit membership/i)).toBeInTheDocument();
  });

  it('names who can change the role, and why', () => {
    render(<Authority />);
    expect(screen.getByText('Carla Neri')).toBeInTheDocument();
    expect(screen.getByText(/manages roles across the organization/i)).toBeInTheDocument();
  });

  it('says when nobody can change the role', () => {
    mockQuery.mockReturnValue(result(profile({ roleAdministrators: [] })));
    render(<Authority />);
    expect(screen.getByText('Nobody holds the permission to manage roles.')).toBeInTheDocument();
  });

  it.each([
    ['Loan.Request', 'unit_manager', 'manages the unit that receives the person'],
    ['Policy.Exception', 'policy_owner', 'owns the policy in question'],
  ])('does not call a %s step undecidable when the request says who decides', (changeType, approverScope, because) => {
    const step = { stepOrder: 1, approverScope, permissionCode: null, approver: null, dependsOnRequest: true };
    mockQuery.mockReturnValue(result(profile({ approvals: [{ changeType, description: null, steps: [step] }] })));
    render(<Authority />);

    expect(screen.getByRole('cell', { name: 'Depends on the request' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: because })).toBeInTheDocument();
    expect(screen.queryByText('Nobody')).not.toBeInTheDocument();
    expect(screen.queryByText(/cannot be decided at all/i)).not.toBeInTheDocument();
  });

  it('names the approver and why they are the approver', () => {
    render(<Authority />);
    expect(screen.getByRole('cell', { name: 'Anna Rossi' })).toBeInTheDocument();
    // The scope is what tells you which rule to fix when the answer is wrong.
    expect(screen.getByRole('cell', { name: 'manages your unit' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'Time off' })).toBeInTheDocument();
  });

  it('names the permission behind a responsibility-rule step', () => {
    mockQuery.mockReturnValue(
      result(
        profile({
          approvals: [
            {
              changeType: 'TimeOff.Request',
              description: null,
              steps: [
                {
                  stepOrder: 1,
                  approverScope: 'responsibility_rule',
                  permissionCode: 'timeoff.approve',
                  approver: person(2),
                  dependsOnRequest: false,
                },
              ],
            },
          ],
        })
      )
    );
    render(<Authority />);
    expect(screen.getByRole('cell', { name: /Decide time off/ })).toBeInTheDocument();
  });

  it('makes a step nobody can decide impossible to miss', () => {
    mockQuery.mockReturnValue(
      result(
        profile({
          approvals: [
            {
              changeType: 'TimeOff.Request',
              description: null,
              steps: [
                {
                  stepOrder: 1,
                  approverScope: 'unit_manager',
                  permissionCode: null,
                  approver: null,
                  dependsOnRequest: false,
                },
              ],
            },
          ],
        })
      )
    );
    render(<Authority />);

    expect(screen.getByText('Nobody')).toBeInTheDocument();
    // And an explanation, because "nobody" without a cause is alarming rather
    // than actionable.
    expect(screen.getByText(/cannot be decided at all/i)).toBeInTheDocument();
  });

  it('omits that explanation when every step resolves', () => {
    render(<Authority />);
    expect(screen.queryByText(/cannot be decided at all/i)).not.toBeInTheDocument();
  });

  it('says so when no workflows are configured', () => {
    mockQuery.mockReturnValue(result(profile({ approvals: [] })));
    render(<Authority />);
    expect(screen.getByText(/no approval workflows are configured/i)).toBeInTheDocument();
  });

  describe('looking someone else up', () => {
    it.each([[[]], [['org_unit.read']]])('is not offered to a caller holding %j', (permissions) => {
      mockUseAuth.mockReturnValue({ user: { id: 9, permissions } });
      render(<Authority />);
      // Offering a field whose answer the server refuses is worse than not
      // offering it.
      expect(screen.queryByLabelText('Person')).not.toBeInTheDocument();
    });

    it('asks for the person chosen by name, and for the caller again', async () => {
      mockUseAuth.mockReturnValue({ user: { id: 9, permissions: ['org_unit.read', 'employee.read'] } });
      render(<Authority />);
      const select = screen.getByLabelText('Person');
      expect(within(select).getAllByRole('option').map((option) => option.textContent)).toEqual(['Me', 'Elena Costa']);

      await userEvent.selectOptions(select, 'Elena Costa');
      expect(mockQuery).toHaveBeenLastCalledWith(4);

      await userEvent.selectOptions(select, 'Me');
      expect(mockQuery).toHaveBeenLastCalledWith(null);
    });

    it('names whose profile is on screen when it is not your own', async () => {
      mockUseAuth.mockReturnValue({ user: { id: 9, permissions: ['org_unit.read', 'employee.read'] } });
      mockQuery.mockReturnValue(result(profile({ subject: person(4, 'Elena', 'Costa') })));
      render(<Authority />);

      await userEvent.selectOptions(screen.getByLabelText('Person'), 'Elena Costa');

      expect(screen.getByRole('note')).toHaveTextContent('Elena Costa');
    });
  });

  it('surfaces a load failure rather than an empty page', () => {
    mockQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      error: new Error('boom'),
      refetch: jest.fn(),
    });
    render(<Authority />);
    expect(screen.getByRole('alert')).toHaveTextContent('boom');
  });
});
