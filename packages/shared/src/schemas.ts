/**
 * Request schemas — the single declaration of what the API accepts.
 *
 * WHY THIS FILE IS IN A SHARED WORKSPACE PACKAGE RATHER THAN IN THE BACKEND.
 * These schemas are consumed three times over, and each consumer would
 * otherwise hold its own copy: the backend validates with them
 * (`validateBody` / `validateQuery` / `validateParams`), the OpenAPI generator
 * emits the spec's request bodies and query parameters FROM them, and the
 * frontend builds forms against them with `zodResolver` and derives its payload
 * types from the generated contract. Every copy that has ever existed in this
 * codebase drifted — a client type omitting a required `password` so that
 * every employee creation was rejected, filter types sending parameters no
 * endpoint accepts. One declaration in one place is what makes client
 * validation the server's by construction rather than by diligence.
 *
 * WHY THE PARAM SCHEMAS COERCE. Path and query values arrive as strings,
 * always: `/shifts/5` gives `"5"`, `?page=2` gives `"2"`. `z.coerce` is
 * therefore not a convenience but a correctness requirement — a plain
 * `z.number()` rejects every real request. The corollary is that the coerced
 * result must be read from `res.locals`, not from `req.params`/`req.query`,
 * which still hold the raw strings.
 *
 * WHY BOOLEAN FLAGS ACCEPT THE STRINGS "true"/"false". Same reason: a query
 * string has no booleans. `booleanFlag` takes either a real boolean (for
 * programmatic callers) or the two string spellings, and transforms.
 *
 * ADDING A QUERY CONTRACT IS NOT OPTIONAL. The OpenAPI generator fails the
 * build in both directions: a documented parameter with no `validateQuery`
 * behind it, and a handler reading `req.query` with no schema. So a new filter
 * starts here, or it does not ship.
 *
 * @author Luca Ostinelli
 */

import { z } from 'zod';

// ── Fields ────────────────────────────────────────────────────────────────────
//
// A value a schema accepts must fit the column it is stored in, so each bound
// is stated once, here. `schemaColumns.integration.test.ts` compares the body
// schemas with the real columns.

const INT_MAX = 2_147_483_647;

/** An id in a body. */
const id = z.number().int().positive().max(INT_MAX);

/**
 * An id or a page number in a query string, where every value is text. Not for
 * bodies: a coercing schema has the input type `unknown`, so a form built on
 * it with `zodResolver` would lose the types of its fields.
 */
const positiveInt = z.coerce.number().int().positive().max(INT_MAX);

/** An id in a path. Digits only: coercion alone also reads `1e3` as 1000. */
const pathId = z.string().regex(/^[1-9]\d*$/, 'Must be a positive whole number').transform(Number).pipe(id);

/** Ids named in a body. Naming one twice means the same as naming it once. */
const idList = z.array(id).overwrite((ids) => [...new Set(ids)]);

/** A number of people or hours (INT). */
const count = z.number().int().nonnegative().max(INT_MAX);

/** Less than a day, like the shift it is in. */
const breakMinutes = z.number().int().nonnegative().max(1439);

const hoursPerWeek = z.number().int().nonnegative().max(168);

/** An hourly rate or a cost target (DECIMAL(10, 2)). */
const money = z.number().nonnegative().max(99_999_999.99);

/** A limit on a numeric employee field (DECIMAL(12, 2)). */
const fieldLimit = z.number().min(-9_999_999_999.99).max(9_999_999_999.99);

const name = z.string().min(1, 'Name is required').max(100);

/** A note, a reason or a description (TEXT). */
const note = z.string().max(2000);

const url = z.string().url().max(500);

const permissionCode = z.string().min(1).max(80);

// ── Param schemas ─────────────────────────────────────────────────────────────


export const idParam = z.object({ id: pathId });
export const userIdParam = z.object({ userId: pathId });
/** For routes that answer about the caller when the path names nobody. */
export const optionalUserIdParam = z.object({ userId: pathId.optional() });
export const shiftIdParam = z.object({ shiftId: pathId });
export const scheduleIdParam = z.object({ scheduleId: pathId });
export const departmentIdParam = z.object({ departmentId: pathId });
export const idAndSkillIdParam = z.object({ id: pathId, skillId: pathId });
export const idAndProposalIdParam = z.object({ id: pathId, proposalId: pathId });
export const idAndUserIdParam = z.object({ id: pathId, userId: pathId });
export const userIdAndRoleIdParam = z.object({ userId: pathId, roleId: pathId });

const shortString = z.string().min(1).max(64);

export const idAndKeyParam = z.object({ id: pathId, key: z.string().min(1).max(128) });
export const codeParam = z.object({ code: shortString });
export const typeParam = z.object({ type: shortString });
export const categoryParam = z.object({ category: shortString });
export const categoryKeyParam = z.object({ category: shortString, key: z.string().min(1).max(128) });

// ── Shared field formats ──────────────────────────────────────────────────────

/** 24-hour wall-clock time, "HH:MM" or "HH:MM:SS". */
const timeString = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, 'Time must be in 24-hour HH:MM format');

/**
 * A comma-separated list of positive integer ids, parsed to `number[]`.
 *
 * Validated here rather than split in a handler: a handler doing
 * `.split(',').map(Number)` turns "3,abc" into `[3, NaN]` and hands NaN to a
 * query, where it silently matches nothing — a filter that quietly loses half
 * its terms. Bounded at 100 so a URL cannot become an unbounded IN clause.
 */
const idListString = z
  .string()
  .regex(/^\d+(,\d+)*$/, 'Must be a comma-separated list of positive integers')
  .transform((raw) => raw.split(',').map(Number))
  .pipe(z.array(id).max(100));

const assignmentStatus = z.enum(['pending', 'confirmed', 'completed', 'cancelled']);

/** A calendar day, "YYYY-MM-DD", from the first one a DATE column supports. */
const dateString = z.iso
  .date('Must be a calendar date in YYYY-MM-DD format')
  .refine((day) => day >= '1000-01-01', 'Must not be before the year 1000');

/** A moment with its offset, "2026-12-31T18:00:00Z", within the range of a TIMESTAMP column. */
const timestamp = z.iso
  .datetime({ offset: true, error: 'Must be an ISO 8601 date and time with an offset' })
  .transform((value) => new Date(value))
  .refine((moment) => moment.getTime() >= 1000 && moment.getTime() <= INT_MAX * 1000, 'Must be between 1970 and 2038');

/**
 * Cross-field rules shared by shift-like payloads. Each check only fires when
 * both fields are present, so the same helpers work for create (required
 * fields) and update (optional fields) schemas.
 *
 * OVERNIGHT SHIFTS ARE ACCEPTED. This rule used to require
 * `startTime < endTime` on the grounds that "conflict detection and hour
 * accounting assume a shift starts and ends on the same calendar day". That was
 * false of everything downstream: the constraint validator, both optimizer
 * engines, the calendar feed and the compliance engine all roll an overnight
 * end into the following day, deliberately and with tests. Only the front door
 * refused, so a substantial amount of careful logic existed to handle a shape
 * the API would not accept — and a night shift is an ordinary requirement in
 * every sector this system targets.
 *
 * What remains rejected is the degenerate case: `startTime === endTime` is a
 * zero-length shift, which is meaningless rather than nocturnal, and would
 * otherwise have to be read as a full 24-hour block.
 *
 * The shift's `date` is its START date, so an overnight shift's hours count
 * entirely against the day it begins — see `DateUtils.shiftBounds`.
 */
const timeOrder = (data: { startTime?: string; endTime?: string }): boolean =>
  data.startTime === undefined || data.endTime === undefined || data.startTime !== data.endTime;
const TIME_ORDER_MESSAGE = {
  message: 'endTime must differ from startTime (a shift cannot have zero length)',
  path: ['endTime'],
};

