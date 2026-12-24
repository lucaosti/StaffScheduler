/**
 * useLiveUpdates against an event source the test drives.
 *
 * @author Luca Ostinelli
 */

import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useLiveUpdates } from './useLiveUpdates';
import { notificationsKey } from './useNotifications';
import { API_BASE_URL } from '../services/apiUtils';
import { isNativePlatform } from '../services/mobileAuthStorage';

const mockAuth = { user: { id: 7 } };
jest.mock('../contexts/AuthContext', () => ({ useAuth: () => mockAuth }));
jest.mock('../services/mobileAuthStorage');

class FakeEventSource extends EventTarget {
  static CLOSED = 2;
  static opened: FakeEventSource[] = [];
  readyState = 1;
  onopen?: () => void;
  onerror?: () => void;
  constructor(readonly url: string, readonly options: EventSourceInit) {
    super();
    FakeEventSource.opened.push(this);
  }
  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
  fail(readyState: number) {
    this.readyState = readyState;
    this.onerror!();
  }
}

const { opened } = FakeEventSource;
const latest = () => opened[opened.length - 1];
const realEventSource = globalThis.EventSource;
let visibility: DocumentVisibilityState;
const show = (state: DocumentVisibilityState) => {
  visibility = state;
  document.dispatchEvent(new Event('visibilitychange'));
};

let invalidate: jest.SpyInstance;
const start = () => {
  const client = new QueryClient();
  invalidate = jest.spyOn(client, 'invalidateQueries').mockResolvedValue();
  return renderHook(() => useLiveUpdates(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
};
const pass = (ms: number) => act(() => { jest.advanceTimersByTime(ms); });

beforeEach(() => {
  jest.useFakeTimers();
  opened.length = 0;
  mockAuth.user = { id: 7 };
  visibility = 'visible';
  jest.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  (isNativePlatform as jest.Mock).mockReturnValue(false);
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  globalThis.EventSource = realEventSource;
});

describe('useLiveUpdates', () => {
  it('refreshes once for the events that arrive together', () => {
    start();
    expect(latest()).toMatchObject({ url: `${API_BASE_URL}/events/stream`, options: { withCredentials: true } });
    latest().onopen!();
    pass(2_000);
    expect(invalidate).not.toHaveBeenCalled();

    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    latest().dispatchEvent(new Event('notification'));
    pass(900);
    latest().dispatchEvent(new Event('notification'));
    expect(invalidate).not.toHaveBeenCalled();
    pass(2_000);
    expect(invalidate.mock.calls).toEqual([[]]);

    latest().dispatchEvent(new Event('notification'));
    pass(2_000);
    expect(invalidate).toHaveBeenCalledTimes(2);
  });

  it('leaves a dropped connection to the browser, and refreshes once it is back', () => {
    start();
    latest().fail(0);
    pass(60_000);
    expect(opened).toHaveLength(1);
    expect(invalidate).not.toHaveBeenCalled();
    latest().onopen!();
    pass(2_000);
    expect(invalidate.mock.calls).toEqual([[]]);
  });

  it('asks through the client after a refusal, which renews the session, and connects again', () => {
    start();
    latest().fail(FakeEventSource.CLOSED);
    expect(invalidate.mock.calls).toEqual([[{ queryKey: notificationsKey }]]);
    pass(30_000);
    expect(opened).toHaveLength(2);
    latest().onopen!();
    pass(2_000);
    expect(invalidate).toHaveBeenLastCalledWith();
  });

  it('holds no connection while the tab is hidden, and catches up when it is shown', () => {
    start();
    show('hidden');
    expect(latest().readyState).toBe(FakeEventSource.CLOSED);
    expect(opened).toHaveLength(1);
    show('visible');
    expect(opened).toHaveLength(2);
    latest().onopen!();
    pass(2_000);
    expect(invalidate.mock.calls).toEqual([[]]);
  });

  it('stops at logout, with what was still waiting', () => {
    const { unmount } = start();
    latest().dispatchEvent(new Event('notification'));
    latest().fail(FakeEventSource.CLOSED);
    invalidate.mockClear();
    unmount();
    pass(60_000);
    show('visible');
    expect(invalidate).not.toHaveBeenCalled();
    expect(opened).toHaveLength(1);
  });

  it('opens a stream of its own for the next person', () => {
    const { rerender } = start();
    const first = latest();
    mockAuth.user = { id: 8 };
    rerender();
    expect(first.readyState).toBe(FakeEventSource.CLOSED);
    expect(opened).toHaveLength(2);
  });

  it('opens none in the mobile app', () => {
    (isNativePlatform as jest.Mock).mockReturnValue(true);
    start();
    expect(opened).toHaveLength(0);
  });
});
