import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useTimeOffQuery, useTimeOffMutations } from './useTimeOff';
import {
  cancelTimeOff,
  createTimeOffRequest,
  getTimeOffRequests,
} from '../services/timeOffService';

jest.mock('../services/timeOffService', () => ({
  __esModule: true,
  cancelTimeOff: jest.fn(),
  createTimeOffRequest: jest.fn(),
  getTimeOffRequests: jest.fn(),
}));

const makeClient = () => new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
const makeWrapper = (client: QueryClient) => {
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return Wrapper;
};

beforeEach(() => jest.clearAllMocks());

describe('useTimeOffQuery', () => {
  it('fetches with the given filters by default (enabled)', async () => {
    (getTimeOffRequests as jest.Mock).mockResolvedValue({ data: [{ id: 1 }] });
    const { result } = renderHook(() => useTimeOffQuery({ status: 'pending' } as never), {
      wrapper: makeWrapper(makeClient()),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(getTimeOffRequests).toHaveBeenCalledWith({ status: 'pending' });
    expect(result.current.data).toEqual([{ id: 1 }]);
  });

  it('does not fetch when explicitly disabled', () => {
    renderHook(() => useTimeOffQuery({}, false), { wrapper: makeWrapper(makeClient()) });
    expect(getTimeOffRequests).not.toHaveBeenCalled();
  });
});

describe('useTimeOffMutations', () => {
  beforeEach(() => {
    (createTimeOffRequest as jest.Mock).mockResolvedValue({ success: true, data: { id: 1 } });
    (cancelTimeOff as jest.Mock).mockResolvedValue({ success: true, data: { id: 1 } });
  });

  it('request and cancel each invalidate the shared time-off cache', async () => {
    const client = makeClient();
    client.setQueryData(['shifts-page'], []);
    const spy = jest.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useTimeOffMutations(), { wrapper: makeWrapper(client) });

    result.current.request.mutate({ startDate: '2026-02-01', endDate: '2026-02-05', type: 'vacation' });
    await waitFor(() => expect(result.current.request.isSuccess).toBe(true));
    // A recorded absence opens shifts.
    expect(client.getQueryState(['shifts-page'])?.isInvalidated).toBe(true);

    result.current.cancel.mutate(1);
    await waitFor(() => expect(result.current.cancel.isSuccess).toBe(true));
    // Withdrawn leave makes the person available again.
    expect(client.getQueryState(['shifts-page'])?.isInvalidated).toBe(true);

    const invalidatedKeys = spy.mock.calls.map((c) => c[0]?.queryKey).filter(Boolean);
    expect(invalidatedKeys).toEqual([['time-off'], ['time-off']]);
  });
});
