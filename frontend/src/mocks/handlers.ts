/**
 * MSW request handlers: the default HTTP responses unit tests render against.
 *
 * WHY INTERCEPT AT THE NETWORK LAYER RATHER THAN MOCKING THE SERVICE MODULES.
 * `jest.mock('../services/xService')` replaces the module, so the test exercises
 * neither the URL the service builds nor the response parsing in
 * `handleResponse` — the two places frontend/backend contract drift actually
 * shows up. Intercepting the request instead keeps the whole client path under
 * test and means a service that starts calling the wrong endpoint fails here
 * rather than passing against its own stub.
 *
 * It also avoids a failure mode this codebase hit for real: a module mock that
 * lists only the functions a test needs silently drops the module's other
 * exports, so a component calling a newly-added pure helper gets `undefined`
 * and throws for reasons unrelated to what is being tested.
 *
 * WHY THE HANDLERS ARE PERMISSIVE DEFAULTS. They return well-formed success
 * envelopes with plausible data so a page renders without each test restating
 * the whole API. A test that cares about a specific response overrides the one
 * handler it needs with `server.use(...)`; anything not overridden should be
 * background rather than a reason for the test to fail.
 *
 * The base URL is read from `REACT_APP_API_URL`, which `setupTests` pins to an
 * absolute value — Node's fetch rejects the relative `/api` the app uses at
 * runtime, so handlers must be registered against the same absolute base.
 *
 * @author Luca Ostinelli
 */

import { http, HttpResponse } from 'msw';

const apiUrl = process.env.REACT_APP_API_URL ?? 'http://localhost:3001/api/v1';

const ok = <T>(data: T) =>
  () => HttpResponse.json({ success: true, data });

export const defaultDashboardStats = {
  totalEmployees: 12,
  activeSchedules: 3,
  todayShifts: 7,
  monthlyHours: 1280,
  monthlyCost: 24600,
  monthlyCostByDepartment: [
    { departmentId: 1, departmentName: 'Ward', cost: 20600, target: 25000 },
    { departmentId: 2, departmentName: 'Laboratory', cost: 4000, target: 3000 },
    { departmentId: 3, departmentName: 'Archive', cost: 0, target: null },
  ],
  coverageRate: 92.0,
};

const defaultAttentionItems = {
  understaffedShifts: { count: 0, truncated: false, items: [] },
  pendingApprovalsAging: { count: 0, overDay: 0, overTwoDays: 0, overWeek: 0, items: [] },
};

export const handlers = [
  http.get(`${apiUrl}/dashboard/stats`, ok(defaultDashboardStats)),
  http.get(`${apiUrl}/dashboard/attention-items`, ok(defaultAttentionItems)),
  // Shaped as routes/auditLogs.ts answers (#942): the paginated envelope only
  // for page+pageSize, `{ total, items }` otherwise. A flat `[]` for both let
  // a caller that sent `?limit=` and expected an array pass its tests.
  http.get(`${apiUrl}/audit-logs`, ({ request }) => {
    const url = new URL(request.url);
    const page = url.searchParams.get('page');
    const pageSize = url.searchParams.get('pageSize');
    return page && pageSize
      ? HttpResponse.json({
          success: true,
          data: [],
          meta: { total: 0, page: Number(page), pageSize: Number(pageSize), pages: 0 },
        })
      : HttpResponse.json({ success: true, data: { total: 0, items: [] } });
  }),
  http.get(`${apiUrl}/settings/currency`, ok({ currency: 'EUR' })),
  http.get(`${apiUrl}/system/info`, ok({ mode: 'demo', passwordResetAvailable: true })),
  http.get(`${apiUrl}/auth/me`, ok({ id: 1, email: 'admin@demo.staffscheduler.local', role: 'admin' })),
  http.get(`${apiUrl}/employees`, ok([])),
  http.get(`${apiUrl}/schedules`, ok([])),
  http.get(`${apiUrl}/shifts`, ok([])),
  http.get(
    `${apiUrl}/shifts/staffing-suggestion`,
    ok({ suggestedMinStaff: 1, basedOnOccurrences: 0, lookbackWeeks: 12 })
  ),
  http.get(`${apiUrl}/notifications`, ok([])),
];
