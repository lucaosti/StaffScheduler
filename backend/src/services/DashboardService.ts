/**
 * Dashboard aggregates: the summary counters and the attention shortlist.
 *
 * WHY THIS EXISTS. These queries lived in `routes/dashboard.ts`, which was the
 * only router in the codebase owning SQL — 380 of its 456 lines were statements
 * and result shaping, and it had rebuilt a private `queryOne`/`queryAll` pair to
 * run them. Nothing here is HTTP-shaped, so nothing here needed an Express app
 * to be exercised; it simply had nowhere else to live. The route now does what
 * every other route does: validate, call one method, return JSON.
 *
 * Authorization is decided by the caller and passed in, not read from a request
 * here: `canSeeCost` and the visible org-unit scope are the two facts these
 * aggregates need, and taking them as arguments keeps the permission decision
 * where the middleware already made it.
 *
 * @author Luca Ostinelli
 */

import { Pool, RowDataPacket } from 'mysql2/promise';
import { ACTIVE_ASSIGNMENT, SHIFT_HOURS_SQL, WORKED_ASSIGNMENT } from '../utils/sql';
import { DateUtils } from '../utils';
import { PendingApprovalService } from './PendingApprovalService';
import { memberCondition, unitCondition, visibleSchedule } from './access/AccessPolicy';

/**
 * Sargable month window: [first day of current month, first day of next month).
 * Keeps idx_date usable, unlike MONTH(...)/YEAR(...) predicates.
 */
const MONTH_WINDOW = `s.date >= DATE_FORMAT(CURDATE(), '%Y-%m-01')
        AND s.date < DATE_FORMAT(CURDATE() + INTERVAL 1 MONTH, '%Y-%m-01')`;

/** The first day of the current month, as a DATE. */
const MONTH_START = "CAST(DATE_FORMAT(CURDATE(), '%Y-%m-01') AS DATE)";

/**
 * How far ahead an understaffed shift is worth flagging — long enough to act on
 * (swap it, post it to the open board, escalate it) before it happens, short
 * enough that the list stays a short, actionable read.
 */
const ATTENTION_WINDOW_DAYS = 14;

/**
 * Cap on the item lists inside the attention shortlist — this is a glance, not
 * a report; /api/reports and /api/shifts are where the full picture lives.
 */
const MAX_ATTENTION_ITEMS = 20;

const AGE_BUCKET_HOURS = { day: 24, twoDays: 48, week: 24 * 7 } as const;

export interface DepartmentCost {
  departmentId: number;
  departmentName: string;
  cost: number;
  /** The share of the cost plans that falls in the month; null without a plan. */
  target: number | null;
}

export interface DashboardStats {
  totalEmployees: number;
  activeSchedules: number;
  todayShifts: number;
  monthlyHours: number;
  /** Null for callers without `report.read`: it derives from hourly rates. */
  monthlyCost: number | null;
  /** Null under the same gate. Departments with neither a cost nor a plan are left out. */
  monthlyCostByDepartment: DepartmentCost[] | null;
  coverageRate: number;
}

export interface AttentionItems {
  understaffedShifts: {
    count: number;
    truncated: boolean;
    items: Array<{
      id: number;
      date: string;
      startTime: string;
      endTime: string;
      departmentName: string;
      assignedStaff: number;
      minStaff: number;
    }>;
  };
  pendingApprovalsAging: {
    count: number;
    overDay: number;
    overTwoDays: number;
    overWeek: number;
    items: Array<{ id: number; changeType: string; createdAt: string; ageHours: number }>;
  };
}

export class DashboardService {
  constructor(private pool: Pool) {}

  private async rows<T>(sql: string, params: number[]): Promise<T[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(sql, params);
    return rows as T[];
  }

  private async one<T>(sql: string, params: number[]): Promise<T | null> {
    const rows = await this.rows<T>(sql, params);
    return rows.length > 0 ? rows[0] : null;
  }

