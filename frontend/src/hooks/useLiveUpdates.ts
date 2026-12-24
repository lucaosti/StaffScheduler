/**
 * Keeps the open page current: when the server says that something happened to
 * the signed-in person, the data on screen is read again. Mounted once, by the
 * layout behind the login.
 *
 * Everything is refreshed rather than what one kind of event touches: a list of
 * the queries behind each kind would go out of date without anyone noticing.
 *
 * @author Luca Ostinelli
 */

import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../contexts/AuthContext';
import { API_BASE_URL } from '../services/apiUtils';
import { isNativePlatform } from '../services/mobileAuthStorage';
import { notificationsKey } from './useNotifications';

const RETRY_MS = 30_000;
/** Publishing a schedule reaches everybody at once; their requests must not. */
const SPREAD_MS = 2_000;

export function useLiveUpdates(): void {
  const queryClient = useQueryClient();
  const userId = useAuth().user?.id;

  useEffect(() => {
    // The mobile app signs in with a header, which EventSource cannot send.
    if (isNativePlatform()) return undefined;
    let source: EventSource | undefined;
    let retry: number | undefined;
    let refresh: number | undefined;
    let interrupted = false;

    const refreshSoon = () => {
      refresh ??= window.setTimeout(() => {
        refresh = undefined;
        void queryClient.invalidateQueries();
      }, Math.random() * SPREAD_MS);
    };

    const connect = () => {
      const stream = new EventSource(`${API_BASE_URL}/events/stream`, { withCredentials: true });
      stream.addEventListener('notification', refreshSoon);
      stream.onopen = () => {
        if (interrupted) refreshSoon();
        interrupted = false;
      };
      stream.onerror = () => {
        interrupted = true;
        // The browser reconnects by itself unless the server refused.
        if (stream.readyState !== EventSource.CLOSED) return;
        // An expired session is renewed by the first request that finds it so.
        void queryClient.invalidateQueries({ queryKey: notificationsKey });
        retry = window.setTimeout(connect, RETRY_MS);
      };
      source = stream;
    };
    const disconnect = () => {
      window.clearTimeout(retry);
      source?.close();
      interrupted = true;
    };

    // A browser opens six connections to a server over HTTP/1.1, so the tabs
    // nobody looks at must not hold one each.
    const followVisibility = () => {
      disconnect();
      if (document.visibilityState === 'visible') connect();
    };
    if (document.visibilityState === 'visible') connect();
    document.addEventListener('visibilitychange', followVisibility);
    return () => {
      document.removeEventListener('visibilitychange', followVisibility);
      disconnect();
      window.clearTimeout(refresh);
    };
  }, [queryClient, userId]);
}
