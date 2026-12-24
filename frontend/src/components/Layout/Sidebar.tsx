import React from 'react';
import { useTranslation } from 'react-i18next';
import { NavLink, useNavigate } from 'react-router';
import { useAuth } from '../../contexts/AuthContext';
import { useEnabledModules } from '../../hooks/useModules';
import { APP_ROUTES } from '../../routes';
import { can } from '../../utils/permissions';

/**
 * Props interface for Sidebar component
 */
interface SidebarProps {
  /** Whether the sidebar is in collapsed state */
  collapsed: boolean;
  /** Whether the off-canvas drawer is open (narrow viewports only) */
  drawerOpen?: boolean;
}

/**
 * Sidebar navigation component with collapsible menu
 * @param collapsed - Whether sidebar should be collapsed
 * @returns JSX element containing the navigation sidebar
 */
const Sidebar: React.FC<SidebarProps> = ({ collapsed, drawerOpen = false }) => {
  const { t } = useTranslation();
  const { user, logout } = useAuth();
  const { isModuleOn } = useEnabledModules();
  const navigate = useNavigate();

  /**
   * Handles user logout and redirects to login page
   */
  const handleLogout = () => {
    logout();
    navigate('/login');
  };

  const menuItems = user
    ? APP_ROUTES.filter(({ anyOf, module }) => isModuleOn(module) && (!anyOf || can(user, ...anyOf)))
    : [];

  return (
    <div id="app-sidebar" className={`sidebar ${collapsed ? 'collapsed' : ''} ${drawerOpen ? 'show' : ''}`}>
      <div className="sidebar-brand">
        <i className="bi bi-calendar-check-fill me-2" aria-hidden="true"></i>
        {!collapsed && t('app.title')}
      </div>

      <nav aria-label={t('nav.label')}>
        <ul className="sidebar-nav">
          {menuItems.map((item) => (
            <li key={item.path} className="sidebar-nav-item">
              <NavLink
                to={item.path}
                title={collapsed ? t(item.label) : undefined}
                className={({ isActive }) =>
                  `sidebar-nav-link ${isActive ? 'active' : ''}`
                }
              >
                <i className={item.icon} aria-hidden="true"></i>
                <span className={collapsed ? 'visually-hidden' : ''}>{t(item.label)}</span>
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>

      <div className="mt-auto p-3 border-top">
        {user && !collapsed && (
          <div className="text-body mb-2">
            <small>
              {user.email}
              <br />
              <span className="text-muted">{(user.roles ?? []).map((r) => r.roleName).join(', ')}</span>
            </small>
          </div>
        )}
        <button
          className="btn btn-outline-secondary btn-sm w-100"
          type="button"
          onClick={handleLogout}
          title={collapsed ? t('nav.logout') : undefined}
          aria-label={t('nav.logout')}
        >
          <i className="bi bi-box-arrow-right me-1" aria-hidden="true"></i>
          {!collapsed && <span>{t('nav.logout')}</span>}
        </button>
      </div>
    </div>
  );
};

export default Sidebar;
