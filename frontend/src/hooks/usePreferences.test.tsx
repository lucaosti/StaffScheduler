import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useMyWorkingTimeLimitsQuery } from './usePreferences';
import { getMyWorkingTimeLimits } from '../services/preferencesService';

jest.mock('../services/preferencesService', () => ({ __esModule: true, getMyWorkingTimeLimits: jest.fn() }));

const makeWrapper = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return Wrapper;
};

beforeEach(() => jest.clearAllMocks());

describe('useMyWorkingTimeLimitsQuery', () => {
  it('returns the limits in force', async () => {
    const limits = { maxHoursPerWeek: 40, maxConsecutiveDays: 5, minRestHoursBetweenShifts: 11 };
    (getMyWorkingTimeLimits as jest.Mock).mockResolvedValue({ success: true, data: limits });
    const { result } = renderHook(() => useMyWorkingTimeLimitsQuery(), { wrapper: makeWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual(limits);
  });

  it('reports a failed request as an error', async () => {
    (getMyWorkingTimeLimits as jest.Mock).mockRejectedValue(new Error('offline'));
    const { result } = renderHook(() => useMyWorkingTimeLimitsQuery(), { wrapper: makeWrapper() });
    await waitFor(() => expect(result.current.isError).toBe(true));
  });
});
