/**
 * The installation's rules about employee fields, and their enforcement.
 *
 * WHY THIS IS NOT A ZOD SCHEMA. The shared Zod schemas are the PUBLISHED
 * CONTRACT: they generate the OpenAPI document and the typed client, so what
 * they say is true of the API for everyone. A field policy is per-deployment
 * CONFIGURATION — one deployment requiring a phone number is not a fact about
 * this API. Folding it into the shared schemas would publish one customer's
 * rules as the contract, and the generated client would carry them everywhere.
 *
 * So the two run in sequence and mean different things: Zod decides what the API
 * accepts, the policy decides what THIS deployment requires, and a policy
 * refusal carries its own code (`FIELD_POLICY_VIOLATION`) precisely because it
 * is not a contract violation.
 *
 * WHY THE GOVERNABLE CORE FIELDS ARE A CONSTANT HERE. This is the security
 * decision the whole feature turns on. A policy table that could name any column
 * would let a configuration change — not a deploy, not a review — reach
 * `password_hash` or `totp_secret`. The set
 * below is fixed in code and a policy naming anything else is rejected on write.
 *
 * WHY ENFORCEMENT IS WRITE-ONLY. If switching on "phone is required" made
 * READING an employee without one fail, the first time anyone enabled it the
 * whole existing directory would break. A read of an incomplete record is
 * always fine; it is the next WRITE to that record that has to complete it.
 *
 * WHERE IT IS ENFORCED. In the services that write a person (`UserService`,
 * `BulkImportService`, `UserDirectoryService`), so that no route can miss it.
 * An account that SSO creates is exempt: nobody is there to fill in a field.
 *
 * @author Luca Ostinelli
 */

import { Pool, RowDataPacket } from 'mysql2/promise';
import { RbacService } from './RbacService';
import { ValidationUtils } from '../utils';
import { AppError, ConflictError, ValidationError } from '../errors';
import type { User } from '../types';

/**
 * The core employee fields a policy may govern.
 *
 * Deliberately short. `email`, `firstName` and `lastName` appear because a
 * policy may add VALIDATION or restrict who CHANGES them — never because it
 * may make them optional: the database requires them and authentication depends
 * on the email, so a policy saying otherwise would describe something the system
 * refuses anyway, and configuration that lies is worse than configuration that
 * cannot express a thing.
 */
export const GOVERNABLE_CORE_FIELDS = [
  'email',
  'firstName',
  'lastName',
  'employeeId',
  'position',
  'phone',
  'hourlyRate',
] as const;

/** Fields a policy may never make optional, whatever it says. */
const NEVER_OPTIONAL = new Set(['email', 'firstName', 'lastName']);

export interface FieldPolicy {
  fieldKey: string;
  isRequired: boolean;
  editPermission: string | null;
  minLength: number | null;
  maxLength: number | null;
  minValue: number | null;
  maxValue: number | null;
  pattern: string | null;
  allowedValues: string[] | null;
  helpText: string | null;
}

/** One refusal, named so the caller can point at the field that caused it. */
export interface FieldViolation {
  field: string;
  message: string;
}

const CUSTOM_PREFIX = 'custom:';
/** Same ceiling the column carries; a short regex is far harder to make pathological. */
const MAX_PATTERN_LENGTH = 200;

/** Whether a policy may name this field at all. */
export const isGovernableField = (fieldKey: string): boolean => {
  if (fieldKey.startsWith(CUSTOM_PREFIX)) {
    const key = fieldKey.slice(CUSTOM_PREFIX.length);
    // The same shape `user_custom_fields.field_key` accepts. Custom keys are
    // arbitrary by construction — they hold data an administrator entered — so
    // the only question is whether this is a well-formed key.
    return /^[A-Za-z0-9_-]{1,64}$/.test(key);
  }
  return (GOVERNABLE_CORE_FIELDS as readonly string[]).includes(fieldKey);
};

/**
 * The allow-list a field is restricted to, or null for "not restricted".
 *
 * A corrupted value reads as null — the field simply carries no allow-list —
 * rather than throwing a bare SyntaxError out of the row mapper and failing
 * the entire policy list over one row (#723).
 */
const parseAllowedValues = (raw: unknown): string[] | null => {
  const value = ValidationUtils.parseJsonColumn<unknown>(
    raw,
    null,
    'employee_field_policies.allowed_values'
  );
  return Array.isArray(value) ? value.map(String) : null;
};

