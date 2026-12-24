/**
 * Open shifts: what is offered to a person, and what taking one does. The rules
 * of an assignment itself are those of AssignmentService, tested there.
 *
 * @author Luca Ostinelli
 */

import { AssignmentService } from '../services/AssignmentService';
import { OpenShiftService } from '../services/OpenShiftService';
import * as placement from '../services/placement';
import { driverDate } from './helpers/driverDate';

const shiftRow = (id: number) => ({
  id,
  date: driverDate('2033-04-01'),
  start_time: '09:00:00',
  end_time: '17:00:00',
  department_name: 'Ward A',
});

const execute = jest.fn();
const service = new OpenShiftService({ execute } as never);

afterEach(() => jest.restoreAllMocks());

describe('OpenShiftService.listFor', () => {
  it('leaves out the shifts the person cannot be placed on', async () => {
    execute.mockResolvedValueOnce([[shiftRow(1), shiftRow(3)], null]);
    const check = jest.spyOn(placement, 'findUnplaceable').mockResolvedValue([{ userId: 7, shiftId: 1, message: '', violations: [] }]);
    expect(await service.listFor(7)).toEqual({
      shifts: [{ id: 3, date: '2033-04-01', startTime: '09:00:00', endTime: '17:00:00', departmentName: 'Ward A' }],
      truncated: false,
    });
    // As choices: one that fits does not keep the next from fitting.
    const both = [{ userId: 7, shiftId: 1 }, { userId: 7, shiftId: 3 }];
    expect(check).toHaveBeenCalledWith({ execute }, both, { choices: true });
  });

  it('checks the first 50 and says that there are more', async () => {
    execute.mockResolvedValueOnce([Array.from({ length: 51 }, (_, i) => shiftRow(i + 1)), null]);
    jest.spyOn(placement, 'findUnplaceable').mockResolvedValue([]);
    const { shifts, truncated } = await service.listFor(7);
    expect(shifts).toHaveLength(50);
    expect(truncated).toBe(true);
  });
});

describe('OpenShiftService.take', () => {
  it('refuses a shift that is not one of theirs to take', async () => {
    const create = jest.spyOn(AssignmentService.prototype, 'createAssignment');
    execute.mockResolvedValueOnce([[], null]);
    await expect(service.take(1, 7)).rejects.toThrow('Open shift not found');
    expect(create).not.toHaveBeenCalled();
  });

  it('books the person as someone taking it', async () => {
    const taken = { id: 5, status: 'confirmed' };
    execute.mockResolvedValueOnce([[{ 1: 1 }], null]);
    const create = jest.spyOn(AssignmentService.prototype, 'createAssignment').mockResolvedValue(taken as never);
    expect(await service.take(1, 7)).toBe(taken);
    expect(create).toHaveBeenCalledWith({ shiftId: 1, userId: 7, actorId: 7 }, true);
  });
});
