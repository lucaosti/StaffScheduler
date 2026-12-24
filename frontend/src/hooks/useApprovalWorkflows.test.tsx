import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { approvalWorkflowsKey, useApprovalWorkflowMutations, useApprovalWorkflowsQuery } from './useApprovalWorkflows';
import { listWorkflows, updateWorkflow } from '../services/approvalWorkflowService';
import { governanceKeys } from './useGovernance';

jest.mock('../services/approvalWorkflowService', () => ({ __esModule: true, listWorkflows: jest.fn(), updateWorkflow: jest.fn() }));

const makeWrapper = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return Wrapper;
};

beforeEach(() => jest.clearAllMocks());

describe('useApprovalWorkflowsQuery', () => {
  it('returns the workflow list', async () => {
    (listWorkflows as jest.Mock).mockResolvedValue({ data: [{ id: 1 }] });
    const { result } = renderHook(() => useApprovalWorkflowsQuery(), { wrapper: makeWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([{ id: 1 }]);
  });

  it('defaults to an empty list', async () => {
    (listWorkflows as jest.Mock).mockResolvedValue({ data: undefined });
    const { result } = renderHook(() => useApprovalWorkflowsQuery(), { wrapper: makeWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([]);
  });

  it('is keyed under ["approval-workflows"]', () => {
    expect(approvalWorkflowsKey).toEqual(['approval-workflows']);
  });
});

it('refreshes what a responsibility rule can name when the steps change', async () => {
  (updateWorkflow as jest.Mock).mockResolvedValue({ success: true });
  const client = new QueryClient();
  client.setQueryData(governanceKeys.options, { permissionCodes: [] });
  const { result } = renderHook(() => useApprovalWorkflowMutations(), {
    wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });

  await result.current.update.mutateAsync({ id: 1, steps: [] });

  expect(client.getQueryState(governanceKeys.options)?.isInvalidated).toBe(true);
});
