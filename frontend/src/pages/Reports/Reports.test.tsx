import { screen, waitFor, within } from '@testing-library/react';
import { render } from '../../test-utils/renderWithClient';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { server } from '../../mocks/server';
import Reports from './Reports';

const API_URL = process.env.REACT_APP_API_URL ?? 'http://localhost:3001/api/v1';

beforeAll(() => server.listen({ onUnhandledRequest: 'bypass' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const reply = (path: string, data: unknown) =>
  http.get(`${API_URL}${path}`, () => HttpResponse.json({ success: true, data }));

// Every section reads on its own, so a test sets only what it is about.
beforeEach(() =>
  server.use(
    ...['/reports/hours-worked', '/reports/cost-by-department', '/reports/attendance-anomalies',
      '/reports/compliance-violations-trend', '/schedules', '/departments'].map((path) => reply(path, []))
  )
);

describe('<Reports />', () => {
  it('lists the unusual punches, with the person and the minutes', async () => {
    const punch = { attendanceRecordId: 4, userId: 1, fullName: 'Ada Lovelace', clockIn: '2026-07-10T09:25:00', clockOut: null };
    server.use(
      reply('/reports/attendance-anomalies', [
        { ...punch, type: 'late_clock_in', minutes: 25 },
        { ...punch, type: 'missing_clock_out', minutes: null },
      ])
    );
    render(<Reports />);
    const section = within(screen.getByRole('region', { name: 'Unusual punches' }));
    const late = await section.findByRole('row', { name: /Late clock-in/ });
    expect(late).toHaveTextContent('Ada Lovelace');
    expect(within(late).getByRole('cell', { name: '25' })).toBeInTheDocument();
    expect(late).toHaveTextContent('09:25');
    expect(section.getByRole('row', { name: /No clock-out after the end/ })).toBeInTheDocument();
    expect(section.getByText(/more than the minutes the organization allows/)).toBeInTheDocument();
  });

  it('adds up each broken rule in the chart and keeps the days in the table', async () => {
    server.use(
      reply('/reports/compliance-violations-trend', [
        { date: '2026-07-10', code: 'MIN_REST_HOURS', count: 2 },
        { date: '2026-07-11', code: 'MIN_REST_HOURS', count: 3 },
        { date: '2026-07-11', code: 'NEW_RULE', count: 1 },
      ])
    );
    render(<Reports />);
    const section = within(screen.getByRole('region', { name: 'Broken working-time rules' }));
    const chart = await section.findByRole('group', { name: /Broken rules in these dates/ });
    expect(within(chart).getByText('5')).toBeInTheDocument();
    expect(section.getAllByRole('row')).toHaveLength(4);
    // A rule without a name yet shows its code.
    expect(section.getByRole('cell', { name: 'NEW_RULE' })).toBeInTheDocument();
  });

  it('asks for the skills of a department only once one is chosen', async () => {
    let asked = '';
    server.use(
      reply('/departments', [{ id: 7, name: 'Emergency' }]),
      http.get(`${API_URL}/skill-gap`, ({ request }) => {
        asked = new URL(request.url).search;
        return HttpResponse.json({
          success: true,
          data: { entries: [{ skillId: 3, skillName: 'Triage', demand: 9, supply: 2, gap: 7 }] },
        });
      })
    );
    render(<Reports />);
    const section = within(screen.getByRole('region', { name: 'Skills needed and available' }));
    await section.findByRole('option', { name: 'Emergency' });
    expect(asked).toBe('');
    await userEvent.selectOptions(section.getByLabelText('Department'), 'Emergency');

    expect(await section.findByRole('row', { name: 'Triage 9 2 7' })).toBeInTheDocument();
    expect(asked).toMatch(/departmentId=7&start=\d{4}-\d\d-01&end=/);
  });

  it('offers the schedules of one department at a time when there are many (#1351)', async () => {
    const asked: string[] = [];
    server.use(
      reply('/departments', Array.from({ length: 21 }, (_, i) => ({ id: i + 1, name: `Ward ${i + 1}` }))),
      http.get(`${API_URL}/schedules`, ({ request }) => {
        asked.push(new URL(request.url).search);
        return HttpResponse.json({ success: true, data: [{ id: 4, name: 'May' }] });
      })
    );
    render(<Reports />);
    const department = await screen.findByLabelText('Filter by department');
    const schedule = screen.getByLabelText('Select schedule for fairness report');
    expect(schedule).toBeDisabled();
    expect(asked).toEqual([]);

    await userEvent.selectOptions(department, 'Ward 7');
    expect(await within(schedule).findByRole('option', { name: 'May' })).toBeInTheDocument();
    expect(asked).toEqual(['?departmentId=7']);
  });

  it('says so when the schedules are refused', async () => {
    server.use(
      http.get(`${API_URL}/schedules`, () =>
        HttpResponse.json({ success: false, error: { code: 'FORBIDDEN', message: 'Not allowed' } }, { status: 403 })
      )
    );
    render(<Reports />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Not allowed');
  });

  it('says which section could not be read, and leaves the others', async () => {
    server.use(
      http.get(`${API_URL}/reports/attendance-anomalies`, () =>
        HttpResponse.json({ success: false, error: { code: 'FORBIDDEN', message: 'Not allowed' } }, { status: 403 })
      )
    );
    render(<Reports />);
    const section = within(screen.getByRole('region', { name: 'Unusual punches' }));
    expect(await section.findByRole('alert')).toHaveTextContent('Not allowed');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('renders the populated tables on success', async () => {
    server.use(
      http.get(`${API_URL}/reports/hours-worked`, () =>
        HttpResponse.json({
          success: true,
          data: [{ userId: 1, fullName: 'Ada Lovelace', hours: 38.5 }],
        })
      ),
      http.get(`${API_URL}/reports/cost-by-department`, () =>
        HttpResponse.json({
          success: true,
          data: [
            { departmentId: 7, departmentName: 'Emergency', hours: 200, cost: 5000, withoutRate: 3 },
          ],
        })
      )
    );

    render(<Reports />);
    // By role: each name now appears twice, once in the chart and once in the
    // table, which is the intended pairing rather than a duplicate.
    expect(await screen.findByRole('cell', { name: 'Ada Lovelace' })).toBeInTheDocument();
    expect(screen.getByRole('row', { name: /^Emergency 200\.0 .* 3$/ })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'People without a rate' })).toBeInTheDocument();
    expect(screen.getByText('Scheduled hours by user')).toBeInTheDocument();
    expect(screen.getAllByRole('columnheader', { name: 'Scheduled hours' })).toHaveLength(2);
    expect(screen.getByText(/Total:/i)).toBeInTheDocument();

    // The table is the accessible view of the numbers; the chart is the
    // ranking. Neither replaces the other, which is why both are asserted
    // against the same fixture rather than in separate tests that could drift.
    expect(screen.getByRole('group', { name: /scheduled hours per person/i })).toBeInTheDocument();
    expect(
      screen.getByRole('group', { name: /labour cost per department/i })
    ).toBeInTheDocument();
  });

  it('draws no chart when a report is empty', async () => {
    server.use(
      http.get(`${API_URL}/reports/hours-worked`, () =>
        HttpResponse.json({ success: true, data: [] })
      ),
      http.get(`${API_URL}/reports/cost-by-department`, () =>
        HttpResponse.json({ success: true, data: [] })
      )
    );

    render(<Reports />);
    await screen.findAllByText(/no data for this range/i);
    // An empty chart frame reads as a load that failed rather than as an
    // absence of data; the "no data" row in the table says it properly.
    expect(
      screen.queryByRole('group', { name: /scheduled hours per person/i })
    ).not.toBeInTheDocument();
  });

  it('renders the "no data" rows when the API returns empty arrays', async () => {
    server.use(
      http.get(`${API_URL}/reports/hours-worked`, () =>
        HttpResponse.json({ success: true, data: [] })
      ),
      http.get(`${API_URL}/reports/cost-by-department`, () =>
        HttpResponse.json({ success: true, data: [] })
      )
    );
    render(<Reports />);
    await waitFor(() =>
      expect(screen.getAllByText(/no data for this range/i).length).toBeGreaterThanOrEqual(1)
    );
  });

  it('shows an error banner when the API request rejects', async () => {
    server.use(
      http.get(`${API_URL}/reports/hours-worked`, () => HttpResponse.error())
    );
    render(<Reports />);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });

  it('refetches when the date range changes', async () => {
    let calls = 0;
    server.use(
      http.get(`${API_URL}/reports/hours-worked`, () => {
        calls += 1;
        return HttpResponse.json({ success: true, data: [] });
      }),
      http.get(`${API_URL}/reports/cost-by-department`, () =>
        HttpResponse.json({ success: true, data: [] })
      )
    );
    render(<Reports />);
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(1));
    const firstCalls = calls;
    const startInput = screen.getByLabelText(/from/i) as HTMLInputElement;
    await userEvent.clear(startInput);
    await userEvent.type(startInput, '2024-01-01');
    await waitFor(() => expect(calls).toBeGreaterThan(firstCalls));
  });
});
