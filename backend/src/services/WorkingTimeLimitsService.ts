/**
 * The working-time limits that apply to a person: one resolver for every
 * place that enforces them.
 *
 * WHY THIS EXISTS. Manual assignments and swaps were checked by
 * `ComplianceEngine`, which resolved each limit through a chain — contract,
 * then preference, then the organization's policies, then system settings —
 * while auto-scheduling built its problem from constants: 8 h of rest for
 * everyone, and `COALESCE(..., 40)` / `COALESCE(..., 5)` for anyone without a
 * preference row. So an 11 h-rest contract got 9 h turnarounds from the
 * optimizer that `ComplianceEngine` then flagged (#838), and an organization
 * that applied the EU preset still got 8 h rest from every generated schedule
 * (#883). Two answers to "what is this person's limit" is one answer too many;
 * both now ask here.
 *
 * The layers, per field (see `resolveField` for the rule and why):
 *
 *   - An active GLOBAL `policies` row (`min_rest_hours`, `max_hours_week`,
 *     `max_consecutive_days`): the organization's own rule set, populated by
 *     hand or by applying a jurisdiction preset. When present it is a
 *     CEILING — the personal layers below may only tighten it.
 *   - The employment contract in force (`EmploymentContractService
 *     .resolveForPeriod`, most restrictive across the period), ahead of the
 *     preference because it is a deliberate, effective-dated limit a manager
 *     set. When it does not cover the whole period, what applies without it
 *     governs the remaining days and the tighter of the two is used.
 *   - `user_preferences` (weekly hours and consecutive days only; it has no
 *     rest column).
 *   - `system_settings` (`scheduling.*`, see `settingsRegistry`): a fallback
 *     used only when no policy value exists and no personal layer states one.
 *
 * The limit on average hours (`max_average_hours_week`) has one layer, the
 * policy: a contract caps each week, not an average. Every active policy holds,
 * because two with different periods have no strictest. For people whose
 * contract says they normally work at night, `max_average_hours_night` is one
 * more such limit.
 *
 * WHY THE CONTRACT SAYS WHO WORKS AT NIGHT. Told from the shifts, it would
 * change with the schedule being made: a shift would decide the limit it is
 * judged by.
 *
 * WHY BATCHED. The optimizer resolves a whole candidate pool at once and the
 * compliance check one person; four queries for either, rather than four per
 * person, is what lets both share the code.
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { policyValues } from '../schemas';
import type { AverageHoursLimit } from '../optimization/averageHours';
import { inClause } from '../utils/sql';
import { EmploymentContractService, type DatedLimits } from './EmploymentContractService';
import { PolicyService } from './PolicyService';
import { SETTINGS, readNumbers } from './settingsRegistry';

/** The limits every engine and check enforces for one person. */
export interface WorkingTimeLimits {
  /** Hard upper bound on consecutive working days. */
  maxConsecutiveDays: number;
  /** Hard lower bound on rest between two shifts, in hours. */
  minRestHoursBetweenShifts: number;
  /** Hard upper bound on hours worked in a rolling 7-day window. */
  maxHoursPerWeek: number;
  /** Hard upper bound on hours in one day. Only a contract states it; absent means no bound. */
  maxHoursPerDay?: number;
  /** Hard upper bounds on the average weekly hours. Only a policy states them; absent means no bound. */
  averageHours?: AverageHoursLimit[];
}

/** The limits every layer can state. */
type LayeredLimit = Exclude<keyof WorkingTimeLimits, 'maxHoursPerDay' | 'averageHours'>;

/**
 * Used when nothing more specific is configured. Conservative numbers — the
 * assumption is that being too strict is a recoverable UX problem; being too
 * lax is a labour-law problem.
 */
export const DEFAULT_WORKING_TIME_LIMITS: WorkingTimeLimits = {
  maxConsecutiveDays: Number(SETTINGS['scheduling.max_consecutive_days'].default),
  minRestHoursBetweenShifts: Number(SETTINGS['scheduling.min_hours_between_shifts'].default),
  maxHoursPerWeek: Number(SETTINGS['scheduling.max_hours_per_week'].default),
};

/** An average per day leaves out the weekly day of rest (Directive 2003/88/EC, Art. 16). */
const WORKING_DAYS_PER_WEEK = 6;

/** Which layer a limit comes from; `default` is the system setting or the built-in value. */
type LimitSource = 'policy' | 'contract' | 'person' | 'default';

interface ResolvedLimit {
  value: number;
  source: LimitSource;
}

export type ExplainedLimits = Record<LayeredLimit, ResolvedLimit>;