const mapRow = (row: RowDataPacket): FieldPolicy => ({
  fieldKey: row.field_key as string,
  isRequired: Boolean(row.is_required),
  editPermission: (row.edit_permission as string | null) ?? null,
  minLength: row.min_length === null ? null : Number(row.min_length),
  maxLength: row.max_length === null ? null : Number(row.max_length),
  minValue: row.min_value === null ? null : Number(row.min_value),
  maxValue: row.max_value === null ? null : Number(row.max_value),
  pattern: (row.pattern as string | null) ?? null,
  allowedValues: parseAllowedValues(row.allowed_values),
  helpText: (row.help_text as string | null) ?? null,
});

export class EmployeeFieldPolicyService {
  constructor(private readonly pool: Pool) {}

  async list(): Promise<FieldPolicy[]> {
    const [rows] = await this.pool.query<RowDataPacket[]>('SELECT * FROM employee_field_policies ORDER BY field_key');
    return rows.map(mapRow);
  }

  /** The permissions a policy may ask for before a field is changed. */
  async permissionCodes(): Promise<string[]> {
    return (await new RbacService(this.pool).listPermissions()).map((permission) => permission.code);
  }

  /** Creates or replaces one field's policy. */
  async upsert(input: FieldPolicy): Promise<void> {
    if (!isGovernableField(input.fieldKey)) {
      // The allowlist refusal. Naming a column outside it is how a
      // configuration change would reach `password_hash`.
      throw new ConflictError(
        `Field "${input.fieldKey}" cannot be governed by a policy. Core fields: ${GOVERNABLE_CORE_FIELDS.join(', ')}; custom fields as "custom:<key>".`
      );
    }
    if (NEVER_OPTIONAL.has(input.fieldKey)) {
      // Forced true whatever the policy says, rather than refused: these fields
      // are required by the database and by authentication, so a stored row
      // claiming otherwise would be configuration that lies about what the
      // system does. Someone may still want a row here for its VALIDATION or
      // its edit rule, which is why this corrects rather than rejects.
      input = { ...input, isRequired: true };
    }
    // An unknown code is held by nobody, so it would lock the field for everyone.
    if (input.editPermission !== null && !(await this.permissionCodes()).includes(input.editPermission)) {
      throw new ValidationError(`Permission "${input.editPermission}" does not exist`);
    }
    if (input.pattern && input.pattern.length > MAX_PATTERN_LENGTH) {
      throw new ConflictError(`Pattern must be at most ${MAX_PATTERN_LENGTH} characters`);
    }
    if (input.pattern) {
      try {
        new RegExp(input.pattern);
      } catch {
        // Rejected here rather than at enforcement time: a broken pattern stored
        // now would refuse every write later, with no clue where it came from.
        throw new ConflictError('Pattern is not a valid regular expression');
      }
    }

    await this.pool.execute(
      `INSERT INTO employee_field_policies
         (field_key, is_required, edit_permission,
          min_length, max_length, min_value, max_value, pattern, allowed_values, help_text)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         is_required = VALUES(is_required),
         edit_permission = VALUES(edit_permission),
         min_length = VALUES(min_length),
         max_length = VALUES(max_length),
         min_value = VALUES(min_value),
         max_value = VALUES(max_value),
         pattern = VALUES(pattern),
         allowed_values = VALUES(allowed_values),
         help_text = VALUES(help_text)`,
      [
        input.fieldKey,
        input.isRequired,
        input.editPermission,
        input.minLength,
        input.maxLength,
        input.minValue,
        input.maxValue,
        input.pattern,
        input.allowedValues === null ? null : JSON.stringify(input.allowedValues),
        input.helpText,
      ]
    );
  }

  async remove(fieldKey: string): Promise<boolean> {
    const [result] = await this.pool.execute(
      'DELETE FROM employee_field_policies WHERE field_key = ?',
      [fieldKey]
    );
    return (result as { affectedRows: number }).affectedRows > 0;
  }
}

/**
 * Checks a payload against the policies, and returns every violation.
 *
 * EVERY violation, not the first: a form that rejects one field at a time makes
 * someone submit four times to learn four things, and they will have forgotten
 * the first correction by the last.
 *
 * `isPartial` is the update case. A field absent from a PATCH-style body is not
 * being cleared, so a required-field check on it would make every partial update
 * of an incomplete record impossible — which is precisely the record that most
 * needs updating.
 *
 * Only a value that differs from the `stored` one asks for the edit permission,
 * because a form sends every field. Whoever lacks that permission is not asked
 * to fill in or correct the field either: they could never save the person.
 */
