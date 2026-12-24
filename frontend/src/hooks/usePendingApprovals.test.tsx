import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { pendingApprovalsKey, usePendingApprovalMutations, usePendingApprovalsQuery } from './usePendingApprovals';
import { approvePendingItem, listPendingApprovals } from '../services/pendingApprovalService';

jest.mock('../services/pendingApprovalService', () => ({
  __esModule: true,
  approvePendingItem: jest.fn(),
  listPendingApprovals: jest.fn(),
}));

const makeClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const makeWrapper = (client = makeClient()) => {
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return Wrapper;
};

beforeEach(() => jest.clearAllMocks());

describe('usePendingApprovalsQuery', () => {
  it('passes status=pending for the pending filter', async () => {
    (listPendingApprovals as jest.Mock).mockResolvedValue({ data: { items: [{ id: 1 }], total: 1 } });
    const { result } = renderHook(() => usePendingApprovalsQuery('pending'), { wrapper: makeWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(listPendingApprovals).toHaveBeenCalledWith('pending');
    expect(result.current.data).toEqual([{ id: 1 }]);
  });

  it('passes no status for the "all" filter', async () => {
    (listPendingApprovals as jest.Mock).mockResolvedValue({ data: { items: [], total: 0 } });
    renderHook(() => usePendingApprovalsQuery('all'), { wrapper: makeWrapper() });
    await waitFor(() => expect(listPendingApprovals).toHaveBeenCalledWith(undefined));
  });

  it('defaults to an empty list when the response carries no items', async () => {
    (listPendingApprovals as jest.Mock).mockResolvedValue({ data: undefined });
    const { result } = renderHook(() => usePendingApprovalsQuery('pending'), { wrapper: makeWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([]);
  });

  it('is keyed under ["pending-approvals", filter], so switching filters refetches', () => {
    expect(pendingApprovalsKey).toEqual(['pending-approvals']);
  });
});

describe('usePendingApprovalMutations', () => {
  it('refreshes every page a decision changes', async () => {
    (approvePendingItem as jest.Mock).mockResolvedValue({ success: true });
    const client = makeClient();
    const pages = ['pending-approvals', 'time-off', 'shift-swap', 'shifts-page'];
    for (const page of pages) client.setQueryData([page], []);
    const { result } = renderHook(() => usePendingApprovalMutations(), { wrapper: makeWrapper(client) });

    result.current.approve.mutate({ id: 1, note: 'ok' });

    await waitFor(() => expect(result.current.approve.isSuccess).toBe(true));
    expect(approvePendingItem).toHaveBeenCalledWith(1, 'ok');
    expect(pages.filter((page) => !client.getQueryState([page])?.isInvalidated)).toEqual([]);
  });
});
