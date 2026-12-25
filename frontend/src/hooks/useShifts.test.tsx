import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useShiftsInRange, useDeleteShift, useSaveShift } from './useShifts';
import * as shiftService from '../services/shiftService';

jest.mock('../services/shiftService', () => ({
  __esModule: true,
  getShifts: jest.fn(),
  deleteShift: jest.fn(),
  updateShift: jest.fn(),
  createShift: jest.fn(),
}));

const makeClient = () => new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
const makeWrapper = (client: QueryClient) => {
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return Wrapper;
};

beforeEach(() => jest.clearAllMocks());

describe('useShiftsInRange', () => {
  it('does not fetch when disabled (e.g. the month view is not shown)', () => {
    renderHook(() => useShiftsInRange({ startDate: '2026-01-01', endDate: '2026-01-31' }, false), {
      wrapper: makeWrapper(makeClient()),
    });
    expect(shiftService.getShifts).not.toHaveBeenCalled();
  });

  it('fetches with the range (and department, when given) by default', async () => {
    (shiftService.getShifts as jest.Mock).mockResolvedValue({ success: true, data: [{ id: 1 }] });
    const { result } = renderHook(
      () => useShiftsInRange({ startDate: '2026-01-01', endDate: '2026-01-31', departmentId: 3 }),
      { wrapper: makeWrapper(makeClient()) }
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(shiftService.getShifts).toHaveBeenCalledWith({
      startDate: '2026-01-01',
      endDate: '2026-01-31',
      departmentId: 3,
    });
  });

  it('throws on an unsuccessful response', async () => {
    (shiftService.getShifts as jest.Mock).mockResolvedValue({ success: false, error: { message: 'boom' } });
    const { result } = renderHook(() => useShiftsInRange({ startDate: '2026-01-01', endDate: '2026-01-31' }), {
      wrapper: makeWrapper(makeClient()),
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect((result.current.error as Error).message).toBe('boom');
  });
});

describe('useSaveShift', () => {
  it('creates when no id is given', async () => {
    (shiftService.createShift as jest.Mock).mockResolvedValue({ success: true, data: { id: 1 } });
    const { result } = renderHook(() => useSaveShift(), { wrapper: makeWrapper(makeClient()) });

    result.current.mutate({ data: { departmentId: 1 } as never });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(shiftService.createShift).toHaveBeenCalled();
    expect(shiftService.updateShift).not.toHaveBeenCalled();
  });

  it('updates when an id is given', async () => {
    (shiftService.updateShift as jest.Mock).mockResolvedValue({ success: true, data: { id: 1 } });
    const { result } = renderHook(() => useSaveShift(), { wrapper: makeWrapper(makeClient()) });

    result.current.mutate({ id: 1, data: { departmentId: 1 } as never });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(shiftService.updateShift).toHaveBeenCalledWith(1, { departmentId: 1 });
  });
});

describe('saving or deleting a shift', () => {
  it.each([
    ['remove', 1],
    ['save', { id: 1, data: { minStaff: 2 } }],
  ] as const)('%s refreshes the Shifts page and the week and month of the Schedule page', async (action, input) => {
    (shiftService.deleteShift as jest.Mock).mockResolvedValue({ success: true, data: undefined });
    (shiftService.updateShift as jest.Mock).mockResolvedValue({ success: true, data: { id: 1 } });
    const client = makeClient();
    const views = [['shifts-page'], ['schedule-page', 'shifts', 1], ['shifts-range', '2026-01-01']];
    views.forEach((key) => client.setQueryData(key, []));
    const { result } = renderHook(() => ({ remove: useDeleteShift(), save: useSaveShift() }), {
      wrapper: makeWrapper(client),
    });

    await act(async () => {
      await result.current[action].mutateAsync(input as never);
    });

    expect(views.map((key) => client.getQueryState(key)?.isInvalidated)).toEqual([true, true, true]);
  });
});
