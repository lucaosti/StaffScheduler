import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useFieldPoliciesQuery, useSaveFieldPolicy, useDeleteFieldPolicy } from './useFieldPolicies';
import { deleteFieldPolicy, listFieldPolicies, saveFieldPolicy } from '../services/fieldPolicyService';

jest.mock('../services/fieldPolicyService', () => ({
  __esModule: true,
  deleteFieldPolicy: jest.fn(),
  listFieldPolicies: jest.fn(),
  saveFieldPolicy: jest.fn(),
}));

const makeClient = () => new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
const makeWrapper = (client: QueryClient) => {
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return Wrapper;
};

beforeEach(() => jest.clearAllMocks());

describe('useFieldPoliciesQuery', () => {
  it('answers an empty set when the server sends none', async () => {
    (listFieldPolicies as jest.Mock).mockResolvedValue({ data: undefined });
    const { result } = renderHook(() => useFieldPoliciesQuery(), { wrapper: makeWrapper(makeClient()) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual({ policies: [], governableCoreFields: [] });
  });
});

describe('useSaveFieldPolicy', () => {
  it('saves the rule and reads the list again', async () => {
    (saveFieldPolicy as jest.Mock).mockResolvedValue({ success: true, data: undefined });
    const client = makeClient();
    const spy = jest.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useSaveFieldPolicy(), { wrapper: makeWrapper(client) });

    result.current.mutate({
      fieldKey: 'phone',
      isRequired: false,
      visiblePermission: null,
      editPermission: null,
      minLength: null,
      maxLength: null,
      minValue: null,
      maxValue: null,
      pattern: null,
      allowedValues: null,
      helpText: null,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(spy).toHaveBeenCalledWith({ queryKey: ['field-policies'] });
  });
});

describe('useDeleteFieldPolicy', () => {
  it('removes the rule and reads the list again', async () => {
    (deleteFieldPolicy as jest.Mock).mockResolvedValue({ success: true, data: undefined });
    const client = makeClient();
    const spy = jest.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useDeleteFieldPolicy(), { wrapper: makeWrapper(client) });

    result.current.mutate('phone');
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(deleteFieldPolicy).toHaveBeenCalledWith('phone');
    expect(spy).toHaveBeenCalledWith({ queryKey: ['field-policies'] });
  });
});
