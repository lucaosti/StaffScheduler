import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  useResponsibilityMatrixQuery,
  useResponsibilityRuleMutations,
  useResponsibilityRulesQuery,
} from './useGovernance';
import {
  createResponsibilityRule,
  deleteResponsibilityRule,
  getResponsibilityMatrix,
  listResponsibilityRules,
  updateResponsibilityRule,
  type CreateResponsibilityRuleInput,
} from '../services/responsibilityService';

jest.mock('../services/responsibilityService', () => ({
  __esModule: true,
  getResponsibilityMatrix: jest.fn(),
  listResponsibilityRules: jest.fn(),
  createResponsibilityRule: jest.fn(),
  updateResponsibilityRule: jest.fn(),
  deleteResponsibilityRule: jest.fn(),
}));

const makeWrapper = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return wrapper;
};

beforeEach(() => jest.clearAllMocks());

describe('useResponsibilityMatrixQuery', () => {
  it('uses the matrix key and returns the matrix array', async () => {
    (getResponsibilityMatrix as jest.Mock).mockResolvedValue({
      data: { matrix: [{ role: 'admin' }] },
    });
    const { result } = renderHook(() => useResponsibilityMatrixQuery(), { wrapper: makeWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([{ role: 'admin' }]);
  });

  it('defaults to an empty array when the response carries no matrix', async () => {
    (getResponsibilityMatrix as jest.Mock).mockResolvedValue({ data: undefined });
    const { result } = renderHook(() => useResponsibilityMatrixQuery(), { wrapper: makeWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([]);
  });
});

describe('useResponsibilityRulesQuery', () => {
  it('does not fetch when disabled', () => {
    renderHook(() => useResponsibilityRulesQuery(false), { wrapper: makeWrapper() });
    expect(listResponsibilityRules).not.toHaveBeenCalled();
  });

  it('fetches active and inactive rules when enabled', async () => {
    (listResponsibilityRules as jest.Mock).mockResolvedValue({ success: true, data: [{ id: 1 }] });
    const { result } = renderHook(() => useResponsibilityRulesQuery(true), { wrapper: makeWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(listResponsibilityRules).toHaveBeenCalledWith();
    expect(result.current.data).toEqual([{ id: 1 }]);
  });

  it('returns an empty array on an unsuccessful response', async () => {
    (listResponsibilityRules as jest.Mock).mockResolvedValue({ success: false });
    const { result } = renderHook(() => useResponsibilityRulesQuery(true), { wrapper: makeWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([]);
  });
});

describe('useResponsibilityRuleMutations', () => {
  type Mutations = ReturnType<typeof useResponsibilityRuleMutations>;

  it.each([
    ['create', createResponsibilityRule, (m: Mutations) => m.create.mutateAsync({} as CreateResponsibilityRuleInput)],
    ['update', updateResponsibilityRule, (m: Mutations) => m.update.mutateAsync({ id: 1, isActive: false })],
    ['remove', deleteResponsibilityRule, (m: Mutations) => m.remove.mutateAsync(1)],
  ])('reads the matrix again after %s', async (_name, service, change) => {
    (service as jest.Mock).mockResolvedValue({ success: true });
    (getResponsibilityMatrix as jest.Mock).mockResolvedValue({ data: { matrix: [] } });
    const { result } = renderHook(
      () => ({ matrix: useResponsibilityMatrixQuery(), mutations: useResponsibilityRuleMutations() }),
      { wrapper: makeWrapper() }
    );
    await waitFor(() => expect(result.current.matrix.isSuccess).toBe(true));

    await act(async () => {
      await change(result.current.mutations);
    });
    expect(getResponsibilityMatrix).toHaveBeenCalledTimes(2);
  });
});