const dateOrder = (data: { startDate?: string; endDate?: string }): boolean =>
  data.startDate === undefined || data.endDate === undefined || data.startDate <= data.endDate;
const DATE_ORDER_MESSAGE = {
  message: 'endDate must not be before startDate',
  path: ['endDate'],
};

/** Leave is counted year by year, so an absence cannot span more than five. */
const leaveLength = (data: { startDate: string; endDate: string }): boolean =>
  Date.parse(data.endDate) - Date.parse(data.startDate) <= 5 * 366 * 86_400_000;
const LEAVE_LENGTH_MESSAGE = {
  message: 'An absence cannot be longer than five years',
  path: ['endDate'],
};

const staffOrder = (data: { minStaff?: number; maxStaff?: number }): boolean =>
  data.minStaff === undefined || data.maxStaff === undefined || data.minStaff <= data.maxStaff;
const STAFF_ORDER_MESSAGE = {
  message: 'maxStaff must be greater than or equal to minStaff',
  path: ['maxStaff'],
};

// ── Body schemas ──────────────────────────────────────────────────────────────

const newPassword = z.string().min(8, 'Password must be at least 8 characters');

/** A new account gets either a password from its creator or an invitation to choose one. */
const oneCredential = (password: string | undefined, sendInvitation: boolean | undefined): boolean =>
  (password === undefined) === (sendInvitation === true);
const ONE_CREDENTIAL_MESSAGE = 'Provide either an initial password or sendInvitation: true';

export const createUserBody = z.object({
  email: z.string().email().max(255),
  password: newPassword.optional(),
  sendInvitation: z.boolean().optional(),
  firstName: z.string().min(1, 'First name is required').max(100),
  lastName: z.string().min(1, 'Last name is required').max(100),
  roleIds: idList.optional(),
  employeeId: z.string().max(50).optional(),
  phone: z.string().max(20).optional(),
  position: z.string().max(100).optional(),
  hourlyRate: money.optional(),
  departmentIds: idList.optional(),
  /** The primary org unit. Required unless a chosen department belongs to one. */
  orgUnitId: id.optional(),
  skillIds: idList.optional(),
}).refine((data) => oneCredential(data.password, data.sendInvitation), {
  message: ONE_CREDENTIAL_MESSAGE,
  path: ['password'],
});

/**
 * The schedule this one continues from.
 *
 * Optional, and omitting it is not the same as saying there is none: the
 * server resolves the most recent published schedule for the department. It
 * exists for the case the default cannot decide — several generations covering
 * the same period, where which one actually happened is a manager's judgement.
 */
const previousScheduleIdField = {
  previousScheduleId: id.nullable().optional(),
};

export const createScheduleBody = z.object({
  name,
  startDate: dateString,
  endDate: dateString,
  departmentId: id,
  templateIds: idList.optional(),
  notes: note.optional(),
  ...previousScheduleIdField,
}).refine(dateOrder, DATE_ORDER_MESSAGE);

export const duplicateScheduleBody = z.object({
  name,
  startDate: dateString,
  endDate: dateString,
}).refine(dateOrder, DATE_ORDER_MESSAGE);

/** 1 to 5, as `user_skills.proficiency_level`. */
const proficiencyLevel = z.number().int().min(1).max(5);

/**
 * A skill a shift asks for. Everyone on the shift must hold it, at
 * `minProficiency` or above if given; `minQualifiedStaff` of them must reach
 * `minQualifiedLevel`.
 */
const requiredSkill = z.object({
  skillId: id,
  minProficiency: proficiencyLevel.nullish(),
  minQualifiedLevel: proficiencyLevel.nullish(),
  minQualifiedStaff: z.number().int().min(1).max(100).nullish(),
}).refine((skill) => (skill.minQualifiedLevel == null) === (skill.minQualifiedStaff == null), {
  message: 'minQualifiedLevel and minQualifiedStaff must be given together',
  path: ['minQualifiedStaff'],
});
export type RequiredSkill = z.infer<typeof requiredSkill>;
/** As the API returns it. */
export type NamedRequiredSkill = RequiredSkill & { skillName: string };

const requiredSkills = z
  .array(requiredSkill)
  .refine((skills) => new Set(skills.map((skill) => skill.skillId)).size === skills.length, 'Skills must not repeat')
  .optional();

export const createShiftBody = z.object({
  scheduleId: id,
  departmentId: id,
  date: dateString,
  startTime: timeString,
  endTime: timeString,
  /** Unpaid, and taken out of the hours of the shift. */
  breakMinutes: breakMinutes.optional(),
  minStaff: count,
  maxStaff: count.min(1),
  templateId: id.optional(),
  requiredSkills,
  notes: note.optional(),
}).refine(timeOrder, TIME_ORDER_MESSAGE).refine(staffOrder, STAFF_ORDER_MESSAGE);

export const createShiftsFromTemplateBody = z.object({
  templateId: id,
  startDate: dateString,
  endDate: dateString,
  /** 0 is Sunday. */
  daysOfWeek: z
    .array(z.number().int().min(0).max(6))
    .min(1, 'Choose at least one weekday')
    .refine((days) => new Set(days).size === days.length, 'Weekdays must not repeat'),
}).refine(dateOrder, DATE_ORDER_MESSAGE);
export type CreateShiftsFromTemplateRequest = z.infer<typeof createShiftsFromTemplateBody>;

export const createAssignmentBody = z.object({
  shiftId: id,
  userId: id,
  notes: note.optional(),
  reason: note.optional(),
});

export const bulkCreateAssignmentsBody = z.object({
  assignments: z.array(z.object({
    shiftId: id,
    userId: id,
    notes: note.optional(),
  })).min(1, 'At least one assignment is required'),
});

/**
 * Batch endpoints for high-volume integrations (#316) — distinct from
 * `bulkCreateAssignmentsBody`/`POST /assignments/bulk` above, which predates
 * this and intentionally swallows per-row failures for its own callers (see
 * `AssignmentService.bulkCreateAssignments`). These report one outcome per
 * input row instead, via the shared `BatchResult` envelope in `./batch`, so
 * an integration can tell exactly which rows in a large payload failed and
 * why. Capped at 200 rows: high-volume still means one HTTP request per bulk
 * operation, not one request replacing an unbounded stream.
 */
const MAX_BATCH_SIZE = 200;

export const batchCreateEmployeesBody = z.object({
  employees: z.array(createUserBody).min(1, 'At least one employee is required').max(MAX_BATCH_SIZE),
});

export const batchCreateAssignmentsBody = z.object({
  assignments: z.array(createAssignmentBody).min(1, 'At least one assignment is required').max(MAX_BATCH_SIZE),
});

export const createDepartmentBody = z.object({
  name,
  managerId: id.optional(),
  description: note.optional(),
  orgUnitId: id.optional(),
});

export const addUserToDepartmentBody = z.object({
  userId: id,
});

const geoPointBody = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

export const createGeofenceBody = z.object({
  name,
  polygon: z.array(geoPointBody).min(3, 'A polygon needs at least 3 points'),
  isActive: z.boolean().optional(),
});

export const updateGeofenceBody = z.object({
  name: name.optional(),
  polygon: z.array(geoPointBody).min(3, 'A polygon needs at least 3 points').optional(),
  isActive: z.boolean().optional(),
});

export const idAndGeofenceIdParam = z.object({ id: pathId, geofenceId: pathId });

export const createKioskDeviceBody = z.object({
  name,
});

export const idAndKioskIdParam = z.object({ id: pathId, kioskId: pathId });

export const kioskPunchBody = z.object({
  employeeId: z.string().min(1).max(50),
});

/** Strict: a `password` is refused, because only its owner sets it. */
export const updateUserBody = z.strictObject({
  email: z.string().email().max(255).optional(),
  firstName: z.string().min(1).max(100).optional(),
  lastName: z.string().min(1).max(100).optional(),
  roleIds: idList.optional(),
  employeeId: z.string().max(50).optional(),
  phone: z.string().max(20).nullable().optional(),
  position: z.string().max(100).nullable().optional(),
  hourlyRate: money.nullable().optional(),
  departmentIds: idList.optional(),
  isActive: z.boolean().optional(),
});

