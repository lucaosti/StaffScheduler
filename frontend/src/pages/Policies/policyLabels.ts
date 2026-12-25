/**
 * How a policy's scope, key and value are named, wherever a policy is shown.
 *
 * @author Luca Ostinelli
 */

import type { TFunction } from 'i18next';
import type { PolicyKey } from '@staff-scheduler/shared';
import type { Policy, PolicyScope } from '../../services/policyService';

export const SCOPE_LABEL_KEYS: Record<PolicyScope, string> = {
  global: 'policies.list.scopes.global',
  org_unit: 'policies.list.scopes.orgUnit',
  schedule: 'policies.list.scopes.schedule',
  shift_template: 'policies.list.scopes.shiftTemplate',
};

export const scopeLabel = (t: TFunction, { scopeType, scopeId, scopeName }: Policy): string =>
  t(SCOPE_LABEL_KEYS[scopeType]) + (scopeId === null ? '' : `: ${scopeName ?? scopeId}`);

/** A row saved before the keys were checked can have one without a name. */
export const policyKeyLabel = (t: TFunction, key: string): string => t(`policies.keys.${key}`, key);

/** The numbers each working-time policy takes, by unit. */
export const NUMBER_FIELDS: Partial<Record<PolicyKey, Array<'hours' | 'days' | 'weeks' | 'minutes'>>> = {
  min_rest_hours: ['hours'],
  max_hours_week: ['hours'],
  max_average_hours_week: ['hours', 'weeks'],
  max_average_hours_night: ['hours', 'weeks'],
  max_consecutive_days: ['days'],
  required_break: ['hours', 'minutes'],
};
