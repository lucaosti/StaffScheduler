/**
 * ProtectedRoute: who sees the page, who is sent to the login page, and who
 * stays where they are because the server did not say.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { fireEvent, render, screen } from '@testing-library/react';
import { ApiError } from '../../services/apiUtils';
import ProtectedRoute from './ProtectedRoute';

const mockUseAuth = jest.fn();
jest.mock('../../contexts/AuthContext', () => ({
  useAuth: () => mockUseAuth(),
}));

const renderAs = (auth: object) => {
  mockUseAuth.mockReturnValue({ isLoading: false, isAuthenticated: false, restoreError: null, ...auth });
  render(
    <MemoryRouter initialEntries={['/page']}>
      <Routes>
        <Route path="/page" element={<ProtectedRoute><p>page</p></ProtectedRoute>} />
        <Route path="/login" element={<p>login</p>} />
      </Routes>
    </MemoryRouter>
  );
};

describe('<ProtectedRoute />', () => {
  it('shows the page to a signed-in user', () => {
    renderAs({ isAuthenticated: true });
    expect(screen.getByText('page')).toBeInTheDocument();
  });

  it('sends a visitor without a session to the login page', () => {
    renderAs({});
    expect(screen.getByText('login')).toBeInTheDocument();
  });

  it('stays and offers to try again when the server did not answer', () => {
    const restoreSession = jest.fn();
    renderAs({ restoreError: new ApiError('The server cannot be reached.'), restoreSession });

    expect(screen.queryByText('login')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('The server cannot be reached.');
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    expect(restoreSession).toHaveBeenCalledTimes(1);
  });
});