/** The full name of the person, typed again: erasing cannot be undone. */
export const eraseUserBody = z.object({
  name: z.string().trim().min(1, 'The name is required').max(201),
});

/** Strict: a `status` is refused, because only publish and archive change it. */
export const updateScheduleBody = z.strictObject({
  name: name.optional(),
  startDate: dateString.optional(),
  endDate: dateString.optional(),
  notes: note.optional(),
  ...previousScheduleIdField,
}).refine(dateOrder, DATE_ORDER_MESSAGE);

/** Strict: a `status` is refused, because only confirm, decline and complete change it. */
export const updateAssignmentBody = z.strictObject({
  notes: note.optional(),
  reason: note.optional(),
});

/**
 * Query contracts for list endpoints.
 *
 * WHY THESE EXIST: `parameters` in openapi.json used to be hand-curated prose
 * that nothing compared against the code, so six endpoints documented filters
 * their handlers never read — a caller narrowing by `userId` or `isActive`
 * silently received everything. Declaring the accepted query as a schema, and
 * generating the spec's `parameters` from it (see scripts/generate-openapi.ts),
 * makes the published contract and the parsing code the same artefact.
 *
 * Each schema below is the *whole* query contract for its endpoint: anything
 * not listed here is not accepted, and anything listed here is documented.
 */

/** Boolean flags arrive as the strings "true"/"false" in a query string. */
const booleanFlag = z
  .union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')])
  .optional();

/**
 * Shared page/pageSize contract. Endpoints compose this into their own query
 * schema so the parameters are documented, rather than being invisible to the
 * spec because the pagination middleware reads `req.query` directly.
 */
export const paginationQuery = {
  page: positiveInt.optional(),
  pageSize: z.coerce.number().int().positive().max(200).optional(),
};

/**
 * The file format an `/export` endpoint writes. Composed into the query
 * schema each export endpoint already validates with (its list filters),
 * rather than declared as a schema of its own, so a single `validateQuery`
 * call covers both the filters and the format on every export route.
 * Defaults to `'csv'` in the route handler, not here, matching how the
 * legacy `start`/`end` aliases resolve in `reportRangeQuery`.
 */
export const exportFormatQuery = {
  format: z.enum(['csv', 'xlsx']).optional(),
};

export const departmentListQuery = z.object({
  search: shortString.optional(),
  isActive: booleanFlag,
  orgUnitId: positiveInt.optional(),
});


export const scheduleListQuery = z.object({
  departmentId: positiveInt.optional(),
  status: z.enum(['draft', 'published', 'archived']).optional(),
  startDate: dateString.optional(),
  endDate: dateString.optional(),
  ...paginationQuery,
}).refine(dateOrder, DATE_ORDER_MESSAGE);

export const employeeListQuery = z.object({
  search: shortString.optional(),
  /** Numeric id or department name — resolved by the route. */
  department: shortString.optional(),
  isActive: booleanFlag,
  ...paginationQuery,
  ...exportFormatQuery,
});

export const userListQuery = z.object({
  search: shortString.optional(),
  department: shortString.optional(),
  roleId: positiveInt.optional(),
  isActive: booleanFlag,
  ...paginationQuery,
});

export const shiftListQuery = z.object({
  scheduleId: positiveInt.optional(),
  departmentId: positiveInt.optional(),
  /** Convenience for a single day; equivalent to startDate = endDate = date. */
  date: dateString.optional(),
  startDate: dateString.optional(),
  endDate: dateString.optional(),
  status: z.enum(['open', 'assigned', 'confirmed', 'cancelled']).optional(),
  ...paginationQuery,
  ...exportFormatQuery,
}).refine(dateOrder, DATE_ORDER_MESSAGE);

/**
 * Inputs for the seasonal-baseline staffing suggestion: the department, the
 * date the suggestion is for (its weekday drives the match), and the exact
 * time window a shift or shift template would use.
 */
export const staffingSuggestionQuery = z.object({
  departmentId: positiveInt,
  date: dateString,
  startTime: timeString,
  endTime: timeString,
}).refine(timeOrder, TIME_ORDER_MESSAGE);

export const reportRangeQuery = z.object({
  startDate: dateString,
  endDate: dateString,
  departmentId: positiveInt.optional(),
  ...exportFormatQuery,
}).refine(dateOrder, DATE_ORDER_MESSAGE);

/** The query of an export whose only filter is the id in its path. */
export const exportQuery = z.object({
  ...exportFormatQuery,
});

export const auditLogListQuery = z.object({
  userId: positiveInt.optional(),
  onBehalfOfUserId: positiveInt.optional(),
  action: shortString.optional(),
  entityType: shortString.optional(),
  entityId: positiveInt.optional(),
  fromDate: dateString.optional(),
  toDate: dateString.optional(),
  requestId: shortString.optional(),
  /** Legacy pairing, kept alongside page/pageSize for existing callers. */
  limit: z.coerce.number().int().positive().max(1000).optional(),
  offset: z.coerce.number().int().min(0).max(INT_MAX).optional(),
  ...paginationQuery,
});

export const auditLogExportQuery = z.object({
  format: z.enum(['csv', 'json']).optional(),
  userId: positiveInt.optional(),
  onBehalfOfUserId: positiveInt.optional(),
  action: shortString.optional(),
  entityType: shortString.optional(),
  entityId: positiveInt.optional(),
  fromDate: dateString.optional(),
  toDate: dateString.optional(),
  requestId: shortString.optional(),
});

/** Required "as of" calendar date for a person-history projection. */
export const personHistoryQuery = z.object({
  asOf: dateString,
});

/**
 * Calendar feeds authenticate by opaque token, not by session cookie.
 *
 * The token is optional *to the schema* on purpose: a missing one must produce
 * the handler's `401 text/plain`, which is what an iCal client subscribing to
 * the URL expects, not a JSON 400 from the validation middleware. The schema
 * still bounds the value and documents the parameter.
 */
export const calendarFeedQuery = z.object({
  token: z.string().min(1).max(255).optional(),
});

/**
 * The filtered aggregate calendar feed.
 *
 * Every filter is a comma-separated id list rather than a repeated parameter,
 * because a calendar client stores a URL and a person edits it by hand; one
 * `departmentId=3,4` is something you can read and change, where
 * `departmentId=3&departmentId=4` invites the two halves to be edited apart.
 *
 * NONE of these widens what the caller may see. The org-unit scope is resolved
 * from the token's owner on every fetch and intersected with whatever is asked
 * for here — see services/orgScope.
 */
export const calendarAggregateQuery = z.object({
  token: z.string().min(1).max(255).optional(),
  departmentId: idListString.optional(),
  roleId: idListString.optional(),
  userId: idListString.optional(),
  /** Days back from today. The feed reaches into the past on purpose. */
  pastDays: z.coerce.number().int().min(0).max(365).optional(),
  futureDays: z.coerce.number().int().min(1).max(365).optional(),
});

/**
 * A field policy, as the admin API accepts it.
 *
 * `fieldKey` is a plain string here and validated against the ALLOWLIST in the
 * service, not by an enum in this schema. Deliberate: the allowlist is a
 * security boundary that must live next to the code that knows why each field is
 * on it, and publishing it as an OpenAPI enum would also publish the set of
 * custom keys an organization uses — a small disclosure with no upside.
 */
