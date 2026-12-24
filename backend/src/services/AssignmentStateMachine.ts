/**
 * The only legal status changes of a shift assignment. Like
 * `ApprovalStateMachine`, every writer derives the new status from here, and the
 * `WHERE status = <from>` of its UPDATE is the concurrency backstop.
 *
 * @author Luca Ostinelli
 */

import { ConflictError } from '../errors';
import type { ShiftAssignment } from '../types';

type AssignmentState = ShiftAssignment['status'];
export type AssignmentAction = 'confirm' | 'decline' | 'cancel' | 'complete';

const TRANSITIONS: Record<AssignmentState, Partial<Record<AssignmentAction, AssignmentState>>> = {
  // Only an unanswered shift can be declined: a confirmed one is given up through a swap or time off.
  pending: { confirm: 'confirmed', decline: 'cancelled', cancel: 'cancelled' },
  confirmed: { complete: 'completed', cancel: 'cancelled' },
  completed: {},
  cancelled: {},
};

/** The status `action` leads to; throws ConflictError (409) when it is illegal. */
export const nextState = (from: AssignmentState, action: AssignmentAction): AssignmentState => {
  const to = TRANSITIONS[from][action];
  if (to === undefined) throw new ConflictError(`Cannot ${action} an assignment that is ${from}`);
  return to;
};