export const checkAgainstPolicies = (
  payload: Record<string, unknown>,
  policies: readonly FieldPolicy[],
  options: { isPartial?: boolean; callerPermissions?: readonly string[]; stored?: Record<string, unknown> } = {}
): FieldViolation[] => {
  const violations: FieldViolation[] = [];
  const permissions = options.callerPermissions ?? null;

  for (const policy of policies) {
    const key = policy.fieldKey.startsWith(CUSTOM_PREFIX)
      ? policy.fieldKey.slice(CUSTOM_PREFIX.length)
      : policy.fieldKey;
    const present = Object.prototype.hasOwnProperty.call(payload, key);
    const value = payload[key];
    const missing = value === null || value === undefined || value === '';

    if (policy.editPermission && permissions && !permissions.includes(policy.editPermission)) {
      // Refused rather than silently dropped: a write that appears to succeed
      // and does nothing is the worse failure, and the caller has no way to
      // discover it.
      if (present && String(value ?? '') !== String(options.stored?.[key] ?? '')) {
        violations.push({
          field: key,
          message: policy.helpText ?? `You are not allowed to change ${key}`,
        });
      }
      continue;
    }

    if (policy.isRequired && (options.isPartial ? present && missing : missing)) {
      violations.push({ field: key, message: policy.helpText ?? `${key} is required` });
      continue;
    }

    if (!present || missing) continue;

    const text = String(value);
    if (policy.minLength !== null && text.length < policy.minLength) {
      violations.push({ field: key, message: policy.helpText ?? `${key} must be at least ${policy.minLength} characters` });
    }
    if (policy.maxLength !== null && text.length > policy.maxLength) {
      violations.push({ field: key, message: policy.helpText ?? `${key} must be at most ${policy.maxLength} characters` });
    }
    if (policy.minValue !== null || policy.maxValue !== null) {
      const numeric = Number(value);
      if (Number.isNaN(numeric)) {
        violations.push({ field: key, message: policy.helpText ?? `${key} must be a number` });
      } else {
        if (policy.minValue !== null && numeric < policy.minValue) {
          violations.push({ field: key, message: policy.helpText ?? `${key} must be at least ${policy.minValue}` });
        }
        if (policy.maxValue !== null && numeric > policy.maxValue) {
          violations.push({ field: key, message: policy.helpText ?? `${key} must be at most ${policy.maxValue}` });
        }
      }
    }
    if (policy.allowedValues !== null && !policy.allowedValues.includes(text)) {
      violations.push({
        field: key,
        message: policy.helpText ?? `${key} must be one of: ${policy.allowedValues.join(', ')}`,
      });
    }
    if (policy.pattern !== null) {
      let matches: boolean;
      try {
        matches = new RegExp(policy.pattern).test(text);
      } catch {
        // A stored pattern that no longer compiles must not refuse every write
        // with an unexplained failure; it is skipped and the rest still apply.
        matches = true;
      }
      if (!matches) {
        violations.push({ field: key, message: policy.helpText ?? `${key} does not match the required format` });
      }
    }
  }

  return violations;
};

type Values = Record<string, unknown>;
type Actor = Pick<User, 'permissions'>;

const isCustom = ({ fieldKey }: FieldPolicy): boolean => fieldKey.startsWith(CUSTOM_PREFIX);

/** What the core fields of an account break; `stored` holds the values of an account that exists. */
export const accountViolations = (
  values: object,
  policies: readonly FieldPolicy[],
  actor: Actor,
  stored?: Values
): FieldViolation[] =>
  checkAgainstPolicies(values as Values, policies.filter((p) => !isCustom(p)), {
    isPartial: stored !== undefined,
    callerPermissions: actor.permissions ?? [],
    stored,
  });

/**
 * The same for custom fields, by key in lower case, because the database takes
 * `Badge` and `badge` for one key. A missing one is no violation: the body that
 * creates an account cannot carry it.
 */
export const customFieldViolations = (
  values: Values,
  policies: readonly FieldPolicy[],
  actor: Actor,
  stored: Values = {}
): FieldViolation[] =>
  checkAgainstPolicies(values, policies.filter(isCustom).map((p) => ({ ...p, fieldKey: p.fieldKey.toLowerCase() })), {
    isPartial: true,
    callerPermissions: actor.permissions ?? [],
    stored,
  });

export const FIELD_POLICY_VIOLATION = 'FIELD_POLICY_VIOLATION';

export const describeViolations = (violations: readonly FieldViolation[]): string =>
  violations.map((v) => `${v.field} — ${v.message}`).join('; ');

/** Throws the standard refusal when there is anything to refuse. */
export const assertPolicies = (violations: readonly FieldViolation[]): void => {
  if (violations.length === 0) return;
  throw new AppError(`Field policy: ${describeViolations(violations)}`, 400, FIELD_POLICY_VIOLATION);
};