export const employeeFieldPolicyBody = z.object({
  fieldKey: z.string().min(1).max(80),
  isRequired: z.boolean().optional(),
  editPermission: z.string().min(1).max(64).nullable().optional(),
  minLength: z.number().int().min(0).max(65535).nullable().optional(),
  maxLength: z.number().int().min(1).max(65535).nullable().optional(),
  minValue: fieldLimit.nullable().optional(),
  maxValue: fieldLimit.nullable().optional(),
  // Length capped here as well as in the column: a user-supplied regex is a
  // ReDoS surface, and a short one is much harder to make pathological.
  pattern: z.string().min(1).max(200).nullable().optional(),
  allowedValues: z.array(z.string().min(1).max(255)).max(200).nullable().optional(),
  helpText: z.string().min(1).max(255).nullable().optional(),
});

export const employeeFieldPolicyDeleteQuery = z.object({
  fieldKey: z.string().min(1).max(80),
});

/** Comma-separated list of user ids to render as vCards. */
export const vcardQuery = z.object({
  ids: idListString,
});

export const onCallMineQuery = z.object({
  start: dateString.optional(),
  end: dateString.optional(),
});

export const onCallPeriodListQuery = z.object({
  departmentId: positiveInt.optional(),
  status: z.enum(['open', 'assigned']).optional(),
  start: dateString.optional(),
  end: dateString.optional(),
});

export const responsibilityRuleListQuery = z.object({
  subjectType: shortString.optional(),
  permissionCode: shortString.optional(),
  responsibleOrgUnitId: positiveInt.optional(),
  isActive: booleanFlag,
});

export const responsibilityRuleResolveQuery = z.object({
  permissionCode,
  orgUnitId: positiveInt.optional(),
  departmentIds: idListString.optional(),
  roleIds: idListString.optional(),
});

export const skillGapQuery = z.object({
  departmentId: positiveInt,
  start: dateString,
  end: dateString,
});

export const timeOffListQuery = z.object({
  status: shortString.optional(),
  userId: positiveInt.optional(),
  /** The days asked for: a request is listed when it has one of them. */
  startDate: dateString.optional(),
  endDate: dateString.optional(),
  ...exportFormatQuery,
}).refine(dateOrder, DATE_ORDER_MESSAGE);

/** A period of leave to count, saved or not. */
export const leaveUsageQuery = z.object({
  userId: positiveInt.optional(),
  startDate: dateString,
  endDate: dateString,
  partOfDay: booleanFlag,
}).refine(dateOrder, DATE_ORDER_MESSAGE).refine(leaveLength, LEAVE_LENGTH_MESSAGE);

/**
 * Free-text audit justification on a destructive action (role revocation,
 * delegation removal). Optional, but bounded: these were read straight off
 * `req.body` with only a `typeof === 'string'` guard, so they were
 * undocumented and unbounded in length.
 */
export const auditJustificationBody = z.object({
  justification: note.nullable().optional(),
});

/**
 * A timeline window and the sources to draw on it.
 *
 * `sources` is a comma-separated list rather than a repeated parameter: it is
 * a small closed set, and repeated query keys are the one shape the generated
 * client and the OpenAPI parameter types disagree about.
 */
export const timelineQuery = z.object({
  from: dateString,
  to: dateString,
  sources: z.string().max(200).optional(),
}).refine(
  (v) => v.from <= v.to,
  { message: 'from must be on or before to', path: ['to'] }
);

/**
 * A new calendar feed token.
 *
 * The label is required and not defaulted: with several tokens, revoking the
 * right one means knowing which is which, and "Token 3" tells nobody whether it
 * is the phone that was lost. Making the caller name it is the only point at
 * which they know.
 */
export const createCalendarTokenBody = z.object({
  label: shortString,
});

/** Free-text reason recorded with a publish or a deletion. */
export const auditReasonBody = z.object({
  reason: note.optional(),
});

export const assignmentsByDepartmentQuery = z.object({
  status: assignmentStatus.optional(),
});

export const assignmentsByUserQuery = z.object({
  startDate: dateString.optional(),
  endDate: dateString.optional(),
}).refine(dateOrder, DATE_ORDER_MESSAGE);

export const shiftSwapListQuery = z.object({
  userId: positiveInt.optional(),
  status: shortString.optional(),
  /** The days of the shifts: a request is listed when one of its two shifts is on one of them. */
  startDate: dateString.optional(),
  endDate: dateString.optional(),
}).refine(dateOrder, DATE_ORDER_MESSAGE);

/** `1` restricts the open-shift board to the caller's own posted offers. */
export const shiftSwapOpenListQuery = z.object({
  mine: z.enum(['0', '1']).optional(),
});

export const notificationListQuery = z.object({
  /** `1` means "unread only"; kept as the historical spelling. */
  unreadOnly: z.enum(['0', '1']).optional(),
  limit: z.coerce.number().int().positive().max(200).optional(),
});

/** The PushSubscription object the browser's `pushManager.subscribe()` returns, verbatim. */
export const pushSubscribeBody = z.object({
  endpoint: url,
  keys: z.object({
    p256dh: z.string().min(1).max(255),
    auth: z.string().min(1).max(255),
  }),
});

export const pushUnsubscribeBody = z.object({
  endpoint: url,
});

/**
 * The device token a mobile client's `@capacitor/push-notifications`
 * `registration` listener hands back — an APNs (iOS) or FCM (Android)
 * token, not a `PushSubscription` (the Web Push shape above), since a
 * Capacitor WebView has no browser Push API.
 */
export const registerDeviceTokenBody = z.object({
  platform: z.enum(['ios', 'android']),
  token: z.string().min(1).max(500),
});

export const deactivateDeviceTokenBody = z.object({
  token: z.string().min(1).max(500),
});

// ── Outbound webhooks (#315) ─────────────────────────────────────────────────

/** Every event a webhook can be told about. */
export const webhookEventType = z.enum(['schedule.published', 'assignment.confirmed', 'approval.decided']);

export const createWebhookSubscriptionBody = z.object({
  url,
  eventTypes: z.array(webhookEventType).min(1, 'At least one event type is required'),
});

export const updateWebhookSubscriptionBody = z.object({
  url: url.optional(),
  eventTypes: z.array(webhookEventType).min(1).optional(),
  isActive: z.boolean().optional(),
});

export const webhookDeliveriesQuery = z.object({
  limit: z.coerce.number().int().positive().max(200).optional(),
});

export const employeeLoanListQuery = z.object({
  userId: positiveInt.optional(),
  toOrgUnitId: positiveInt.optional(),
  fromOrgUnitId: positiveInt.optional(),
  status: shortString.optional(),
});

export const policyExceptionListQuery = z.object({
  policyId: positiveInt.optional(),
  targetType: shortString.optional(),
  targetId: positiveInt.optional(),
  status: shortString.optional(),
  requestedByUserId: positiveInt.optional(),
});

/** Scoped role revocation targets one org-unit grant rather than all of them. */
export const roleRevokeQuery = z.object({
  scopeOrgUnitId: positiveInt.optional(),
});

/**
 * How far back a role timeline reaches.
 *
 * Optional, and the endpoint caps the number of events regardless: the audit
 * table only grows, and the per-role query cannot use an index on the role id
 * (it lives inside a JSON snapshot), so the range is what keeps that scan
 * bounded rather than merely tidy.
 */
export const roleTimelineQuery = z.object({
  since: dateString.optional(),
});

export const pendingApprovalListQuery = z.object({
  status: shortString.optional(),
});

export const attendanceListQuery = z.object({
  userId: positiveInt.optional(),
  status: shortString.optional(),
  /** Whether the person has yet to clock out. */
  open: booleanFlag,
  startDate: dateString.optional(),
  endDate: dateString.optional(),
  ...exportFormatQuery,
}).refine(dateOrder, DATE_ORDER_MESSAGE);

export const costEstimateQuery = z.object({
  startDate: dateString,
  endDate: dateString,
  departmentId: positiveInt.optional(),
}).refine(dateOrder, DATE_ORDER_MESSAGE);

export const timesheetQuery = z.object({
  orgUnitId: positiveInt,
  startDate: dateString,
  endDate: dateString,
}).refine(dateOrder, DATE_ORDER_MESSAGE);

