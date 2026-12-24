import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import PushClickNavigation from './PushClickNavigation';

const Path = () => <p>{useLocation().pathname}</p>;
const renderApp = () =>
  render(
    <MemoryRouter initialEntries={['/dashboard']}>
      <PushClickNavigation />
      <Path />
    </MemoryRouter>
  );

describe('PushClickNavigation (#854)', () => {
  let serviceWorker: EventTarget;
  const receive = (data: unknown) =>
    act(() => {
      serviceWorker.dispatchEvent(new MessageEvent('message', { data }));
    });

  beforeEach(() => {
    serviceWorker = new EventTarget();
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: serviceWorker });
  });
  afterEach(() => {
    delete (navigator as unknown as Record<string, unknown>).serviceWorker;
  });

  it('opens the page of the notification that was clicked', () => {
    renderApp();
    receive({ type: 'notification-click', link: '/my-shifts' });
    expect(screen.getByText('/my-shifts')).toBeInTheDocument();
  });

  it('ignores any other message', () => {
    renderApp();
    receive({ type: 'something-else', link: '/my-shifts' });
    receive(null);
    expect(screen.getByText('/dashboard')).toBeInTheDocument();
  });

  it('renders where the browser has no service workers', () => {
    delete (navigator as unknown as Record<string, unknown>).serviceWorker;
    renderApp();
    expect(screen.getByText('/dashboard')).toBeInTheDocument();
  });
});
