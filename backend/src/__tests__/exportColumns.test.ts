/**
 * The column catalogue — what each export actually publishes.
 *
 * @author Luca Ostinelli
 */

import {
  assignmentColumns,
  employeeColumns,
  shiftColumns,
  timeOffColumns,
} from '../services/exportColumns';
import { toCsv } from '../utils/csv';

export {};

const cell = <T>(columns: readonly { header: string; value: (r: T) => unknown }[], header: string, row: T) =>
  columns.find((c) => c.header === header)!.value(row);

describe('date columns', () => {
  it('writes the calendar day as it is stored', () => {
    expect(cell(shiftColumns, 'Date', { date: '2026-07-30' } as never)).toBe('2026-07-30');
  });

  it('shortens times to HH:MM', () => {
    expect(cell(shiftColumns, 'Start', { startTime: '08:00:00' } as never)).toBe('08:00');
    expect(cell(shiftColumns, 'End', {} as never)).toBe('');
    expect(cell(timeOffColumns, 'Start Time', { startTime: '08:00:00' } as never)).toBe('08:00');
    expect(cell(timeOffColumns, 'End Time', { endTime: null } as never)).toBe('');
  });
});

describe('fallbacks', () => {
  it('falls back to the id when a joined name is absent', () => {
    // A department column reading "undefined" is worse than one reading "12":
    // the id is at least resolvable.
    expect(cell(shiftColumns, 'Department', { departmentId: 12 } as never)).toBe(12);
    expect(cell(shiftColumns, 'Department', { departmentId: 12, departmentName: 'Ward A' } as never)).toBe('Ward A');
    expect(cell(assignmentColumns, 'Employee', { userId: 3 } as never)).toBe(3);
  });

  it('names the person asking for time off', () => {
    expect(cell(timeOffColumns, 'Employee', { userId: 3, userName: 'Anna Rossi' } as never)).toBe('Anna Rossi');
  });

  it('writes yes/no where the value is a flag a person reads', () => {
    expect(cell(employeeColumns, 'Active', { isActive: false } as never)).toBe('no');
    expect(cell(timeOffColumns, 'Recorded As Unavailable', { unavailabilityId: 5 } as never)).toBe('yes');
    expect(cell(timeOffColumns, 'Recorded As Unavailable', { unavailabilityId: null } as never)).toBe('no');
  });
});

describe('what is NOT published', () => {
  it('omits every employee field that is not a declared column', () => {
    // The point of declaring columns: a field added to the entity — an internal
    // note, a rate, a hash — is not exported until someone chooses to export it.
    const csv = toCsv(
      [
        {
          id: 1,
          firstName: 'Anna',
          lastName: 'Rossi',
          email: 'a@x.y',
          isActive: true,
          hourlyRate: 42,
          passwordHash: 'secret-digest',
        },
      ] as never,
      employeeColumns
    );
    expect(csv).not.toContain('secret-digest');
    expect(csv).not.toContain('42');
  });
});
