/**
 * Tests for PersonSelect: small organizations see a plain select, large ones
 * search on the server without losing the person already chosen.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from '../test-utils/renderWithClient';
import PersonSelect from './PersonSelect';

const mockGetEmployees = jest.fn();
jest.mock('../services/employeeService', () => ({
  getEmployees: (...args: unknown[]) => mockGetEmployees(...args),
}));

const ada = { id: 1, firstName: 'Ada', lastName: 'Lovelace' };
const grace = { id: 2, firstName: 'Grace', lastName: 'Hopper' };
const page = (data: unknown[], total: number) => ({ success: true, data, meta: { total } });
const SEARCH = 'Search people by name or email';
const optionsShown = () => screen.getAllByRole('option').map((option) => option.textContent);

const renderSelect = (props: Partial<React.ComponentProps<typeof PersonSelect>> = {}) =>
  render(<PersonSelect aria-label="Person" placeholder="Choose" {...props} />);

beforeEach(() => mockGetEmployees.mockReset().mockResolvedValue(page([ada, grace], 2)));

it('is a plain select of the active people while one page holds them all', async () => {
  renderSelect({ exclude: [2] });
  await screen.findByRole('option', { name: 'Ada Lovelace' });
  expect(optionsShown()).toEqual(['Choose', 'Ada Lovelace']);
  expect(screen.queryByLabelText(SEARCH)).not.toBeInTheDocument();
  expect(mockGetEmployees).toHaveBeenCalledWith({ search: undefined, isActive: 'true', page: 1, pageSize: 200 });
});

it('searches on the server when there are more, and keeps the person picked', async () => {
  mockGetEmployees.mockImplementation(async ({ search }) => (search ? page([grace], 1) : page([ada], 201)));
  const onSubmit = jest.fn((event: React.FormEvent) => event.preventDefault());
  render(
    <form onSubmit={onSubmit}>
      <PersonSelect aria-label="Person" placeholder="Choose" />
      <button>Save</button>
    </form>
  );
  const search = await screen.findByLabelText(SEARCH);
  await userEvent.selectOptions(screen.getByLabelText('Person'), 'Ada Lovelace');
  await userEvent.type(search, 'grace hopper{Enter}');

  await waitFor(() => expect(optionsShown()).toEqual(['Choose', 'Ada Lovelace', 'Grace Hopper']));
  expect(screen.getByLabelText('Person')).toHaveDisplayValue('Ada Lovelace');
  // One request for the whole word, not one per letter, and no form sent.
  expect(mockGetEmployees).toHaveBeenCalledTimes(2);
  expect(mockGetEmployees).toHaveBeenLastCalledWith(expect.objectContaining({ search: 'grace hopper' }));
  expect(onSubmit).not.toHaveBeenCalled();
});

it('offers the person already set even when the list does not hold them', async () => {
  renderSelect({ current: { id: 9, name: 'Gino Neri' }, defaultValue: 9 });
  await screen.findByRole('option', { name: 'Ada Lovelace' });
  expect(screen.getByLabelText('Person')).toHaveDisplayValue('Gino Neri');
});

it('lists inactive people too only when asked', async () => {
  renderSelect({ includeInactive: true });
  await waitFor(() => expect(mockGetEmployees).toHaveBeenCalledWith(expect.objectContaining({ isActive: undefined })));
});

it('says why the people could not be read, and tries again', async () => {
  mockGetEmployees.mockRejectedValueOnce(new Error('Refused'));
  renderSelect();
  expect(await screen.findByRole('alert')).toHaveTextContent('Refused');
  await userEvent.click(screen.getByRole('button', { name: 'Try Again' }));
  expect(await screen.findByRole('option', { name: 'Ada Lovelace' })).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});