  /**
   * The summary counters over `orgUnitIds` (absent = the whole organization).
   *
   * `canSeeCost` gates the two money figures: labor cost derives from hourly
   * rates, and the plan target is the other half of the same comparison, so
   * they carry one gate between them and are reported as null — not zero —
   * when it is closed. A zero would be a claim about the data rather than
   * about what this caller may see. Drafts count only in `draftUnitIds`
   * (AccessPolicy.draftUnits; absent = all).
   */
  async getStats(canSeeCost: boolean, orgUnitIds?: number[], draftUnitIds?: number[]): Promise<DashboardStats> {
    const member = memberCondition('id', orgUnitIds);
    const units = unitCondition('org_unit_id', orgUnitIds);
    const inUnits = (column: string) =>
      units ? ` AND ${column} IN (SELECT id FROM departments WHERE ${units.sql})` : '';
    const shown = visibleSchedule(draftUnitIds) + inUnits('s.department_id');
    const params = units?.params ?? [];

    // Every active user is schedulable staff, so the headcount is the count of
    // active users.
    const totalEmployeesQuery = `SELECT COUNT(*) as count FROM users WHERE is_active = TRUE${member ? ` AND ${member.sql}` : ''}`;

    const activeSchedulesQuery =
      `SELECT COUNT(*) as count FROM schedules WHERE status = 'published'${inUnits('department_id')}`;

    const todayShiftsQuery = `
        SELECT COUNT(*) as count
        FROM shifts s
        WHERE s.date = CURDATE() AND s.status IN ('open', 'assigned', 'confirmed') AND ${shown}
      `;

    const monthlyHoursQuery = `
        SELECT COALESCE(SUM(${SHIFT_HOURS_SQL}), 0) as total_hours
        FROM shift_assignments sa
        JOIN shifts s ON sa.shift_id = s.id
        WHERE ${MONTH_WINDOW}
          AND ${shown}
          AND ${WORKED_ASSIGNMENT}
      `;

    // One row per department with a cost or a plan. A plan counts by the share
    // of its days that falls in this month.
    const costByDepartmentQuery = `
        SELECT d.id, d.name, COALESCE(worked.amount, 0) as cost, planned.amount as target
        FROM departments d
        LEFT JOIN (
          SELECT s.department_id, SUM(${SHIFT_HOURS_SQL} * u.hourly_rate) as amount
          FROM shift_assignments sa
          JOIN shifts s ON sa.shift_id = s.id
          JOIN users u ON sa.user_id = u.id
          WHERE ${MONTH_WINDOW}
            AND ${visibleSchedule(draftUnitIds)}
            AND ${WORKED_ASSIGNMENT}
          GROUP BY s.department_id
        ) worked ON worked.department_id = d.id
        LEFT JOIN (
          SELECT department_id,
                 SUM(target_amount
                   * (DATEDIFF(LEAST(end_date, LAST_DAY(CURDATE())), GREATEST(start_date, ${MONTH_START})) + 1)
                   / (DATEDIFF(end_date, start_date) + 1)) as amount
          FROM cost_plans
          WHERE start_date <= LAST_DAY(CURDATE()) AND end_date >= ${MONTH_START}
          GROUP BY department_id
        ) planned ON planned.department_id = d.id
        WHERE (worked.department_id IS NOT NULL OR planned.department_id IS NOT NULL)${inUnits('d.id')}
        ORDER BY d.name
      `;

    // Covered means staffed to the minimum of the shift. A cancelled shift needs nobody.
    const coverageQuery = `
        SELECT
          COUNT(*) as total_shifts,
          COUNT(CASE WHEN (
            SELECT COUNT(*) FROM shift_assignments sa WHERE sa.shift_id = s.id AND ${ACTIVE_ASSIGNMENT}
          ) >= s.min_staff THEN 1 END) as covered_shifts
        FROM shifts s
        WHERE ${MONTH_WINDOW}
          AND ${shown}
          AND s.status <> 'cancelled'
      `;

    // The aggregates are independent, so run them concurrently.
    const [
      totalEmployees,
      activeSchedules,
      todayShifts,
      monthlyHoursResult,
      costRows,
      coverageResult,
    ] = await Promise.all([
      this.one<{ count: number }>(totalEmployeesQuery, params),
      this.one<{ count: number }>(activeSchedulesQuery, params),
      this.one<{ count: number }>(todayShiftsQuery, params),
      this.one<{ total_hours: number }>(monthlyHoursQuery, params),
      canSeeCost
        ? this.rows<{ id: number; name: string; cost: string; target: string | null }>(costByDepartmentQuery, params)
        : null,
      this.one<{ total_shifts: number; covered_shifts: number }>(coverageQuery, params),
    ]);

    const ratio = (part: number, whole: number) => (whole > 0 ? (part / whole) * 100 : 0);
    const round = (value: number, places: number) => {
      const factor = 10 ** places;
      return Math.round(value * factor) / factor;
    };

    return {
      totalEmployees: totalEmployees?.count || 0,
      activeSchedules: activeSchedules?.count || 0,
      todayShifts: todayShifts?.count || 0,
      monthlyHours: Math.round(monthlyHoursResult?.total_hours || 0),
      monthlyCost: costRows && round(costRows.reduce((sum, row) => sum + Number(row.cost), 0), 2),
      monthlyCostByDepartment:
        costRows?.map((row) => ({
          departmentId: row.id,
          departmentName: row.name,
          cost: round(Number(row.cost), 2),
          target: row.target === null ? null : round(Number(row.target), 2),
        })) ?? null,
      coverageRate: round(
        ratio(coverageResult?.covered_shifts ?? 0, coverageResult?.total_shifts ?? 0),
        1
      ),
    };
  }

