/**
 * Application shell: providers, routing, and the code-splitting boundary.
 *
 * PROVIDER ORDER IS DELIBERATE. `QueryClientProvider` wraps `AuthProvider`
 * because auth state is itself fetched, and `ErrorBoundary` sits outside the
 * routed tree so a render failure inside a page produces a recoverable screen
 * rather than a blank document.
 *
 * WHY ONE SHARED `queryClient` FROM `lib/queryClient` RATHER THAN ONE CREATED
 * HERE. Creating it inline is the common React Query example, but it makes the
 * cache unreachable outside the component tree and re-creates it on any
 * remount. A single exported instance gives one cache for the app and lets
 * non-component code invalidate a key. Tests take the opposite side of the same
 * decision on purpose: `test-utils/renderWithClient` builds a FRESH client per
 * test, because a cache shared across tests leaks state between them.
 *
 * WHY EVERY PAGE IS LAZY EXCEPT `Login`. Route-level `React.lazy` splits each
 * page into its own chunk, so the initial load does not carry the admin
 * screens. Login is exempt because it is the first thing an unauthenticated
 * visitor renders — lazy-loading it would add a round trip to the one path
 * where nothing is cached yet.
 *
 * WHY AUTHORIZATION IS TWO COMPONENTS. `ProtectedRoute` answers "is anyone
 * logged in", `PermissionRoute` answers "does this user hold the permission
 * code". They are separate because the failure modes differ — the first
 * redirects to login, the second must not, since re-authenticating will not
 * grant a permission the user does not have. Both are client-side conveniences
 * for navigation only: the server re-checks every request with
 * `requirePermission`, and it is the authority.
 *
 * @author Luca Ostinelli
 */

import React, { lazy, Suspense } from 'react';
import { Routes, Route, Navigate } from 'react-router';
import { QueryClientProvider } from '@tanstack/react-query';

import { queryClient } from './lib/queryClient';
import { APP_ROUTES } from './routes';

// Layout Components
import Layout from './components/Layout/Layout';
import ProtectedRoute from './components/Auth/ProtectedRoute';
import PermissionRoute from './components/Auth/PermissionRoute';
import ErrorBoundary from './components/ErrorBoundary';

// Eagerly loaded — these are tiny and always needed at first render
import Login from './pages/Auth/Login';

// Contexts
import { AuthProvider } from './contexts/AuthContext';
import { ThemeProvider } from './contexts/ThemeContext';

// i18next must be initialized before any component calls useTranslation();
// importing for its side effect (the `i18n.init(...)` call) is the idiomatic
// react-i18next pattern — no provider component is required.
import './i18n';
import DirectionSync from './i18n/DirectionSync';

// Chrome
import DemoBanner from './components/DemoBanner';
import LoadingSpinner from './components/LoadingSpinner';
import PushClickNavigation from './components/PushClickNavigation';

const ForgotPassword = lazy(() => import('./pages/Auth/ForgotPassword'));
const SetPassword = lazy(() => import('./pages/Auth/SetPassword'));
const Kiosk = lazy(() => import('./pages/Kiosk/Kiosk'));

/**
 * Main Application Component
 * 
 * Defines the complete routing structure and provides authentication context.
 * Implements a nested routing pattern with protected routes.
 * 
 * The pages behind the login are listed in `routes.ts`.
 * 
 * @returns JSX element containing the complete application
 */
const App: React.FC = () => {
  return (
    <QueryClientProvider client={queryClient}>
    <ThemeProvider>
      <DirectionSync />
      <PushClickNavigation />
      <AuthProvider>
        <DemoBanner />
        <ErrorBoundary>
        <Suspense fallback={<LoadingSpinner />}>
        <Routes>
        {/* Public Routes - Accessible without authentication */}
        <Route path="/login" element={<Login />} />
        <Route path="/forgot-password" element={<ForgotPassword />} />
        <Route path="/set-password" element={<SetPassword />} />
        {/* Shared-tablet kiosk: authenticates by device token, not a user session. */}
        <Route path="/kiosk" element={<Kiosk />} />
        
        {/* Protected Routes - Require authentication */}
        <Route path="/" element={
          <ProtectedRoute>
            <Layout />
          </ProtectedRoute>
        }>
          {/* Default redirect to dashboard */}
          <Route index element={<Navigate to="/dashboard" replace />} />
          
          {APP_ROUTES.map(({ path, page: Page, anyOf, module }) => (
            <Route key={path} path={path} element={
              <PermissionRoute anyOf={anyOf} module={module}>
                <Page />
              </PermissionRoute>
            } />
          ))}
        </Route>
        
          {/* Catch-all route - Redirect unknown paths to dashboard */}
          <Route path="*" element={<Navigate to="/dashboard" replace />} />
        </Routes>
        </Suspense>
        </ErrorBoundary>
      </AuthProvider>
    </ThemeProvider>
    </QueryClientProvider>
  );
};

export default App;
