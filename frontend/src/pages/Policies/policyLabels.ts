/**
 * How a policy's scope and value are named, in the form and in the list.
 *
 * @author Luca Ostinelli
 */

import type { PolicyKey } from '@staff-scheduler/shared';
import type { PolicyScope } from '../../services/policyService';

export const SCOPE_LABEL_KEYS: Record<PolicyScope, string> = {
  global: 'policies.list.scopes.global',
  org_unit: 'policies.list.scopes.orgUnit',
  schedule: 'policies.list.scopes.schedule',
  shift_template: 'policies.list.scopes.shiftTemplate',
};

/** The number each working-time policy takes, and its unit. */
export const NUMBER_FIELDS: Partial<Record<PolicyKey, 'hours' | 'days'>> = {
  min_rest_hours: 'hours',
  max_hours_week: 'hours',
  max_consecutive_days: 'days',
};
