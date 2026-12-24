/**
 * Tests for SystemSection (Settings → System tab, admin only).
 *
 * @author Luca Ostinelli
 */

import { fireEvent, screen, waitFor } from '@testing-library/react';
import { render } from '../../test-utils/renderWithClient';
import userEvent from '@testing-library/user-event';
import { useFormatCurrency } from '../../hooks/useSystemSettings';
import SystemSection from './SystemSection';

let stored: string;
const mockGetCurrency = jest.fn();
const mockUpdateCurrency = jest.fn();
jest.mock('../../services/settingsService', () => ({
  getCurrency: () => mockGetCurrency(),
  updateCurrency: (currency: string) => mockUpdateCurrency(currency),
}));

const Amount = () => <output>{useFormatCurrency()(1234.5)}</output>;

describe('<SystemSection />', () => {
  beforeEach(() => {
    stored = 'USD';
    mockGetCurrency.mockImplementation(async () => ({ success: true, data: { currency: stored } }));
    mockUpdateCurrency.mockImplementation(async (currency: string) => {
      stored = currency;
      return { success: true, data: { currency } };
    });
  });

  it('shows the stored currency', async () => {
    render(<SystemSection />);
    expect(await screen.findByLabelText('Currency')).toHaveValue('USD');
  });

  it('changes the currency of the amounts on screen', async () => {
    render(<><SystemSection /><Amount /></>);
    expect(await screen.findByText('$1,234.50')).toBeInTheDocument();

    await userEvent.selectOptions(await screen.findByLabelText('Currency'), 'GBP');
    await userEvent.click(screen.getByRole('button', { name: /save system settings/i }));

    expect(mockUpdateCurrency).toHaveBeenCalledWith('GBP');
    expect(await screen.findByText('£1,234.50')).toBeInTheDocument();
    expect(screen.getByText(/system settings saved successfully/i)).toBeInTheDocument();
  });

  it('keeps a choice that is not saved when the server value changes, and follows it once saved', async () => {
    render(<><SystemSection /><Amount /></>);
    const currency = await screen.findByLabelText('Currency');
    const changeOnServer = (value: string) => {
      stored = value;
      fireEvent(window, new Event('visibilitychange'));
    };

    await userEvent.selectOptions(currency, 'GBP');
    changeOnServer('EUR');
    expect(await screen.findByText('€1,234.50')).toBeInTheDocument();
    expect(currency).toHaveValue('GBP');

    await userEvent.click(screen.getByRole('button', { name: /save system settings/i }));
    expect(await screen.findByText('£1,234.50')).toBeInTheDocument();
    changeOnServer('EUR');
    await waitFor(() => expect(currency).toHaveValue('EUR'));
  });

  it('shows no currency on an amount while it is unknown', () => {

    mockGetCurrency.mockReturnValue(new Promise(() => {}));
    render(<Amount />);
    expect(screen.getByText('1,234.50')).toBeInTheDocument();
  });

  it('shows the error when the setting cannot be read', async () => {
    mockGetCurrency.mockRejectedValue(new Error('offline'));
    render(<SystemSection />);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByLabelText('Currency')).not.toBeInTheDocument();
  });

  it('shows the reason when the save fails', async () => {
    mockUpdateCurrency.mockRejectedValue(new Error('Permission denied'));
    render(<SystemSection />);
    await userEvent.click(await screen.findByRole('button', { name: /save system settings/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Permission denied');
  });
});
