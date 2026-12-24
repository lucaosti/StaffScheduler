/** The declarative table of legal assignment status changes (#986). */

import { nextState, type AssignmentAction } from '../services/AssignmentStateMachine';
import { ConflictError } from '../errors';

const LEGAL = {
  pending: { confirm: 'confirmed', decline: 'cancelled', cancel: 'cancelled' },
  confirmed: { complete: 'completed', cancel: 'cancelled' },
  completed: {},
  cancelled: {},
} as const;

const cases = (Object.keys(LEGAL) as Array<keyof typeof LEGAL>).flatMap((from) =>
  (['confirm', 'decline', 'cancel', 'complete'] as AssignmentAction[]).map((action) => ({
    from,
    action,
    to: (LEGAL[from] as Partial<Record<AssignmentAction, string>>)[action],
  }))
);

it.each(cases)('$from --$action--> $to', ({ from, action, to }) => {
  if (to) {
    expect(nextState(from, action)).toBe(to);
  } else {
    expect(() => nextState(from, action)).toThrow(new ConflictError(`Cannot ${action} an assignment that is ${from}`));
  }
});
