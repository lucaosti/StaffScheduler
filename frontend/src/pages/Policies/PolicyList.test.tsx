/**
 * Tests for PolicyList component.
 *
 * @author Luca Ostinelli
 */

import { render, screen, fireEvent } from '@testing-library/react';
import PolicyList from './PolicyList';
import type { Policy } from '../../services/policyService';

const makePolicy = (overrides: Partial<Policy> = {}): Policy => ({
  id: 1,
  scopeType: 'global',
  scopeId: null,
  scopeName: null,
  policyKey: 'min_rest_hours',
  policyValue: { hours: 11 },
  skillNames: null,
  description: 'Minimum rest hours',
  imposedByUserId: 1,
  imposedByName: 'Ada Admin',
  isActive: true,
  createdAt: '2025-01-01',
  updatedAt: '2025-01-01',
  ...overrides,
});

const defaultProps = {
  policies: [],
  busy: false,
  canManage: true,
  currentUserId: 1,
  isAdmin: true,
  onCreatePolicy: jest.fn(),
  onToggleActive: jest.fn(),
  onDeletePolicy: jest.fn(),
};

describe('<PolicyList />', () => {
  afterEach(() => jest.clearAllMocks());

  it('renders the empty state when no policies exist', () => {
    render(<PolicyList {...defaultProps} />);
    expect(screen.getAllByText(/no policies/i).length).toBeGreaterThan(0);
  });

  it('shows the create form when canManage is true', () => {
    render(<PolicyList {...defaultProps} />);
    expect(screen.getByRole('button', { name: /^add$/i })).toBeInTheDocument();
  });

  it('hides the create form when canManage is false', () => {
    render(<PolicyList {...defaultProps} canManage={false} />);
    expect(screen.queryByRole('button', { name: /^add$/i })).not.toBeInTheDocument();
  });

  it('renders a row for each policy', () => {
    const policies = [
      makePolicy({ id: 1, policyKey: 'min_rest_hours' }),
      makePolicy({ id: 2, policyKey: 'skill_required', policyValue: { skillIds: [3] }, skillNames: 'First aid' }),
      makePolicy({ id: 3, policyKey: 'max_average_hours_week', policyValue: { hours: 48, weeks: 17 } }),
    ];
    render(<PolicyList {...defaultProps} policies={policies} />);
    expect(screen.getByRole('cell', { name: 'Minimum rest between shifts' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'Required skills' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: '11 hours' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'First aid' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: '48 hours, 17 weeks' })).toBeInTheDocument();
    expect(screen.getAllByRole('cell', { name: 'Ada Admin' })).toHaveLength(3);
  });

  it('shows active badge for active policies', () => {
    render(<PolicyList {...defaultProps} policies={[makePolicy({ isActive: true })]} />);
    expect(screen.getByText('active')).toBeInTheDocument();
  });

  it('shows inactive badge for inactive policies', () => {
    render(<PolicyList {...defaultProps} policies={[makePolicy({ isActive: false })]} />);
    expect(screen.getByText('inactive')).toBeInTheDocument();
  });

  it('calls onToggleActive when Deactivate is clicked', () => {
    const policy = makePolicy({ isActive: true });
    render(<PolicyList {...defaultProps} policies={[policy]} />);
    fireEvent.click(screen.getByRole('button', { name: /deactivate/i }));
    expect(defaultProps.onToggleActive).toHaveBeenCalledWith(policy);
  });

  it('calls onToggleActive with Activate for inactive policies', () => {
    const policy = makePolicy({ isActive: false });
    render(<PolicyList {...defaultProps} policies={[policy]} />);
    fireEvent.click(screen.getByRole('button', { name: /activate/i }));
    expect(defaultProps.onToggleActive).toHaveBeenCalledWith(policy);
  });

  it('calls onDeletePolicy when Delete is clicked', () => {
    const policy = makePolicy({ id: 42 });
    render(<PolicyList {...defaultProps} policies={[policy]} />);
    fireEvent.click(screen.getByRole('button', { name: /delete/i }));
    expect(defaultProps.onDeletePolicy).toHaveBeenCalledWith(42);
  });

  it('hides action buttons when neither owner nor admin', () => {
    const policy = makePolicy({ id: 1, imposedByUserId: 99 });
    render(
      <PolicyList
        {...defaultProps}
        policies={[policy]}
        currentUserId={1}
        isAdmin={false}
      />
    );
    expect(screen.queryByRole('button', { name: /deactivate/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /delete/i })).not.toBeInTheDocument();
  });

  it('hides action buttons from the owner who may no longer manage policies', () => {
    const policy = makePolicy({ id: 1, imposedByUserId: 1 });
    render(<PolicyList {...defaultProps} policies={[policy]} canManage={false} />);
    expect(screen.queryByRole('button', { name: /delete/i })).not.toBeInTheDocument();
  });

  it('shows action buttons when user is the policy owner', () => {
    const policy = makePolicy({ id: 1, imposedByUserId: 5 });
    render(
      <PolicyList
        {...defaultProps}
        policies={[policy]}
        currentUserId={5}
        isAdmin={false}
      />
    );
    expect(screen.getByRole('button', { name: /deactivate/i })).toBeInTheDocument();
  });

  it.each([
    ['Ward A', 'Org unit: Ward A'],
    [null, 'Org unit: 3'],
  ])('names the scope (%s)', (scopeName, text) => {
    const policy = makePolicy({ scopeType: 'org_unit', scopeId: 3, scopeName });
    render(<PolicyList {...defaultProps} policies={[policy]} />);
    expect(screen.getByRole('cell', { name: text })).toBeInTheDocument();
  });

  it('shows an unusable value as it was saved, and none for a policy that takes none', () => {
    const policies = [
      makePolicy({ id: 1, policyValue: { hours: '11' } }),
      makePolicy({ id: 2, policyKey: 'manual_assignment_locked', policyValue: {} }),
    ];
    render(<PolicyList {...defaultProps} policies={policies} />);
    expect(screen.getByRole('cell', { name: '{"hours":"11"}' })).toBeInTheDocument();
    expect(screen.queryByRole('cell', { name: '{}' })).not.toBeInTheDocument();
  });
});
