/**
 * The Schedule page, the Shifts page and the dashboard show assignments through
 * queries of their own, so a change made with these hooks must refresh them too
 * (#560, #1280).
 */

import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useAssignmentMutations } from './useAssignments';

jest.mock('../services/assignmentService', () => ({
  __esModule: true,
  createAssignment: jest.fn().mockResolvedValue({ success: true, data: { id: 1 } }),
  deleteAssignment: jest.fn().mockResolvedValue({ success: true, data: undefined }),
  confirmAssignment: jest.fn().mockResolvedValue({ success: true, data: { id: 1 } }),
  declineAssignment: jest.fn().mockResolvedValue({ success: true, data: { id: 1 } }),
  completeAssignment: jest.fn().mockResolvedValue({ success: true, data: { id: 1 } }),
  getAssignments: jest.fn(),
  getAvailableEmployees: jest.fn(),
  getMyAssignments: jest.fn(),
}));

describe('useAssignmentMutations', () => {
  it.each([
    ['create', { shiftId: 1, userId: 2 }],
    ['remove', 1],
    ['confirm', 1],
    ['decline', 1],
    ['complete', 1],
  ] as const)('%s refreshes every view that shows who is on a shift', async (action, input) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const views = [['assignments'], ['schedule-page'], ['shifts-page'], ['dashboard']];
    views.forEach((key) => client.setQueryData(key, []));
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(() => useAssignmentMutations(), { wrapper });
    await act(async () => {
      await result.current[action].mutateAsync(input as never);
    });

    expect(views.filter((key) => !client.getQueryState(key)?.isInvalidated)).toEqual([]);
  });
});