export interface ResolvedWorkingTime {
  /** Resolved limits for every requested user. */
  limits: Map<number, WorkingTimeLimits>;
  /** The same limits, each with the layer it comes from. */
  explained: Map<number, ExplainedLimits>;
  /**
   * The contracts read on the way, returned so a caller needing a contract's
   * OTHER limits (their dates, days off) does not read them a second time.
   */
  contracts: Map<number, DatedLimits[]>;
}

/**
 * The strictest of the active policies on one limit. A value saved before it
 * was checked reads as absent, and so does a key with no policy.
 */
const strictestPolicy = (key: LayeredLimit, values: Array<number | undefined> = []): number | undefined => {
  const usable = values.filter((value) => value !== undefined);
  if (usable.length === 0) return undefined;
  return DIRECTION[key] === 'cap' ? Math.min(...usable) : Math.max(...usable);
};

export class WorkingTimeLimitsService {
  constructor(private pool: Pool | PoolConnection) {}

  /**
   * Limits for each of `userIds` over `[startDate, endDate]`. A single day
   * (`startDate === endDate`) is what a one-shift compliance check asks.
   */
  async resolve(userIds: number[], startDate: string, endDate: string): Promise<ResolvedWorkingTime> {
    const ids = userIds.map((id) => Number(id)).filter(Number.isInteger);
    if (ids.length === 0) return { limits: new Map(), explained: new Map(), contracts: new Map() };

    // Ids are inlined only after being coerced to integers; an IN list cannot
    // be one bound parameter.
    const [prefRows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT user_id, max_hours_per_week, max_consecutive_days
         FROM user_preferences
        WHERE user_id IN (${inClause(ids)})`
    );
    const settings = await readNumbers(this.pool, 'scheduling');
    const policies = await new PolicyService(this.pool).getGlobalValues([
      'min_rest_hours',
      'max_hours_week',
      'max_consecutive_days',
      'max_average_hours_week',
      'max_average_hours_night',
    ]);
    const { limits: contractLimits, fullyCovered, contracts } = await new EmploymentContractService(
      this.pool
    ).resolveForPeriod(ids, startDate, endDate);

    const prefs = new Map(
      prefRows.map((r) => [
        Number(r.user_id),
        r as { max_hours_per_week?: number | null; max_consecutive_days?: number | null },
      ])
    );

    // The organization-wide layers, read once: the same for every person.
    const policy = {
      maxConsecutiveDays: strictestPolicy(
        'maxConsecutiveDays',
        policies.max_consecutive_days?.map((value) => policyValues.max_consecutive_days.safeParse(value).data?.days)
      ),
      minRestHoursBetweenShifts: strictestPolicy(
        'minRestHoursBetweenShifts',
        policies.min_rest_hours?.map((value) => policyValues.min_rest_hours.safeParse(value).data?.hours)
      ),
      maxHoursPerWeek: strictestPolicy(
        'maxHoursPerWeek',
        policies.max_hours_week?.map((value) => policyValues.max_hours_week.safeParse(value).data?.hours)
      ),
    };
    const averageHours = (policies.max_average_hours_week ?? []).flatMap(
      (value) => policyValues.max_average_hours_week.safeParse(value).data ?? []
    );
    const nightHours = (policies.max_average_hours_night ?? []).flatMap((value): AverageHoursLimit[] => {
      const { data } = policyValues.max_average_hours_night.safeParse(value);
      return data ? [{ hours: data.hours * WORKING_DAYS_PER_WEEK, weeks: data.weeks }] : [];
    });
    const fallback: WorkingTimeLimits = {
      maxConsecutiveDays: settings['scheduling.max_consecutive_days'],
      minRestHoursBetweenShifts: settings['scheduling.min_hours_between_shifts'],
      maxHoursPerWeek: settings['scheduling.max_hours_per_week'],
    };

    const limits = new Map<number, WorkingTimeLimits>();
    const explained = new Map<number, ExplainedLimits>();
    for (const id of ids) {
      const contract = contractLimits.get(id);
      const pref = prefs.get(id);
      const covered = fullyCovered.has(id);
      const field = (key: LayeredLimit, contractValue: Personal, prefValue: Personal) =>
        resolveField(DIRECTION[key], {
          contract: contractValue,
          preference: prefValue,
          policy: policy[key],
          fallback: fallback[key],
          contractCoversPeriod: covered,
        });
      const averages = contracts.get(id)?.some((c) => c.nightWork) ? [...averageHours, ...nightHours] : averageHours;
      const dailyCaps = (contracts.get(id) ?? []).flatMap((c) => c.maxHoursPerDay ?? []);
      const own: ExplainedLimits = {
        maxConsecutiveDays: field('maxConsecutiveDays', contract?.maxConsecutiveDays, pref?.max_consecutive_days),
        // user_preferences has no rest column.
        minRestHoursBetweenShifts: field('minRestHoursBetweenShifts', contract?.minHoursBetweenShifts, null),
        maxHoursPerWeek: field('maxHoursPerWeek', contract?.maxHoursPerWeek, pref?.max_hours_per_week),
      };
      explained.set(id, own);
      limits.set(id, {
        maxConsecutiveDays: own.maxConsecutiveDays.value,
        minRestHoursBetweenShifts: own.minRestHoursBetweenShifts.value,
        maxHoursPerWeek: own.maxHoursPerWeek.value,
        maxHoursPerDay: dailyCaps.length > 0 ? Math.min(...dailyCaps) : undefined,
        averageHours: averages.length > 0 ? averages : undefined,
      });
    }
    return { limits, explained, contracts };
  }
}

type Personal = number | null | undefined;

/** Which way each limit tightens: a cap by going down, a minimum rest by going up. */
const DIRECTION: Record<LayeredLimit, 'cap' | 'floor'> = {
  maxConsecutiveDays: 'cap',
  maxHoursPerWeek: 'cap',
  minRestHoursBetweenShifts: 'floor',
};

/** The stricter of the two; the first one on a tie. */
const tightest = (direction: 'cap' | 'floor', a: ResolvedLimit, b: ResolvedLimit): ResolvedLimit =>
  (direction === 'cap' ? b.value < a.value : b.value > a.value) ? b : a;

/**
 * One limit for one person.
 *
 * THE GLOBAL POLICY IS A LEGAL CEILING. When the organization states a value,
 * a contract or a preference may only TIGHTEN it (a lower cap, more rest),
 * never loosen it. They used to win outright, and that left #883 open for two
 * of its three limits: `user_preferences.max_hours_per_week` and
 * `max_consecutive_days` are `INT DEFAULT 40 / 5` and PreferencesService
 * writes 40/5 into every row it creates, so anyone with a preferences row —
 * the demo seed creates one for everyone — got 40 h and 5 days under a
 * 36 h / 4-day policy. A preference is the person's wish and a contract the
 * employer's terms; neither can waive a rule the organization adopted (often
 * a jurisdiction's, applied as a preset). Ignoring the preference row was
 * rejected: a stricter personal cap (someone asking for fewer hours) is
 * legitimate and is still honoured.
 *
 * THE CONTRACT AND THE PREFERENCE ARE ONE PERSONAL LAYER, contract first —
 * first match between them, and only then the ceiling on top. They were first
 * compared as separate layers (the tightest of policy, contract and
 * preference), which made the 40 h / 5-day defaults binding wherever a policy
 * existed: under the EU preset (48 h, 6 days) a 48 h / 6-day full-time
 * contract resolved to 40 h / 5, so applying a looser preset tightened
 * everyone. The contract is the deliberate, effective-dated limit; the
 * preference is consulted only where no contract states one.
 *
 * With no policy value, the personal layer stands, then the system setting or
 * default — fallbacks, not rules anyone adopted.
 *
 * WHEN THE CONTRACT DOES NOT COVER THE PERIOD, its value only governs part of
 * it. The rest of the period is governed by what applies without it, so the
 * tighter of the two is used for the whole period — the same conservative
 * choice EmploymentContractService already makes between two contracts
 * (see its module note). An 8 h-rest contract ending on the 15th used to set
 * the rest for the whole month, under an 11 h policy that governs the 20th.
 */
const resolveField = (
  direction: 'cap' | 'floor',
  layers: {
    contract: Personal;
    preference: Personal;
    policy: number | undefined;
    fallback: number;
    contractCoversPeriod: boolean;
  }
): ResolvedLimit => {
  // The contract and the preference are ONE personal layer, contract first:
  // the preference speaks only where no contract states the limit. Taking the
  // tightest of all three instead made the 40 h / 5 days every preferences
  // row carries binding over a contract that said otherwise — under the EU
  // preset, a 48 h contract resolved to 40 h, so applying a LOOSER policy
  // silently tightened everyone.
  const resolve = (contract: Personal): ResolvedLimit => {
    let personal: ResolvedLimit | undefined;
    if (contract != null) personal = { value: contract, source: 'contract' };
    else if (layers.preference != null) personal = { value: layers.preference, source: 'person' };

    if (layers.policy === undefined) return personal ?? { value: layers.fallback, source: 'default' };
    const policy: ResolvedLimit = { value: layers.policy, source: 'policy' };
    return personal ? tightest(direction, policy, personal) : policy;
  };
  const withContract = resolve(layers.contract);
  if (layers.contract == null || layers.contractCoversPeriod) return withContract;
  return tightest(direction, withContract, resolve(null));
};