/**
 * Query filters accepted by `GET /assignments`.
 *
 * These were already published in the OpenAPI spec but the route ignored them
 * entirely, so callers narrowing by `userId` silently received every
 * assignment in the system. Declaring them as a schema means the documented
 * contract and the parsing code are the same artefact and cannot drift again.
 *
 * `page` / `pageSize` are composed in so the spec documents them; the
 * pagination middleware still reads them from `req.query` directly.
 */
export const assignmentListQuery = z.object({
  shiftId: positiveInt.optional(),
  userId: positiveInt.optional(),
  scheduleId: positiveInt.optional(),
  departmentId: positiveInt.optional(),
  status: assignmentStatus.optional(),
  startDate: dateString.optional(),
  endDate: dateString.optional(),
  lacksSkill: z.enum(['true']).optional(),
  ...paginationQuery,
  ...exportFormatQuery,
}).refine(dateOrder, DATE_ORDER_MESSAGE);

export const createShiftTemplateBody = z.object({
  name,
  description: note.optional(),
  departmentId: id,
  startTime: timeString,
  endTime: timeString,
  breakMinutes: breakMinutes.optional(),
  minStaff: count,
  maxStaff: count.min(1),
  requiredSkills,
}).refine(timeOrder, TIME_ORDER_MESSAGE).refine(staffOrder, STAFF_ORDER_MESSAGE);

export const updateShiftTemplateBody = z.object({
  name: name.optional(),
  description: note.optional(),
  startTime: timeString.optional(),
  endTime: timeString.optional(),
  breakMinutes: breakMinutes.optional(),
  minStaff: count.optional(),
  maxStaff: count.min(1).optional(),
  requiredSkills,
}).refine(timeOrder, TIME_ORDER_MESSAGE).refine(staffOrder, STAFF_ORDER_MESSAGE);

const approverScope = z.enum([
  'policy_owner',
  'unit_manager',
  'unit_manager_chain',
  'unit_structure',
  'company_role',
  'company_user',
  'responsibility_rule',
]);
export type ApproverScope = z.infer<typeof approverScope>;

const approvalStepBody = z.object({
  stepOrder: z.number().int().min(1).max(127), // TINYINT
  approverScope,
  approverRoleId: id.nullable().optional(),
  approverUserId: id.nullable().optional(),
  approverPermissionCode: z.string().max(80).nullable().optional(),
  autoApproveForOwner: z.boolean().optional(),
  escalateAfterHours: count.min(1).nullable().optional(),
});

/** The request types that go through a workflow, one workflow each. */
export const approvalChangeType = z.enum(['TimeOff.Request', 'Loan.Request', 'ShiftSwap.Request', 'Policy.Exception']);
export type ApprovalChangeType = z.infer<typeof approvalChangeType>;

export const createApprovalWorkflowBody = z.object({
  changeType: approvalChangeType,
  description: note.optional(),
  steps: z.array(approvalStepBody).min(1, 'At least one step is required'),
});

export const updateApprovalWorkflowBody = z.object({
  description: note.optional(),
  steps: z.array(approvalStepBody).optional(),
});

export const updateDepartmentBody = z.object({
  name: name.optional(),
  description: note.optional(),
  managerId: id.optional(),
  orgUnitId: id.optional(),
  isActive: z.boolean().optional(),
});

export const createTimeOffBody = z.object({
  // Someone else: an absence recorded by a planner, not a request.
  userId: id.optional(),
  startDate: dateString,
  endDate: dateString,
  // The hours away, for an absence that takes a part of one day.
  startTime: timeString.optional(),
  endTime: timeString.optional(),
  type: z.enum(['vacation', 'sick', 'personal', 'other']).optional(),
  reason: note.optional(),
}).refine(dateOrder, DATE_ORDER_MESSAGE)
  .refine(leaveLength, LEAVE_LENGTH_MESSAGE)
  .refine((data) => (data.startTime === undefined) === (data.endTime === undefined), {
    message: 'startTime and endTime go together',
    path: ['endTime'],
  })
  .refine((data) => data.startTime === undefined || data.startDate === data.endDate, {
    message: 'Hours can only be given for a single day',
    path: ['endDate'],
  })
  .refine((data) => !data.startTime || !data.endTime || data.startTime < data.endTime, {
    message: 'endTime must be after startTime',
    path: ['endTime'],
  });

export const publicHolidayBody = z.object({ date: dateString, name });

export const leaveEntitlementBody = z.object({
  /** The first year it applies to, until a later one is set. */
  year: z.number().int().min(1000).max(9999),
  days: z.number().nonnegative().max(366).multipleOf(0.5, 'Must be whole or half days'),
});

export const createUnavailabilityBody = z.object({
  startDate: dateString,
  endDate: dateString,
  reason: note.optional(),
}).refine(dateOrder, DATE_ORDER_MESSAGE);

export const clockInBody = z.object({
  notes: note.optional(),
  // Present only when the device provided geolocation. Geofence enforcement
  // (see AttendanceService.clockIn) is per-caller: it activates only when the
  // caller's departments have at least one active geofence, so a deployment
  // that never configures one sees no change in behavior with or without
  // these fields. They are used for that check only and never stored (#1051).
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
});

const workedTimes = {
  clockIn: timestamp,
  clockOut: timestamp,
  reason: note.trim().min(1, 'A reason is required'),
};
const workedTimesOrder = (times: { clockIn: Date; clockOut: Date }): boolean => times.clockIn < times.clockOut;
const WORKED_TIMES_ORDER_MESSAGE = { message: 'clockOut must be after clockIn', path: ['clockOut'] };

export const correctAttendanceBody = z.object(workedTimes).refine(workedTimesOrder, WORKED_TIMES_ORDER_MESSAGE);

export const createAttendanceBody = z
  .object({ userId: id, ...workedTimes })
  .refine(workedTimesOrder, WORKED_TIMES_ORDER_MESSAGE);

export const closeAttendancePeriodBody = z.object({
  orgUnitId: id,
  startDate: dateString,
  endDate: dateString,
}).refine(dateOrder, DATE_ORDER_MESSAGE);

export const createShiftSwapBody = z.object({
  requesterAssignmentId: id,
  targetAssignmentId: id,
  notes: note.optional(),
});

export const createShiftSwapOfferBody = z.object({
  assignmentId: id,
  notes: note.nullable().optional(),
});

export const claimShiftSwapOfferBody = z.object({
  assignmentId: id,
  notes: note.nullable().optional(),
});

export const createDelegationBody = z.object({
  delegateeId: id,
  permissionCodes: z.array(permissionCode).min(1, 'At least one permission code is required'),
  expiresAt: timestamp,
  scopeOrgUnitId: id.nullable().optional(),
  justification: note.nullable().optional(),
});

export const createOnCallPeriodBody = z.object({
  departmentId: id,
  date: dateString,
  startTime: timeString,
  endTime: timeString,
  scheduleId: id.nullable().optional(),
  minStaff: count.min(1).optional(),
  maxStaff: count.min(1).optional(),
  notes: note.optional(),
}).refine(timeOrder, TIME_ORDER_MESSAGE).refine(staffOrder, STAFF_ORDER_MESSAGE);

export const updateOnCallPeriodBody = z.object({
  date: dateString.optional(),
  startTime: timeString.optional(),
  endTime: timeString.optional(),
  minStaff: count.min(1).optional(),
  maxStaff: count.min(1).optional(),
  notes: note.nullable().optional(),
}).refine(timeOrder, TIME_ORDER_MESSAGE).refine(staffOrder, STAFF_ORDER_MESSAGE);

export const onCallAssignBody = z.object({
  userId: id,
  notes: note.nullable().optional(),
});

