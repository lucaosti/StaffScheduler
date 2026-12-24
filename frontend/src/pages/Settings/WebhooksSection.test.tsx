/**
 * Settings → Webhooks (#886).
 *
 * @author Luca Ostinelli
 */

import { render, screen, waitFor, within } from '../../test-utils/renderWithClient';
import userEvent from '@testing-library/user-event';
import WebhooksSection from './WebhooksSection';

const ok = <T,>(data: T) => Promise.resolve({ success: true as const, data });

const listWebhooks = jest.fn();
const createWebhook = jest.fn();
const updateWebhook = jest.fn();
const deleteWebhook = jest.fn();
const listWebhookDeliveries = jest.fn();
jest.mock('../../services/webhookService', () => ({
  listWebhooks: () => listWebhooks(),
  createWebhook: (body: unknown) => createWebhook(body),
  updateWebhook: (...a: unknown[]) => updateWebhook(...a),
  deleteWebhook: (id: unknown) => deleteWebhook(id),
  listWebhookDeliveries: (id: unknown) => listWebhookDeliveries(id),
}));

const URL = 'https://example.com/hook';
const webhook = { id: 4, url: URL, eventTypes: ['schedule.published'], isActive: true, createdAt: '2026-05-01T10:00:00Z' };

beforeEach(() => {
  jest.clearAllMocks();
  listWebhooks.mockImplementation(() => ok([webhook]));
  createWebhook.mockImplementation(() => ok({ ...webhook, secret: 'raw-secret' }));
  updateWebhook.mockImplementation(() => ok(webhook));
  deleteWebhook.mockImplementation(() => ok(undefined));
  listWebhookDeliveries.mockImplementation(() => ok([]));
});

const openForm = async (button: string, title: string) => {
  render(<WebhooksSection />);
  await screen.findByRole('cell', { name: URL });
  await userEvent.click(screen.getByRole('button', { name: button }));
  return within(screen.getByRole('dialog', { name: title }));
};

describe('<WebhooksSection />', () => {
  it('adds a webhook and shows its secret', async () => {
    const form = await openForm('Add webhook', 'Add webhook');
    await userEvent.type(form.getByLabelText('Address (URL)'), URL);
    await userEvent.click(form.getByLabelText('Schedule published'));
    await userEvent.click(form.getByLabelText('Approval decided'));
    await userEvent.click(form.getByRole('button', { name: 'Save' }));

    expect(await screen.findByLabelText(/Signing secret/)).toHaveValue('raw-secret');
    expect(createWebhook).toHaveBeenCalledWith({ url: URL, eventTypes: ['schedule.published', 'approval.decided'] });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('sends nothing without a valid address and an event', async () => {
    const form = await openForm('Add webhook', 'Add webhook');
    await userEvent.type(form.getByLabelText('Address (URL)'), 'not an address');
    await userEvent.click(form.getByRole('button', { name: 'Save' }));
    expect(await form.findByText('Choose at least one event.')).toBeInTheDocument();
    expect(form.getByLabelText('Address (URL)')).toHaveClass('is-invalid');
    expect(createWebhook).not.toHaveBeenCalled();
  });

  it('turns a webhook off from its present values', async () => {
    const form = await openForm('Edit', 'Edit webhook');
    expect(form.getByLabelText('Schedule published')).toBeChecked();
    await userEvent.click(form.getByLabelText('Send events to this address'));
    await userEvent.click(form.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(updateWebhook).toHaveBeenCalledWith(4, { url: URL, eventTypes: ['schedule.published'], isActive: false })
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('keeps the form open and says why when the server refuses', async () => {
    updateWebhook.mockRejectedValue(new Error('Webhook subscription not found'));
    const form = await openForm('Edit', 'Edit webhook');
    await userEvent.click(form.getByRole('button', { name: 'Save' }));
    expect(await form.findByText('Webhook subscription not found')).toBeInTheDocument();
  });

  it('deletes a webhook only after a confirmation', async () => {
    const dialog = await openForm('Delete', 'Delete webhook');
    expect(deleteWebhook).not.toHaveBeenCalled();
    await userEvent.click(dialog.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(deleteWebhook).toHaveBeenCalledWith(4));
  });

  it('shows what was delivered and why a delivery failed', async () => {
    const delivery = { id: 1, eventType: 'schedule.published', status: 'sent', attempts: 1, responseStatus: 204, lastError: null, createdAt: '2026-05-01T10:00:00Z' };
    listWebhookDeliveries.mockImplementation(() =>
      ok([delivery, { ...delivery, id: 2, status: 'failed', attempts: 6, responseStatus: 503, lastError: 'Webhook endpoint responded 503' }])
    );
    render(<WebhooksSection />);
    await userEvent.click(await screen.findByRole('button', { name: 'Deliveries' }));

    const log = within(screen.getByRole('region', { name: 'Deliveries' }));
    expect(await log.findByRole('row', { name: /Delivered 1 204/ })).toBeInTheDocument();
    expect(log.getByRole('row', { name: /Failed 6 Webhook endpoint responded 503/ })).toBeInTheDocument();
    expect(listWebhookDeliveries).toHaveBeenCalledWith(4);
  });

  it('says so when there is no webhook', async () => {
    listWebhooks.mockImplementation(() => ok([]));
    render(<WebhooksSection />);
    expect(await screen.findByText('No webhook yet.')).toBeInTheDocument();
  });
});
