/**
 * Permission-Gated Route Component for Staff Scheduler
 *
 * Extends authentication protection with per-permission route guards.
 * Authenticated users who lack the required permission are redirected
 * to the dashboard instead of seeing the page.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { Navigate, useLocation } from 'react-router';
import { useAuth } from '../../contexts/AuthContext';
import { can } from '../../utils/permissions';
import ProtectedRoute from './ProtectedRoute';

/**
 * Props interface for PermissionRoute component
 */
interface PermissionRouteProps {
  /** Child components to render when the user holds the required permission */
  children: React.ReactNode;
  /** Any one of these codes admits; without it every signed-in user may enter. */
  anyOf?: string[];
}

/**
 * Route wrapper that requires both authentication and a specific permission.
 * Authentication is delegated to ProtectedRoute; this component only adds
 * the permission check on top.
 *
 * @param children   - Components to render when access is granted
 * @param anyOf - Permission codes, any of which admits
 */
const PermissionRoute: React.FC<PermissionRouteProps> = ({
  children,
  anyOf,
}) => {
  const { user } = useAuth();
  const location = useLocation();

  return (
    <ProtectedRoute>
      {!anyOf || can(user, ...anyOf) ? (
        <>{children}</>
      ) : (
        <Navigate
          to="/dashboard"
          state={{ permissionDenied: true, from: location }}
          replace
        />
      )}
    </ProtectedRoute>
  );
};

export default PermissionRoute;