export const updateShiftBody = z.object({
  date: dateString.optional(),
  startTime: timeString.optional(),
  endTime: timeString.optional(),
  breakMinutes: breakMinutes.optional(),
  minStaff: count.optional(),
  maxStaff: count.min(1).optional(),
  status: z.enum(['open', 'assigned', 'confirmed', 'cancelled']).optional(),
  requiredSkills,
  notes: note.nullable().optional(),
}).refine(timeOrder, TIME_ORDER_MESSAGE).refine(staffOrder, STAFF_ORDER_MESSAGE);

/** The whole record of the skill: a date left out, or null, leaves that end open. */
export const addEmployeeSkillBody = z.object({
  skillId: id,
  proficiencyLevel: z.number().int().min(1).max(5),
  validFrom: dateString.nullable().optional(),
  validUntil: dateString.nullable().optional(),
}).refine((skill) => !skill.validFrom || !skill.validUntil || skill.validFrom <= skill.validUntil, {
  message: 'validUntil must not be before validFrom',
  path: ['validUntil'],
});
export type EmployeeSkillInput = z.infer<typeof addEmployeeSkillBody>;

export const createRoleBody = z.object({
  name: name.max(80),
  description: z.string().max(255).optional(),
  permissionCodes: z.array(permissionCode).optional(),
});

export const updateRoleBody = z.object({
  name: name.max(80).optional(),
  description: z.string().max(255).optional(),
  permissionCodes: z.array(permissionCode).optional(),
  /** Only `true`: the default moves to another role, it is never taken away. */
  isDefault: z.literal(true).optional(),
});

export const createOrgUnitBody = z.object({
  name,
  description: note.optional(),
  parentId: id.nullable().optional(),
  managerUserId: id.nullable().optional(),
});

export const updateOrgUnitBody = z.object({
  name: name.optional(),
  description: note.nullable().optional(),
  parentId: id.nullable().optional(),
  managerUserId: id.nullable().optional(),
  isActive: z.boolean().optional(),
});

export const addOrgMemberBody = z.object({
  userId: id,
  isPrimary: z.boolean().optional(),
});

export const createLoanBody = z.object({
  userId: id,
  fromOrgUnitId: id,
  toOrgUnitId: id,
  startDate: dateString,
  endDate: dateString,
  reason: note.optional(),
}).refine(dateOrder, DATE_ORDER_MESSAGE);

export const createPolicyExceptionBody = z.object({
  policyId: id,
  shiftId: id,
  // The one person the exception is for.
  userId: id,
  reason: note.nullable().optional(),
});

const policyHours = z.object({ hours: z.number().positive().max(168) });

/** The value each policy takes: what is saved, and what the rule reads. */
export const policyValues = {
  min_rest_hours: policyHours,
  max_hours_week: policyHours,
  /** The average holds in any run of this many weeks. */
  max_average_hours_week: policyHours.extend({ weeks: z.number().int().positive().max(52) }),
  /** The same for people who normally work at night, in hours a day over six days a week. */
  max_average_hours_night: z.object({ hours: z.number().positive().max(24), weeks: z.number().int().positive().max(52) }),
  max_consecutive_days: z.object({ days: z.number().int().positive().max(31) }),
  /** A shift longer than `hours` has a break of at least `minutes`. */
  required_break: z.object({ hours: z.number().positive().max(24), minutes: breakMinutes.positive() }),
  manual_assignment_locked: z.object({}),
  skill_required: z.object({ skillIds: idList.min(1) }),
};
const policyKey = z.object(policyValues).keyof();
const policyValue = z.record(z.string(), z.unknown());
export type PolicyKey = z.infer<typeof policyKey>;

/** Working-time limits are read from global policies only. */
const WORKING_TIME_POLICY_KEYS: PolicyKey[] = [
  'min_rest_hours',
  'max_hours_week',
  'max_average_hours_week',
  'max_average_hours_night',
  'max_consecutive_days',
  'required_break',
];
/** Checked when a person is put on a shift: the only policies that can have an exception. */
export const ASSIGNMENT_POLICY_KEYS: PolicyKey[] = ['manual_assignment_locked', 'skill_required'];

/** The policy keys that have an effect in a scope. */
export const policyKeysFor = (scopeType: string): PolicyKey[] =>
  scopeType === 'global' ? [...WORKING_TIME_POLICY_KEYS, ...ASSIGNMENT_POLICY_KEYS] : ASSIGNMENT_POLICY_KEYS;

/** Refuses a policy nothing would enforce: saved, it would look active while doing nothing. */
export const createPolicyBody = z.object({
  scopeType: z.enum(['global', 'org_unit', 'schedule', 'shift_template']),
  scopeId: id.nullable().optional(),
  policyKey,
  policyValue,
  description: note.nullable().optional(),
}).superRefine((policy, ctx) => {
  if (!policyKeysFor(policy.scopeType).includes(policy.policyKey)) {
    ctx.addIssue({ code: 'custom', path: ['policyKey'], message: 'This policy applies only with the global scope' });
  }
  if (policy.scopeType !== 'global' && !policy.scopeId) {
    ctx.addIssue({ code: 'custom', path: ['scopeId'], message: 'Required for this scope' });
  }
  const value = policyValues[policy.policyKey].safeParse(policy.policyValue);
  for (const { path, message } of value.error?.issues ?? []) {
    ctx.addIssue({ code: 'custom', path: ['policyValue', ...path], message });
  }
});

export const updatePolicyBody = z.object({
  scopeType: z.enum(['global', 'org_unit', 'schedule', 'shift_template']).optional(),
  scopeId: id.nullable().optional(),
  policyKey: policyKey.optional(),
  policyValue: policyValue.optional(),
  description: note.nullable().optional(),
  isActive: z.boolean().optional(),
});

/**
 * Every 2FA method type the registry can dispatch to (#586/#591) — kept in
 * lockstep with `TwoFactorMethodType` in `backend/src/services/TwoFactorMethodProvider.ts`,
 * which is the actual source of truth (a Zod-only definition here would be
 * one more place the set of methods could drift from what's registered).
 */
export const twoFactorMethodType = z.enum(['totp', 'webauthn', 'email']);

export const twoFactorSetupBody = z.object({
  methodType: twoFactorMethodType.optional(),
  /** Proof from a method already enabled, or a recovery code; required once there is one. */
  currentCode: z.string().min(1).optional(),
  currentMethodType: twoFactorMethodType.optional(),
});

export const twoFactorCodeBody = z.object({
  code: z.string().min(1, 'code is required'),
  methodType: twoFactorMethodType.optional(),
});

/** Requests a fresh challenge for an ALREADY-ENROLLED method, e.g. sending a new email code or issuing a WebAuthn assertion challenge. Authenticated — see twoFactorLoginChallengeBody for the pre-session equivalent used during login. */
export const twoFactorChallengeBody = z.object({
  methodType: twoFactorMethodType,
});

/** Same as twoFactorChallengeBody, but for a caller who hasn't finished logging in yet — carries credentials instead of relying on a session. */
export const twoFactorLoginChallengeBody = z.object({
  email: z.string().min(1, 'email is required'),
  password: z.string().min(1, 'password is required'),
  methodType: twoFactorMethodType,
});

/**
 * What an employee may set about their OWN scheduling.
 *
 * WHY THE WORKING-TIME LIMITS ARE NOT HERE. `maxHoursPerWeek`,
 * `minHoursPerWeek` and `maxConsecutiveDays` used to be part of this body, on
 * an endpoint (`PUT /preferences/me`) deliberately guarded by `authenticate`
 * alone because it is self-service. But those three are not preferences: they
 * are the working-time limits the optimizer enforces as HARD constraints, so
 * any employee could raise their own maximum weekly hours and consecutive
 * working days and the scheduler would then legitimately assign them more
 * work. In most jurisdictions those are legally bounded, which made it a
 * compliance exposure and not only an authorization one. The reverse was
 * quieter and just as wrong: lowering one's own limits silently removes
 * oneself from the schedulable pool.
 *
 * The mistake was structural rather than careless. The limits live in the
 * `user_preferences` table, and the table name asserts that everything in it
 * is a preference — so one endpoint, one schema
 * and one service method covered both, and the guard was chosen for the table
 * rather than for the fields.
 */
