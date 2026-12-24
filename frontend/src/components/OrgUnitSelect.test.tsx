import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { render } from '../test-utils/renderWithClient';
import { getTree, listUnits } from '../services/orgService';
import OrgUnitSelect from './OrgUnitSelect';

jest.mock('../services/orgService', () => ({ __esModule: true, listUnits: jest.fn(), getTree: jest.fn() }));

const ok = <T,>(data: T) => Promise.resolve({ success: true as const, data });

beforeEach(() => {
  (getTree as jest.Mock).mockImplementation(() => ok([]));
});

it('reports the chosen unit by id', async () => {
  (listUnits as jest.Mock).mockImplementation(() => ok([{ id: 4, name: 'Clinic', isActive: true }]));
  const onChange = jest.fn();
  render(<OrgUnitSelect value={undefined} onChange={onChange} />);
  await screen.findByRole('option', { name: 'Clinic' });
  await userEvent.selectOptions(screen.getByLabelText('Org unit'), 'Clinic');
  expect(onChange).toHaveBeenCalledWith(4);
});

it('says where to create a unit when there is none, as on a new installation', async () => {
  (listUnits as jest.Mock).mockImplementation(() => ok([]));
  render(<OrgUnitSelect value={undefined} onChange={jest.fn()} />);
  expect(await screen.findByText(/create one on the Organization page/)).toBeInTheDocument();
});

it('shows why the units could not be loaded', async () => {
  (listUnits as jest.Mock).mockImplementation(() => Promise.reject(new Error('Forbidden')));
  render(<OrgUnitSelect value={undefined} onChange={jest.fn()} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Forbidden');
});
