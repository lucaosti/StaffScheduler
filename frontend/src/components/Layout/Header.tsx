/**
 * Header Component for Staff Scheduler Layout
 *
 * Provides the top navigation bar with sidebar toggle, branding,
 * and user actions for the application layout.
 *
 * Features:
 * - Sidebar toggle button with hamburger icon
 * - Application branding and title
 * - User profile and logout functionality
 * - Responsive design with Bootstrap classes
 * - Bootstrap Icons integration
 * - Notification bell backed by /api/notifications (unread badge + recent list)
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useNavigate } from 'react-router';
import { useTranslation } from 'react-i18next';
import ThemeToggle from '../ThemeToggle';
import LocaleSwitcher from '../LocaleSwitcher';
import Dropdown from '../Dropdown';
import { useNotificationMutations, useNotificationsQuery } from '../../hooks/useNotifications';
import type { AppNotification } from '../../services/notificationService';
import { isInternalPath } from '../../utils/internalPath';

/**
 * Props interface for Header component
 */
interface HeaderProps {
  /** Callback function to toggle sidebar visibility */
  onToggleSidebar: () => void;
  /** Whether the navigation is currently visible, for the button's aria-expanded */
  sidebarExpanded: boolean;
}

/**
 * Header component providing top navigation and controls
 * @param onToggleSidebar - Function to toggle sidebar collapsed state
 * @returns JSX element containing the header navigation
 */
const Header: React.FC<HeaderProps> = ({ onToggleSidebar, sidebarExpanded }) => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  // Without an answer, as when the request fails, the bell shows its empty state.
  const { unreadCount, recent } = useNotificationsQuery().data ?? { unreadCount: 0, recent: [] };
  const { markRead, markAllRead } = useNotificationMutations();

  const handleSelect = (notification: AppNotification): void => {
    if (!notification.isRead) markRead.mutate(notification.id);
    // The link is stored data, so only a page of this app is followed.
    if (isInternalPath(notification.link)) navigate(notification.link);
  };

  return (
    <div className="header">
      <button
        className="btn btn-link text-body p-0 me-3 text-decoration-none"
        onClick={onToggleSidebar}
        aria-label={t('nav.toggle')}
        aria-controls="app-sidebar"
        aria-expanded={sidebarExpanded}
        style={{ fontSize: '1.25rem' }}
      >
        <i className="bi bi-list" aria-hidden="true"></i>
      </button>

      {/* Truncates rather than widening the page on a phone (#947). */}
      <h5 className="mb-0 text-body text-truncate" style={{ minWidth: 0 }}>{t('app.title')}</h5>

      <div className="ms-auto d-flex align-items-center gap-2">
        <LocaleSwitcher />
        <ThemeToggle />
        <Dropdown
          toggleClassName="btn btn-link text-body p-0 text-decoration-none position-relative"
          toggleLabel={unreadCount > 0 ? t('notifications.titleUnread', { unread: unreadCount }) : t('notifications.title')}
          toggleContent={
            <>
              <i className="bi bi-bell" style={{ fontSize: '1.25rem' }} aria-hidden="true"></i>
              {/* Positioned by `.notification-badge` in index.css rather than
                  start-100 + translate-middle, which overflow the screen in
                  Arabic (#947). */}
              {unreadCount > 0 && (
                <span className="notification-badge badge rounded-pill bg-danger">
                  {unreadCount > 99 ? '99+' : unreadCount}
                  <span className="visually-hidden"> {t('notifications.unread')}</span>
                </span>
              )}
            </>
          }
          alignEnd
          menuStyle={{ width: '20rem' }}
        >
          {/* A role="menu" holds menuitems: every <li> is role="none", and
              "Mark all read" is an item of its own like the notifications —
              keyboard-reachable with the arrow keys, closing the menu when
              chosen (#840 re-review). */}
          <li role="none">
            <h6 className="dropdown-header">{t('notifications.title')}</h6>
          </li>
          {unreadCount > 0 && (
            <li role="none">
              <button
                className="dropdown-item small text-primary"
                type="button"
                role="menuitem"
                onClick={() => markAllRead.mutate()}
              >
                {t('notifications.markAllRead')}
              </button>
            </li>
          )}
          {recent.length === 0 && (
            <li role="none"><span className="dropdown-item-text text-muted">{t('notifications.none')}</span></li>
          )}
          {recent.map((n) => (
            <li key={n.id} role="none">
              <button
                className="dropdown-item text-wrap"
                role="menuitem"
                type="button"
                onClick={() => handleSelect(n)}
              >
                <div className={n.isRead ? 'text-muted' : 'fw-semibold'}>{n.title}</div>
                {n.body && <div className="small text-muted">{n.body}</div>}
              </button>
            </li>
          ))}
        </Dropdown>
      </div>
    </div>
  );
};

export default Header;