export const upsertOwnPreferencesBody = z.object({
  notes: note.nullable().optional(),
});

/** Part of the day a shift starts in: from 04:00, from 12:00, from 18:00. */
export const TIMES_OF_DAY = ['morning', 'afternoon', 'night'] as const;
export type TimeOfDay = (typeof TIMES_OF_DAY)[number];

/**
 * When a person would rather work, or rather not. Not a shift template: a
 * template belongs to one department, and people work in more than one.
 */
const shiftPreference = z.object({
  /** Of the day the shift starts; 0 is Sunday. */
  weekday: z.number().int().min(0).max(6),
  timeOfDay: z.enum(TIMES_OF_DAY),
  wish: z.enum(['preferred', 'avoided']),
});
export type ShiftPreference = z.infer<typeof shiftPreference>;

/** The whole list of a person: what it leaves out has no preference. */
export const shiftPreferencesBody = z.object({
  preferences: z
    .array(shiftPreference)
    .refine(
      (list) => new Set(list.map((p) => `${p.weekday} ${p.timeOfDay}`)).size === list.length,
      'A weekday and time of day must not repeat'
    ),
});
export type ShiftPreferences = z.infer<typeof shiftPreferencesBody>;

/**
 * What a manager may set about someone else's scheduling: the preferences
 * above plus the working-time limits. Used only by `PUT /preferences/:userId`,
 * which is gated on `preferences.manage`.
 *
 * These limits remain here rather than in a properly effective-dated
 * employment contract, which is the durable fix — a person moving from
 * full-time to part-time still overwrites the old value, so the schedule
 * generated last month appears to violate a limit that did not apply then.
 */
export const upsertPreferencesBody = upsertOwnPreferencesBody.extend({
  maxHoursPerWeek: hoursPerWeek.min(1).optional(),
  minHoursPerWeek: hoursPerWeek.optional(),
  maxConsecutiveDays: z.number().int().min(1).max(14).optional(),
});

export const moduleEnabledBody = z.object({
  isEnabled: z.boolean(),
  justification: note.nullable().optional(),
});

export const directoryFieldsBody = z.object({
  fields: z.array(z.object({
    key: z.string().max(64).regex(/^[A-Za-z0-9_-]+$/, 'Use letters, digits, "_" and "-" only'),
    value: note,
    isPublic: z.boolean(),
  })),
});

export const validateAssignmentBody = z.object({
  userId: id,
  shiftId: id,
});

/** The ISO 4217 codes the platform can format. */
export const CURRENCY_CODES = Intl.supportedValuesOf('currency');

const currencyRule = 'Use an ISO 4217 currency code';
export const currencyCode = z
  .string()
  .regex(/^[A-Z]{3}$/, currencyRule)
  .refine((code) => CURRENCY_CODES.includes(code), currencyRule);

export const updateCurrencyBody = z.object({
  currency: currencyCode,
});

/** A retention period, stored as text like every setting; 0 keeps the records. */
export const retentionMonths = z
  .string()
  .trim()
  .regex(/^\d{1,3}$/, 'A whole number of months is required')
  .refine((months) => Number(months) <= 240, 'At most 240 months');

export const updateSettingValueBody = z.object({
  value: z.string().max(2000),
});

export const loginBody = z.object({
  email: z.string().min(1, 'email is required'),
  password: z.string().min(1, 'password is required'),
  // Second-factor code/assertion (or a recovery code); required only when
  // the account has 2FA enabled. methodType selects which enrolled method
  // `code` is being verified against — defaults to 'totp' when omitted, so
  // a TOTP-only account never needs to send it.
  code: z.string().min(1).optional(),
  methodType: twoFactorMethodType.optional(),
});

export const passwordResetRequestBody = z.object({
  email: z.string().email(),
});

export const passwordResetConfirmBody = z.object({
  token: z.string().min(1, 'token is required'),
  password: newPassword,
});

export const passwordChangeBody = z.object({
  currentPassword: z.string().min(1, 'currentPassword is required'),
  newPassword,
});

/**
 * Body for `POST /auth/refresh` and `POST /auth/refresh/logout`, which read
 * the refresh token the same way. Every field is optional because the web
 * client sends none of them: its refresh token travels solely via the
 * path-scoped httpOnly cookie, exactly as before this endpoint accepted a
 * body at all. `refreshToken` is only consulted when the request also
 * carries the mobile-client signal (a native WebView cannot reliably rely on
 * the cookie jar reaching this endpoint) — on an ordinary web request it is
 * ignored even if present, which is what keeps the web path's cookie-only
 * contract unchanged.
 */
export const refreshBody = z.object({
  refreshToken: z.string().min(1).optional(),
});

export const optionalNotesBody = z.object({
  notes: note.nullable().optional(),
});

/** The target's response to a pending shift swap (#522) — accept routes it to the manager, decline ends it immediately. */
export const respondToShiftSwapBody = z.object({
  accepted: z.boolean(),
  notes: note.nullable().optional(),
});

export const bulkImportEmployeesBody = z.object({
  csv: z.string().min(1, 'csv is required'),
  orgUnitId: id,
  defaultPassword: newPassword.optional(),
  sendInvitation: z.boolean().optional(),
}).refine((data) => oneCredential(data.defaultPassword, data.sendInvitation), {
  message: ONE_CREDENTIAL_MESSAGE,
  path: ['defaultPassword'],
});

export const bulkImportShiftsBody = z.object({
  csv: z.string().min(1, 'csv is required'),
});

export const importVcardBody = z.object({
  vcf: z.string().min(1, 'vcf is required'),
  orgUnitId: id,
  defaultPassword: newPassword.optional(),
  sendInvitation: z.boolean().optional(),
}).refine((data) => oneCredential(data.defaultPassword, data.sendInvitation), {
  message: ONE_CREDENTIAL_MESSAGE,
  path: ['defaultPassword'],
});

export const importVcardPreviewBody = z.object({
  vcf: z.string().min(1, 'vcf is required'),
});

// ─── Schemas promoted from route files (single-source contract) ──────────────
// These lived next to their routers until the OpenAPI spec became generated
// from this package: every request shape the API accepts must be defined
// here so the generator (backend/scripts/generate-openapi.ts) and both apps
// read one truth. Route files import them, optionally under local aliases.

export const assignRoleBody = z.object({
  roleId: id,
  scopeOrgUnitId: id.nullable().optional(),
  expiresAt: timestamp.nullable().optional(),
  justification: note.nullable().optional(),
});

export const bulkAssignRoleBody = z.object({
  roleId: id,
  userIds: idList.min(1).max(500),
  scopeOrgUnitId: id.nullable().optional(),
  expiresAt: timestamp.nullable().optional(),
  justification: note.nullable().optional(),
});

export const RESPONSIBILITY_SUBJECT_TYPES = ['org_unit', 'department', 'role', 'all'] as const;

export const responsibilityRuleCreateBody = z.object({
  subjectType: z.enum(RESPONSIBILITY_SUBJECT_TYPES),
  subjectId: id.nullable().optional(),
  permissionCode,
  responsibleOrgUnitId: id,
  delegatedToRoleId: id.nullable().optional(),
  description: note.nullable().optional(),
});

export const responsibilityRuleUpdateBody = z.object({
  subjectType: z.enum(RESPONSIBILITY_SUBJECT_TYPES).optional(),
  subjectId: id.nullable().optional(),
  permissionCode: permissionCode.optional(),
  responsibleOrgUnitId: id.optional(),
  delegatedToRoleId: id.nullable().optional(),
  description: note.nullable().optional(),
  isActive: z.boolean().optional(),
});

