/**
 * The bell of the header: the unread count and the latest notifications.
 *
 * `useLiveUpdates` refreshes it as soon as something happens. The polling serves
 * the mobile app, which has no event stream, and the time a stream is down.
 *
 * @author Luca Ostinelli
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  getUnreadCount,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from '../services/notificationService';

export const notificationsKey = ['notifications'] as const;

const POLL_INTERVAL_MS = 120_000;
const RECENT_LIMIT = 5;

export function useNotificationsQuery() {
  return useQuery({
    queryKey: notificationsKey,
    queryFn: async () => {
      const [unread, recent] = await Promise.all([getUnreadCount(), listNotifications({ limit: RECENT_LIMIT })]);
      return { unreadCount: unread.data?.count ?? 0, recent: recent.data ?? [] };
    },
    refetchInterval: POLL_INTERVAL_MS,
  });
}

export function useNotificationMutations() {
  const queryClient = useQueryClient();
  const onSuccess = () => queryClient.invalidateQueries({ queryKey: notificationsKey });

  return {
    markRead: useMutation({ mutationFn: (id: number) => markNotificationRead(id), onSuccess }),
    markAllRead: useMutation({ mutationFn: () => markAllNotificationsRead(), onSuccess }),
  };
}
