/**
 * Unit tests for PermissionRoute.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { fireEvent, render, screen } from '../../test-utils/renderWithClient';
import { MemoryRouter, Routes, Route } from 'react-router';

import PermissionRoute from './PermissionRoute';

const mockUseAuth = jest.fn();

jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => mockUseAuth(),
}));

let mockModules: string[] | Error = [];
jest.mock('../../services/moduleService', () => ({
  listEnabledModules: async () => {
    if (mockModules instanceof Error) throw mockModules;
    return { success: true, data: mockModules };
  },
}));

const wrap = (ui: React.ReactElement, initialPath = '/protected') => (
  <MemoryRouter initialEntries={[initialPath]}>
    <Routes>
      <Route path="/protected" element={ui} />
      <Route path="/dashboard" element={<p>dashboard</p>} />
      <Route path="/login" element={<p>login</p>} />
    </Routes>
  </MemoryRouter>
);

describe('<PermissionRoute />', () => {
  it('renders children when user is authenticated and holds the permission', () => {
    mockUseAuth.mockReturnValue({
      user: { id: 1, permissions: ['schedule.manage'] },
      isAuthenticated: true,
      isLoading: false,
    });

    render(
      wrap(
        <PermissionRoute anyOf={['schedule.manage']}>
          <p>protected content</p>
        </PermissionRoute>
      )
    );

    expect(screen.getByText('protected content')).toBeInTheDocument();
  });

  it('accepts ANY of several codes, which is what alternatives need', () => {
    // Delegation is the first route with two: `delegation.manage` is the
    // administered form and `delegation.self` the self-service one. They are
    // alternatives, not a hierarchy, and the server accepts either.
    mockUseAuth.mockReturnValue({
      user: { id: 1, permissions: ['delegation.self'] },
      isAuthenticated: true,
      isLoading: false,
    });

    render(
      wrap(
        <PermissionRoute anyOf={['delegation.manage', 'delegation.self']}>
          <p>protected content</p>
        </PermissionRoute>
      )
    );

    expect(screen.getByText('protected content')).toBeInTheDocument();
  });

  it('refuses when the user holds none of several codes', () => {
    mockUseAuth.mockReturnValue({
      user: { id: 1, permissions: ['report.read'] },
      isAuthenticated: true,
      isLoading: false,
    });

    render(
      wrap(
        <PermissionRoute anyOf={['delegation.manage', 'delegation.self']}>
          <p>protected content</p>
        </PermissionRoute>
      )
    );

    expect(screen.queryByText('protected content')).not.toBeInTheDocument();
  });

  it('redirects to /dashboard when user lacks the required permission', () => {
    mockUseAuth.mockReturnValue({
      user: { id: 1, permissions: ['report.read'] },
      isAuthenticated: true,
      isLoading: false,
    });

    render(
      wrap(
        <PermissionRoute anyOf={['schedule.manage']}>
          <p>protected content</p>
        </PermissionRoute>
      )
    );

    expect(screen.getByText('dashboard')).toBeInTheDocument();
    expect(screen.queryByText('protected content')).not.toBeInTheDocument();
  });

  it.each([undefined, []])('redirects to /dashboard when permissions are %p', (permissions) => {
    mockUseAuth.mockReturnValue({
      user: { id: 1, permissions },
      isAuthenticated: true,
      isLoading: false,
    });

    render(
      wrap(
        <PermissionRoute anyOf={['schedule.manage']}>
          <p>protected content</p>
        </PermissionRoute>
      )
    );

    expect(screen.getByText('dashboard')).toBeInTheDocument();
    expect(screen.queryByText('protected content')).not.toBeInTheDocument();
  });

  it('admits every signed-in user when the route names no code', () => {
    mockUseAuth.mockReturnValue({ user: { id: 1 }, isAuthenticated: true, isLoading: false });

    render(wrap(<PermissionRoute><p>open content</p></PermissionRoute>));

    expect(screen.getByText('open content')).toBeInTheDocument();
  });

  it.each([
    [['on_call'], 'on-call content'],
    [[], 'dashboard'],
  ])('with modules %p on, the page of a module shows %p', async (modules, text) => {
    mockModules = modules;
    mockUseAuth.mockReturnValue({ user: { id: 1 }, isAuthenticated: true, isLoading: false });

    render(wrap(<PermissionRoute module="on_call"><p>on-call content</p></PermissionRoute>));

    // Neither the page nor the redirect before the modules are known.
    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it('stays on the page of a module, and loads it later, when the modules cannot be read', async () => {
    mockModules = new Error('The server cannot be reached.');
    mockUseAuth.mockReturnValue({ user: { id: 1 }, isAuthenticated: true, isLoading: false });

    render(wrap(<PermissionRoute module="on_call"><p>on-call content</p></PermissionRoute>));
    expect(await screen.findByRole('alert')).toHaveTextContent('The server cannot be reached.');

    mockModules = ['on_call'];
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    expect(await screen.findByText('on-call content')).toBeInTheDocument();
  });

  it('redirects to /login when user is not authenticated', () => {
    mockUseAuth.mockReturnValue({
      user: null,
      isAuthenticated: false,
      isLoading: false,
    });

    render(
      wrap(
        <PermissionRoute anyOf={['schedule.manage']}>
          <p>protected content</p>
        </PermissionRoute>
      )
    );

    expect(screen.getByText('login')).toBeInTheDocument();
    expect(screen.queryByText('protected content')).not.toBeInTheDocument();
  });

  it('shows the loading spinner while auth is resolving', () => {
    mockUseAuth.mockReturnValue({
      user: null,
      isAuthenticated: false,
      isLoading: true,
    });

    render(
      wrap(
        <PermissionRoute anyOf={['schedule.manage']}>
          <p>protected content</p>
        </PermissionRoute>
      )
    );

    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.queryByText('protected content')).not.toBeInTheDocument();
  });
});