  /**
   * Understaffed shifts coming up, and this caller's own pending approvals
   * sorted by how long they have been waiting. Both are a SHORTLIST, not a
   * report — capped, and pointing at the endpoint that has the whole picture
   * rather than trying to be it.
   *
   * `orgUnitIds` bounds the shifts as it bounds the counters above.
   *
   * Pending-approval aging needs no separate scoping:
   * `PendingApprovalService.listForUser` already answers "what may this person
   * decide", which is exactly the right set here.
   */
  async getAttentionItems(userId: number, orgUnitIds?: number[], draftUnitIds?: number[]): Promise<AttentionItems> {
    const units = unitCondition('d.org_unit_id', orgUnitIds);
    const understaffedRows = await this.rows<{
      id: number;
      date: string;
      start_time: string;
      end_time: string;
      min_staff: number;
      assigned_staff: number;
      department_name: string;
    }>(
      `SELECT s.id, s.date, s.start_time, s.end_time, s.min_staff,
              d.name AS department_name,
              COUNT(DISTINCT sa.id) AS assigned_staff
         FROM shifts s
         JOIN departments d ON d.id = s.department_id
         LEFT JOIN shift_assignments sa
           ON sa.shift_id = s.id AND ${ACTIVE_ASSIGNMENT}
        WHERE s.date >= CURDATE()
          AND s.date <= DATE_ADD(CURDATE(), INTERVAL ${ATTENTION_WINDOW_DAYS} DAY)
          AND s.status IN ('open', 'assigned', 'confirmed')
          AND ${visibleSchedule(draftUnitIds)}${units ? ` AND ${units.sql}` : ''}
        GROUP BY s.id, s.date, s.start_time, s.end_time, s.min_staff, d.name
       HAVING assigned_staff < s.min_staff
        ORDER BY s.date ASC, s.start_time ASC
        LIMIT ${MAX_ATTENTION_ITEMS + 1}`,
      units?.params ?? []
    );

    const pending = await new PendingApprovalService(this.pool).listForUser(userId, 'pending');
    const now = Date.now();
    const ageHours = (createdAt: string) => (now - new Date(createdAt).getTime()) / (1000 * 60 * 60);
    const oldestFirst = [...pending].sort(
      (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    );

    return {
      understaffedShifts: {
        count: understaffedRows.length,
        truncated: understaffedRows.length > MAX_ATTENTION_ITEMS,
        items: understaffedRows.slice(0, MAX_ATTENTION_ITEMS).map((row) => ({
          id: row.id,
          date: DateUtils.toDateString(row.date),
          startTime: row.start_time,
          endTime: row.end_time,
          departmentName: row.department_name,
          assignedStaff: row.assigned_staff,
          minStaff: row.min_staff,
        })),
      },
      pendingApprovalsAging: {
        count: pending.length,
        overDay: pending.filter((p) => ageHours(p.createdAt) >= AGE_BUCKET_HOURS.day).length,
        overTwoDays: pending.filter((p) => ageHours(p.createdAt) >= AGE_BUCKET_HOURS.twoDays).length,
        overWeek: pending.filter((p) => ageHours(p.createdAt) >= AGE_BUCKET_HOURS.week).length,
        items: oldestFirst.slice(0, MAX_ATTENTION_ITEMS).map((p) => ({
          id: p.id,
          changeType: p.changeType,
          createdAt: p.createdAt,
          ageHours: Math.round(ageHours(p.createdAt)),
        })),
      },
    };
  }
}
