/**
 * What a request is called in the inbox and in the notices, for each kind.
 *
 * @author Luca Ostinelli
 */

import type { Pool } from 'mysql2/promise';
import { describeRequest, describeRequests, withNote } from '../services/requestDescriptions';

const period = { start_date: '2033-04-01', end_date: '2033-04-03' };

/** A pool that answers one query per kind of request, in the order they are read. */
const poolWith = (...rows: Array<Record<string, unknown>>) =>
  rows.reduce<jest.Mock>((execute, row) => execute.mockResolvedValueOnce([[row], []]), jest.fn());
const describeWith = (execute: jest.Mock, refs: Parameters<typeof describeRequests>[1]) =>
  describeRequests({ execute } as unknown as Pool, refs);

describe('describeRequests', () => {
  it('says who asks for what and when, in the order of the requests', async () => {
    const execute = poolWith(
      {
        id: 1,
        requester_name: 'Ada Lovelace',
        requester_date: '2033-04-01',
        requester_start: '09:00:00',
        requester_end: '17:00:00',
        requester_department: 'Ward A',
        target_name: 'Grace Hopper',
        target_date: '2033-04-02',
        target_start: '13:00:00',
        target_end: '21:00:00',
        target_department: 'Ward B',
      },
      { id: 2, name: 'Ada Lovelace', type: 'vacation', ...period },
      { id: 3, name: 'Ada Lovelace', from_unit: 'North', to_unit: 'South', ...period }
    );

    const [loan, timeOff, swap] = await describeWith(execute, [
      { employeeLoanId: 3 },
      { timeOffRequestId: 2 },
      { shiftSwapRequestId: 1 },
    ]);

    expect(loan).toBe('North lends Ada Lovelace to South from 2033-04-01 to 2033-04-03');
    expect(timeOff).toBe('Ada Lovelace asks for time off (vacation) from 2033-04-01 to 2033-04-03');
    expect(swap).toBe(
      'Ada Lovelace gives 2033-04-01 09:00-17:00 Ward A to Grace Hopper and takes 2033-04-02 13:00-21:00 Ward B'
    );
  });

  it('gives the hours of an absence of part of a day', async () => {
    const row = { id: 2, name: 'Ada Lovelace', type: 'vacation', start_date: '2033-04-01', end_date: '2033-04-01' };
    const execute = poolWith({ ...row, start_time: '08:00:00', end_time: '12:00:00' });
    expect(await describeRequest({ execute } as unknown as Pool, { timeOffRequestId: 2 })).toBe(
      'Ada Lovelace asks for time off (vacation) from 2033-04-01 08:00 to 2033-04-01 12:00'
    );
  });

  it('names the person and the shift of an exception only when the row has them', async () => {
    const row = { id: 4, requester: 'Ada Lovelace', policy: 'max weekly hours', person: null, shift_date: null };
    const shift = {
      person: 'Grace Hopper',
      shift_date: '2033-04-02',
      shift_start: '09:00:00',
      shift_end: '17:00:00',
      shift_department: 'Ward A',
    };
    const said = (over: object) =>
      describeRequest({ execute: poolWith({ ...row, ...over }) } as unknown as Pool, { policyExceptionId: 4 });

    const plain = 'Ada Lovelace asks for an exception to the policy "max weekly hours"';
    expect(await said({})).toBe(plain);
    expect(await said(shift)).toBe(`${plain} for Grace Hopper on 2033-04-02 09:00-17:00 Ward A`);
  });
});

it('adds the note of a decision when there is one', () => {
  expect(withNote('Approved.', 'Enjoy')).toBe('Approved. Note: Enjoy');
  expect(withNote('Approved.', null)).toBe('Approved.');
});
