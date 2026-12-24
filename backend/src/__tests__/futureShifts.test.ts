/**
 * futureShifts: which assignments are cancelled and in what order the rows are
 * locked. The rule about dates runs on MySQL in integration/api.integration.test.ts.
 *
 * @author Luca Ostinelli
 */

import { ConflictError } from '../errors';
import { cancelFutureAssignments, countFutureShifts } from '../services/futureShifts';

const setup = ({ shifts = [] as object[], assignments = [] as object[], schedule = 'published' } = {}) => {
  const statements: Array<[string, unknown[] | undefined]> = [];
  const execute = jest.fn(async (sql: string, params?: unknown[]) => {
    statements.push([sql.replace(/\s+/g, ' ').trim(), params]);
    if (sql.includes('COUNT(*)')) return [[{ total: '3' }], null];
    if (sql.includes('STRAIGHT_JOIN')) return [[{ status: schedule }], null];
    if (sql.startsWith('SELECT s.id')) return [shifts, null];
    if (sql.includes('FROM shift_assignments')) return [assignments, null];
    return [{ affectedRows: 1 }, null];
  });
  return { db: { execute } as never, statements };
};
const updates = (statements: Array<[string, unknown[] | undefined]>) =>
  statements.filter(([sql]) => sql.startsWith('UPDATE')).map(([, params]) => params);

it('counts the shifts that would be freed', async () => {
  expect(await countFutureShifts(setup().db, 7)).toBe(3);
});

it('cancels the open assignments, read again once their shifts are locked', async () => {
  const { db, statements } = setup({
    shifts: [{ id: 4 }, { id: 5 }],
    assignments: [{ id: 40, status: 'pending' }, { id: 50, status: 'confirmed' }],
  });
  expect(await cancelFutureAssignments(db, 7)).toEqual([40, 50]);
  expect(statements[1][0]).toMatch(/WHERE s.id IN \(4,5\).* FOR UPDATE OF s/);
  expect(statements[2][0]).toMatch(/shift_id IN \(4,5\).* FOR UPDATE$/);
  expect(updates(statements)).toEqual([['cancelled', 40, 'pending'], ['cancelled', 50, 'confirmed']]);
});

it('locks and changes nothing for a person without future shifts', async () => {
  const { db, statements } = setup();
  expect(await cancelFutureAssignments(db, 7)).toEqual([]);
  expect(statements).toHaveLength(1);
});

it('refuses when a schedule was archived meanwhile', async () => {
  const { db, statements } = setup({ shifts: [{ id: 4 }], schedule: 'archived' });
  await expect(cancelFutureAssignments(db, 7)).rejects.toBeInstanceOf(ConflictError);
  expect(updates(statements)).toEqual([]);
});
