import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { usePoliciesPageData } from './usePolicies';
import { listPolicies, listExceptions, listPresets } from '../services/policyService';

jest.mock('../services/policyService', () => ({
  __esModule: true,
  listPolicies: jest.fn(),
  listExceptions: jest.fn(),
  listPresets: jest.fn(),
}));

const makeWrapper = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return Wrapper;
};

beforeEach(() => {
  jest.clearAllMocks();
  (listPolicies as jest.Mock).mockResolvedValue({ data: [{ id: 1 }] });
  (listExceptions as jest.Mock).mockResolvedValue({ data: [{ id: 2 }] });
  (listPresets as jest.Mock).mockResolvedValue({ data: [{ code: 'eu_working_time_directive' }] });
});

describe('usePoliciesPageData', () => {
  it('loads policies, exceptions and presets as one unit', async () => {
    const { result } = renderHook(() => usePoliciesPageData(true), { wrapper: makeWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual({
      policies: [{ id: 1 }],
      exceptions: [{ id: 2 }],
      presets: [{ code: 'eu_working_time_directive' }],
    });
  });

  it('falls back to empty lists when a response carries no data', async () => {
    [listPolicies, listExceptions, listPresets].forEach((fn) =>
      (fn as jest.Mock).mockResolvedValue({ data: undefined })
    );
    const { result } = renderHook(() => usePoliciesPageData(true), { wrapper: makeWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual({ policies: [], exceptions: [], presets: [] });
  });
});