export const responsibilityRuleBulkBody = z.object({
  subjectType: z.enum(RESPONSIBILITY_SUBJECT_TYPES),
  subjectIds: idList.max(200).optional(),
  permissionCodes: z.array(permissionCode).min(1).max(50),
  responsibleOrgUnitId: id,
  delegatedToRoleId: id.nullable().optional(),
  description: note.nullable().optional(),
});

export const pendingApprovalDelegateBody = z.object({
  targetUserId: id,
});

// approve/reject accept an optional free-text note; validated so the
// generated OpenAPI documents exactly what the API enforces.
export const pendingApprovalDecisionBody = z.object({
  note: note.nullable().optional(),
});

/**
 * Employment contracts. Every limit is optional and nullable because `null`
 * means "this contract does not constrain it" — distinct from zero, and from
 * omitting the field on an update.
 */
const contractLimitFields = {
  maxHoursPerWeek: hoursPerWeek.min(1).nullable().optional(),
  minHoursPerWeek: hoursPerWeek.nullable().optional(),
  maxHoursPerDay: z.number().int().positive().max(24).nullable().optional(),
  maxConsecutiveDays: z.number().int().positive().max(31).nullable().optional(),
  minHoursBetweenShifts: z.number().int().nonnegative().max(24).nullable().optional(),
  /**
   * Consecutive days off guaranteed at least once per rolling 7-day window.
   * Bounded at 7 because a longer block cannot fit in the window it is
   * measured over — asking for 8 would be unsatisfiable by construction.
   */
  minConsecutiveDaysOff: z.number().int().positive().max(7).nullable().optional(),
  /**
   * Minimum total days off per 7-day reference period, independent of how
   * they're distributed — a rate, not an absolute count, prorated against
   * whatever period a schedule actually spans. Bounded at 7 for the same
   * reason as `minConsecutiveDaysOff`: a rate above the reference period it's
   * measured against is unsatisfiable by construction.
   */
  minDaysOffPerPeriod: z.number().int().positive().max(7).nullable().optional(),
  /** People on it normally work at night. */
  nightWork: z.boolean().optional(),
};

export const createEmploymentContractBody = z.object({
  name: shortString,
  description: note.nullable().optional(),
  ...contractLimitFields,
});

export const updateEmploymentContractBody = z.object({
  name: shortString.optional(),
  description: note.nullable().optional(),
  isActive: z.boolean().optional(),
  ...contractLimitFields,
});

/**
 * The skills catalogue.
 *
 * `isActive` is on the update body and not on create: a skill is created to be
 * used, and offering "create it already retired" would be a state with no
 * purpose that someone would eventually reach by accident.
 */
export const createSkillBody = z.object({
  name: shortString,
  description: note.nullable().optional(),
});

export const updateSkillBody = z.object({
  name: shortString.optional(),
  description: note.nullable().optional(),
  isActive: z.boolean().optional(),
});

/**
 * Hide retired skills, for pickers that should only offer usable ones.
 *
 * NOT `z.coerce.boolean()`. Coercion follows JavaScript truthiness, and a query
 * string is always a string — so `?activeOnly=false` parses as TRUE and does
 * the exact opposite of what it says, silently. `'true'`/`'false'` are matched
 * literally instead, and anything else is a 400 rather than a guess.
 */
export const skillListQuery = z.object({
  activeOnly: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
});

/**
 * Pairing rules: relationships between two named people that constrain who may
 * share a shift.
 *
 * `kind` is not optional and has no default on purpose. `apart` and `requires`
 * are opposites, and the cost of getting one silently is a schedule that keeps
 * two people together who must be separated — a request that does not say
 * which it means should be rejected rather than guessed.
 *
 * `reason` is free text and stays optional: some rules are a matter of record
 * ("cannot operate the till unsupervised") and some are a matter nobody should
 * be required to write down. Who may READ it is decided by the router, not
 * here — see `employeePairings.ts`.
 */
export const createEmployeePairingBody = z.object({
  userId: id,
  otherUserId: id,
  kind: z.enum(['apart', 'requires']),
  reason: note.nullable().optional(),
});

/**
 * Only the reason is editable. Changing who a rule is about, or which way it
 * runs, is a different rule — expressing that as an update would let an `apart`
 * become a `requires` in place, keeping the row's history and audit trail while
 * inverting what it means.
 */
export const updateEmployeePairingBody = z.object({
  reason: note.nullable(),
});

/** Narrow the list to the rules involving one person, in either direction. */
export const employeePairingListQuery = z.object({
  userId: positiveInt.optional(),
});

/**
 * A person's contract for a period, assigned or corrected. `effectiveTo` omitted or null
 * means open-ended — the contract in force until something replaces it.
 */
export const assignEmploymentContractBody = z.object({
  contractId: id,
  effectiveFrom: dateString,
  effectiveTo: dateString.nullable().optional(),
});

// ── SSO providers ────────────────────────────────────────────────────────────

/**
 * Shared limits for an SSO provider's configuration fields. `.url()` on every
 * endpoint URL, since a malformed one fails at login time in a way that is
 * hard to diagnose from the outside — better to reject it at configuration
 * time.
 */
const ssoProviderFields = {
  name: shortString,
  // Never empty: token verification skips the issuer check without one.
  issuer: z.string().min(1).max(255),
  clientId: z.string().min(1).max(255),
  clientSecret: z.string().min(1).max(255),
  authorizationUrl: url,
  tokenUrl: url,
  jwksUrl: url,
  jitProvisioningEnabled: z.boolean().optional(),
  /** Accept an address the provider says nothing about; one it calls unverified is still refused. */
  trustsEmails: z.boolean().optional(),
  defaultRoleId: id.nullable().optional(),
};

export const createSsoProviderBody = z.object(ssoProviderFields);

export const updateSsoProviderBody = z.object({
  ...ssoProviderFields,
  name: shortString.optional(),
  issuer: z.string().min(1).max(255).optional(),
  clientId: z.string().min(1).max(255).optional(),
  clientSecret: z.string().min(1).max(255).optional(),
  authorizationUrl: url.optional(),
  tokenUrl: url.optional(),
  jwksUrl: url.optional(),
  isActive: z.boolean().optional(),
});

/**
 * The identity provider's own redirect back to the callback endpoint.
 * Both are genuinely optional at the schema level — an IdP can redirect back
 * with neither (a user cancelling consent) or with `error`/`error_description`
 * instead, and the route itself is what refuses a missing one.
 */
export const ssoCallbackQuery = z.object({
  code: z.string().max(2048).optional(),
  state: z.string().max(255).optional(),
});

// ── Cost plans ───────────────────────────────────────────────────────────────

/**
 * A cost plan target, as the admin API accepts it: a fixed labor-cost figure
 * for one department over one period, not derived from headcount or
 * contracted hours. `startDate`/`endDate` follow the same period convention
 * `schedules` already uses, so a caller who knows one knows the other.
 */
export const costPlanBody = z.object({
  departmentId: id,
  startDate: dateString,
  endDate: dateString,
  targetAmount: money,
}).refine(dateOrder, DATE_ORDER_MESSAGE);

export const costPlanUpdateBody = z.object({
  targetAmount: money,
});

export const costPlanIdParam = z.object({ id: pathId });

export const costPlanListQuery = z.object({
  departmentId: positiveInt.optional(),
});

// ── Translation overrides ───────────────────────────────────────────────────

/**
 * A translation-override row's own fields. `overrides` is the whole
 * `Record<string, string>` map for one locale in a single JSON
 * column — matching the frontend's `applyOrganizationOverrides(locale,
 * overrides)` signature exactly, rather than one row per key.
 */
const translationOverrideFields = {
  locale: z.string().min(2).max(10),
  overrides: z.record(z.string().min(1).max(200), z.string().max(2000)),
};

export const createTranslationOverrideBody = z.object(translationOverrideFields);

export const updateTranslationOverrideBody = z.object({
  overrides: z.record(z.string().min(1).max(200), z.string().max(2000)),
});

export const translationOverrideQuery = z.object({
  locale: z.string().min(2).max(10),
});
