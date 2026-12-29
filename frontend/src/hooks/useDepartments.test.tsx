import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useDepartmentsQuery } from './useDepartments';
import { getDepartments } from '../services/departmentService';

jest.mock('../services/departmentService', () => ({ __esModule: true, getDepartments: jest.fn() }));

const makeWrapper = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return Wrapper;
};

beforeEach(() => jest.clearAllMocks());

describe('useDepartmentsQuery', () => {
  it('defaults to an empty list when a successful response omits data', async () => {
    (getDepartments as jest.Mock).mockResolvedValue({ success: true, data: undefined });
    const { result } = renderHook(() => useDepartmentsQuery(), { wrapper: makeWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([]);
  });

  it('does not fetch when explicitly disabled', () => {
    renderHook(() => useDepartmentsQuery(false), { wrapper: makeWrapper() });
    expect(getDepartments).not.toHaveBeenCalled();
  });

  it('returns the department list by default', async () => {
    (getDepartments as jest.Mock).mockResolvedValue({ success: true, data: [{ id: 1 }] });
    const { result } = renderHook(() => useDepartmentsQuery(), { wrapper: makeWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([{ id: 1 }]);
  });

  it('reports an unsuccessful response instead of caching it as an empty list', async () => {
    (getDepartments as jest.Mock).mockResolvedValue({ success: false, error: { message: 'no access' } });
    const { result } = renderHook(() => useDepartmentsQuery(), { wrapper: makeWrapper() });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error?.message).toBe('no access');
    expect(result.current.data).toBeUndefined();
  });
});
