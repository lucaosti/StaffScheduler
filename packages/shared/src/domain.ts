/**
 * Shared domain types — the entities both the API and the UI speak about.
 *
 * WHY THIS FILE EXISTS: these types were declared twice, by hand, in
 * `backend/src/types/index.ts` and `frontend/src/types/index.ts`. That is the
 * duplication this package was created to remove, and it had already drifted in
 * practice, so the two sides were quietly modelling the same entity
 * differently. Declaring them once here makes divergence a compile error
 * instead of a runtime surprise.
 *
 * WHY TIMESTAMPS ARE `Timestamp = string | Date`: the single systematic
 * difference between the two old copies was the timestamp representation — the
 * backend receives `Date` objects from mysql2, the frontend receives ISO
 * strings over JSON. Rather than pick one and force casts on the other side (or
 * introduce a generic that infects every consumer), the shared type admits
 * both. Consumers that need a concrete type narrow at the point of use. A
 * calendar day is not a moment: it is a `YYYY-MM-DD` string on both sides.
 *
 * Both `types/index.ts` barrels re-export these, so no call site had to change
 * when they moved here.
 *
 * WHY ZOD SCHEMAS RATHER THAN PLAIN INTERFACES: the interfaces alone removed
 * the duplication between the two apps but left a third copy — the
 * hand-written `components.schemas` in openapi.json — which nothing compared
 * against them, and which had drifted into describing an older model
 * (`User.role`, which the API has never sent; `Permission.category`/`key`
 * instead of `code`/`resource`/`action`; `Role.isBuiltin` instead of
 * `isSystem`). Declaring each entity once as a Zod schema and deriving both
 * the TypeScript type (`z.infer`) and the OpenAPI component from it makes that
 * third copy generated too, so it cannot state something the types do not.
 *
 * @author Luca Ostinelli
 */

import { z } from 'zod';

/**
 * A point in time as it appears on either side of the wire: a `Date` when it
 * came from the database driver, an ISO string when it came from JSON.
 */
/**
 * A point in time on either side of the wire, tagged so the OpenAPI generator
 * can publish the wire form.
 *
 * The schema is the union because that is what the in-memory type genuinely
 * is: mysql2 hands the backend `Date` objects, JSON gives the frontend
 * strings, and `z.infer` must reflect both or every consumer that formats a
 * `Date` stops compiling. But over the wire a timestamp is *always* a string,
 * and `z.date()` has no JSON Schema form precisely because there is nothing
 * truthful to emit for it. The `TIMESTAMP_JSON_SCHEMA` marker lets the
 * generator replace this node with `{ type: 'string', format: 'date-time' }`
 * rather than fail or publish a lie — the one place where the published shape
 * and the in-process type legitimately differ.
 */
export const TIMESTAMP_JSON_SCHEMA = { type: 'string', format: 'date-time' } as const;
export const timestamp = z
  .union([z.string(), z.date()])
  // Marked with a plain key rather than `id`: an `id` makes Zod hoist the node
  // into a local `$defs`, which openapi-typescript cannot resolve.
  .meta({ wireFormat: 'timestamp' });
export type Timestamp = z.infer<typeof timestamp>;

/** A fixed capability code that application code checks (data, not behaviour). */
export const permissionSchema = z.object({
  id: z.number().int(),
  code: z.string(),
  resource: z.string(),
  action: z.string(),
  description: z.string().optional(),
});
export type Permission = z.infer<typeof permissionSchema>;

/** A configurable bundle of permissions. System roles cannot be deleted. */
export const roleSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  description: z.string().optional(),
  isSystem: z.boolean(),
  /** The role an account gets when it is created without one; at most one role has it. */
  isDefault: z.boolean(),
  permissions: z.array(z.string()).optional(),
  createdAt: timestamp.optional(),
  updatedAt: timestamp.optional(),
});
export type Role = z.infer<typeof roleSchema>;

/** A role granted to a user, optionally scoped to an org unit and time-bound. */
export const userRoleAssignmentSchema = z.object({
  roleId: z.number().int(),
  roleName: z.string(),
  scopeOrgUnitId: z.number().int().nullable().optional(),
  expiresAt: timestamp.nullable().optional(),
});
export type UserRoleAssignment = z.infer<typeof userRoleAssignmentSchema>;

/**
 * A single time slot within a schedule, as the API returns it.
 *
 * WHY THIS SHAPE: the two hand-written copies disagreed on more than dates. The
 * frontend made `scheduleId`, `departmentId`, `minStaff` and `maxStaff`
 * optional, declared `requiredSkills` as `string[]` where the backend used
 * `Skill[]`, and carried a block of "legacy" fields (`minimumStaff`,
 * `maximumStaff`, `department`, `position`, `rolesRequired`, `specialType`,
 * `priority`, `location`, …). An audit of the frontend showed every one of those
 * legacy fields was either never read or read only as a `??` fallback for a
 * field the API always sends — so they described a shape the server never
 * produced, and the optional markers made call sites defend against absences
 * that cannot happen.
 *
 * This interface is therefore the API's actual contract: required where the
 * server always sends a value. What only a single-shift read adds
 * (`requiredSkills`, `assignments`) stays on the backend's own type, which
 * extends this one, so the shared fields cannot drift.
 */
export const shiftSchema = z.object({
  id: z.number().int(),
  scheduleId: z.number().int(),
  scheduleName: z.string().optional(),
  departmentId: z.number().int(),
  departmentName: z.string().optional(),
  templateId: z.number().int().optional(),
  templateName: z.string().optional(),
  /** Calendar date, `YYYY-MM-DD`. */
  date: z.string(),
  /** `HH:MM` (24h). */
  startTime: z.string(),
  /** `HH:MM` (24h). */
  endTime: z.string(),
  /** Unpaid minutes inside the shift, not counted in its hours. */
  breakMinutes: z.number().int(),
  minStaff: z.number().int(),
  maxStaff: z.number().int(),
  assignedStaff: z.number().int(),
  status: z.enum(['open', 'assigned', 'confirmed', 'cancelled']),
  notes: z.string().nullable().optional(),
  createdAt: timestamp.optional(),
  updatedAt: timestamp.optional(),
});
export type Shift = z.infer<typeof shiftSchema>;

/**
 * A period-based plan for a department, as the API returns it.
 *
 * The frontend copy additionally declared `description?`, which the API never
 * sends — the server persists that value as `notes` (the create/update service
 * already maps one to the other). The backend-only `departmentOrgUnitId` stays
 * on the backend type, which extends this one.
 */
export const scheduleSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  /** Calendar date, `YYYY-MM-DD`. */
  startDate: z.string(),
  /** Calendar date, `YYYY-MM-DD`. */
  endDate: z.string(),
  status: z.enum(['draft', 'published', 'archived']),
  departmentId: z.number().int().optional(),
  departmentName: z.string().optional(),
  createdBy: z.number().int().optional(),
  createdByName: z.string().optional(),
  publishedBy: z.number().int().optional(),
  publishedAt: timestamp.optional(),
  /** Counted when one schedule is read, and left out of the lists. */
  totalShifts: z.number().int().optional(),
  totalAssignments: z.number().int().optional(),
  notes: z.string().nullable().optional(),
  /**
   * The schedule this one continues from, when a manager has chosen one.
   *
   * `null` does not mean "no predecessor" — it means the server resolves the
   * default, the most recent published schedule for the department. The
   * distinction matters to the UI, which must show "default" rather than
   * "none".
   */
  previousScheduleId: z.number().int().nullable().optional(),
  createdAt: timestamp.optional(),
  updatedAt: timestamp.optional(),
});
export type Schedule = z.infer<typeof scheduleSchema>;

/**
 * A person with a system account, as the API returns it.
 *
 * WHY THE OLD FRONTEND COPY WAS A PROBLEM, beyond duplication: it declared
 * `passwordHash`, `salt`, `resetToken`, `resetTokenExpiry` and
 * `notificationToken` on a type consumed by the browser. Nothing read them
 * (verified), but declaring credential fields on a client-side model invites
 * code that does, and quietly asserts that the API might send them — which it
 * must never do. They are gone.
 *
 * It also declared `role?: string`, which the API does not send: authorisation
 * is the RBAC model (`roles`, plus flattened `permissions`). Anything rendering
 * `user.role` was rendering `undefined`.
 *
 * Backend-only enrichments (`permissionScopes`, `departments`, `skills`,
 * `preferences`, …) stay on the backend type, which extends this one.
 */
export const userSchema = z.object({
  id: z.number().int(),
  email: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  employeeId: z.string().optional(),
  phone: z.string().optional(),
  position: z.string().optional(),
  /** Null when not set; absent when the caller may not see it, like `lastLogin` and `twoFactorEnabled` (`AccessPolicy.hidePrivate`). */
  hourlyRate: z.number().nullable().optional(),
  isActive: z.boolean(),
  /**
   * Whether two-factor authentication is enabled on the account.
   *
   * The FLAG, never the secret — that stays on the server. It is here because
   * the enrolment screen has to say whether 2FA is already on, and without it
   * the feature was unreachable from the application despite every endpoint
   * existing.
   */
  twoFactorEnabled: z.boolean().optional(),
  /** Null until the first sign-in. */
  lastLogin: timestamp.nullable().optional(),
  /** Roles assigned to the user, each optionally scoped to an org unit. */
  roles: z.array(userRoleAssignmentSchema).optional(),
  /** Flattened, de-duplicated effective permission codes (e.g. `schedule.manage`). */
  permissions: z.array(z.string()).optional(),
  createdAt: timestamp.optional(),
  updatedAt: timestamp.optional(),
  /** When the personal data was erased; such an account is anonymous and stays inactive. */
  erasedAt: timestamp.optional(),
  /** Shifts ahead that deactivating the account would leave without the person. Only on `GET /users/{id}`. */
  futureShifts: z.number().int().min(0).optional(),
  /** The same for on-call periods. */
  futureOnCallPeriods: z.number().int().min(0).optional(),
});
export type User = z.infer<typeof userSchema>;

/**
 * A department, as the API returns it.
 *
 * The hand-written component published `memberCount`, a field that exists
 * nowhere in the codebase — the real one is `employeeCount` — so any client
 * generated from it carried a property that was always `undefined`. Same class
 * as `User.role`.
 */
export const departmentSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  description: z.string().optional(),
  managerId: z.number().int().optional(),
  managerName: z.string().optional(),
  /** Parent org-unit FK. Absent when the department is not linked to one. */
  orgUnitId: z.number().int().optional(),
  isActive: z.boolean(),
  employeeCount: z.number().int().optional(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type Department = z.infer<typeof departmentSchema>;

export const geoPointSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});
export type GeoPoint = z.infer<typeof geoPointSchema>;

export const geofenceSchema = z.object({
  id: z.number().int(),
  departmentId: z.number().int(),
  name: z.string(),
  polygon: z.array(geoPointSchema),
  isActive: z.boolean(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type Geofence = z.infer<typeof geofenceSchema>;

export const kioskDeviceSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  departmentId: z.number().int(),
  isActive: z.boolean(),
  createdAt: timestamp,
  lastUsedAt: timestamp.nullable(),
});
export type KioskDevice = z.infer<typeof kioskDeviceSchema>;

/**
 * A scoped business policy.
 *
 * The hand-written component described a different model entirely —
 * `key`/`label`/`value`/`valueType`/`category` — where the service has always
 * had `scopeType`/`scopeId`/`policyKey`/`policyValue`/`imposedByUserId`.
 */
export const policySchema = z.object({
  id: z.number().int(),
  scopeType: z.enum(['global', 'org_unit', 'schedule', 'shift_template']),
  scopeId: z.number().int().nullable(),
  scopeName: z.string().nullable(),
  policyKey: z.string(),
  /** Shape depends on policyKey; see `policyValues` in schemas.ts. */
  policyValue: z.unknown(),
  /** The skills of a `skill_required` policy. */
  skillNames: z.string().nullable(),
  description: z.string().nullable(),
  imposedByUserId: z.number().int(),
  imposedByName: z.string(),
  isActive: z.boolean(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type Policy = z.infer<typeof policySchema>;

/**
 * A cost plan: the fixed labor-cost target an administrator set for one
 * department over one period, compared against the actual cost computed
 * from `shift_assignments` / `users.hourly_rate`.
 */
export const costPlanSchema = z.object({
  id: z.number().int(),
  departmentId: z.number().int(),
  startDate: z.string(),
  endDate: z.string(),
  targetAmount: z.number(),
  setByUserId: z.number().int(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type CostPlan = z.infer<typeof costPlanSchema>;

/** What a period of vacation uses of one year's leave. */
export const leaveYearSchema = z.object({
  year: z.number().int(),
  /** Null while nobody has set one. */
  entitlement: z.number().nullable(),
  /** Days of approved vacation in the year. */
  taken: z.number(),
  /** Days this period uses in the year. */
  requested: z.number(),
});
export type LeaveYear = z.infer<typeof leaveYearSchema>;

/**
 * A time-off request.
 *
 * The hand-written component published `reviewedBy`, which does not exist —
 * the reviewer FK is `reviewerId` — and omitted `reviewedAt`, `reviewNotes`
 * and `unavailabilityId`.
 */
export const timeOffRequestSchema = z.object({
  id: z.number().int(),
  userId: z.number().int(),
  userName: z.string(),
  startDate: z.string(),
  endDate: z.string(),
  /** The hours away when it takes a part of one day, null for whole days. */
  startTime: z.string().nullable(),
  endTime: z.string().nullable(),
  type: z.enum(['vacation', 'sick', 'personal', 'other']),
  reason: z.string().nullable(),
  status: z.enum(['pending', 'approved', 'rejected', 'cancelled']),
  /** Only on lists: the open step the caller may decide, null when it is not theirs. */
  pendingApprovalId: z.number().int().nullable().optional(),
  /** Only on lists, for a pending vacation request: what it uses of each year's leave. */
  leave: z.array(leaveYearSchema).optional(),
  reviewerId: z.number().int().nullable(),
  reviewedAt: timestamp.nullable(),
  reviewNotes: z.string().nullable(),
  /** Set when an approved request materialised an unavailability row. */
  unavailabilityId: z.number().int().nullable(),
  /** Only on the response that approved the absence: the shifts it left open. */
  uncoveredShifts: z
    .array(
      z.object({
        shiftId: z.number().int(),
        date: z.string(),
        startTime: z.string(),
        endTime: z.string(),
        departmentName: z.string(),
      })
    )
    .optional(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type TimeOffRequest = z.infer<typeof timeOffRequestSchema>;

/** Days a person declared they cannot work. */
export const unavailabilitySchema = z.object({
  id: z.number().int(),
  userId: z.number().int(),
  userName: z.string(),
  startDate: z.string(),
  endDate: z.string(),
  reason: z.string().nullable(),
});
export type Unavailability = z.infer<typeof unavailabilitySchema>;

/**
 * A node in the organisational tree.
 *
 * The hand-written component omitted `description`, `managerUserId`,
 * `isActive`, `createdAt` and `updatedAt` — an incompleteness rather than a
 * falsehood, but one that left half the entity invisible to any generated
 * client.
 */
export const orgUnitSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  description: z.string().nullable(),
  parentId: z.number().int().nullable(),
  managerUserId: z.number().int().nullable(),
  managerName: z.string().nullable(),
  isActive: z.boolean(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type OrgUnit = z.infer<typeof orgUnitSchema>;

const swapShiftSchema = z.object({
  date: z.string(),
  startTime: z.string(),
  endTime: z.string(),
  departmentName: z.string(),
});

/**
 * A proposed swap of two assignments between two employees.
 *
 * WHY `pending_target` IS A SEPARATE STATE FROM `pending` (#522). A swap used
 * to go straight from creation to manager approval — the target employee was
 * never asked, and discovered the swap by finding themselves working a
 * different day. `pending_target` is the state before the target has
 * responded; `pending` now means "target accepted, awaiting manager." The
 * status enum previously published `'rejected'`, which the API has never
 * actually returned — the real value is `'declined'`, corrected here rather
 * than left to drift further now that the swap flow is being touched anyway.
 */
export const shiftSwapRequestSchema = z.object({
  id: z.number().int(),
  requesterUserId: z.number().int(),
  requesterName: z.string(),
  requesterAssignmentId: z.number().int(),
  /** The shift each person gives, also after the swap is approved. */
  requesterShift: swapShiftSchema,
  targetUserId: z.number().int(),
  targetName: z.string(),
  targetAssignmentId: z.number().int(),
  targetShift: swapShiftSchema,
  status: z.enum(['pending_target', 'pending', 'approved', 'declined', 'cancelled']),
  /** Only on lists: the open step the caller may decide, null when it is not theirs. */
  pendingApprovalId: z.number().int().nullable().optional(),
  /** Set only once `status` is `declined` — distinguishes the target refusing from the manager refusing, since they mean different things to the requester. */
  declinedBy: z.enum(['target', 'manager']).nullable(),
  notes: z.string().nullable(),
  reviewerId: z.number().int().nullable(),
  reviewedAt: timestamp.nullable(),
  reviewNotes: z.string().nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type ShiftSwapRequest = z.infer<typeof shiftSwapRequestSchema>;

/**
 * One append-only audit record.
 *
 * The hand-written component omitted precisely the substance of the trail —
 * who acted (`userId`), on whose behalf (`onBehalfOfUserId`), with what
 * `justification`, from where (`ipAddress`, `userAgent`), under which
 * `requestId`, and the `beforeSnapshot`/`afterSnapshot` pair that makes a
 * record reconstructable. A consumer reading the published contract would
 * conclude the audit log carries far less than it does.
 */
export const auditLogEntrySchema = z.object({
  id: z.number().int(),
  userId: z.number().int().nullable(),
  /** Set when the action was performed for another user (proxy / approval). */
  onBehalfOfUserId: z.number().int().nullable(),
  action: z.string(),
  entityType: z.string().nullable(),
  entityId: z.number().int().nullable(),
  description: z.string().nullable(),
  justification: z.string().nullable(),
  beforeSnapshot: z.record(z.string(), z.unknown()).nullable().optional(),
  afterSnapshot: z.record(z.string(), z.unknown()).nullable().optional(),
  ipAddress: z.string().nullable(),
  userAgent: z.string().nullable(),
  /** Correlates the record with the request that produced it. */
  requestId: z.string().nullable(),
  createdAt: timestamp,
});
export type AuditLogEntry = z.infer<typeof auditLogEntrySchema>;

/**
 * One employee assigned to one shift, as the API returns it.
 *
 * The hand-written component was already accurate; deriving it removes the
 * last domain entity from the hand-maintained surface, leaving only the
 * envelope types (`ApiSuccess`, `ApiError`, `PaginationMeta`), which describe
 * the response wrapper rather than a domain entity and have no schema to
 * derive from.
 */
export const shiftAssignmentSchema = z.object({
  id: z.number().int(),
  shiftId: z.number().int(),
  userId: z.number().int(),
  userName: z.string().optional(),
  userEmail: z.string().optional(),
  /** Calendar date, `YYYY-MM-DD`. */
  shiftDate: z.string().optional(),
  startTime: z.string().optional(),
  endTime: z.string().optional(),
  departmentId: z.number().int().optional(),
  departmentName: z.string().optional(),
  status: z.enum(['pending', 'confirmed', 'cancelled', 'completed']),
  assignedAt: timestamp,
  confirmedAt: timestamp.optional(),
  notes: z.string().optional(),
});
export type ShiftAssignment = z.infer<typeof shiftAssignmentSchema>;

const shiftPersonSchema = z.object({ shiftId: z.number().int(), userId: z.number().int() });

/** A re-plan of a published schedule, waiting for a decision or already decided. */
export const replanProposalSchema = z.object({
  id: z.number().int(),
  scheduleId: z.number().int(),
  proposedBy: z.number().int().nullable(),
  status: z.enum(['pending', 'applied', 'rejected', 'superseded']),
  engine: z.string(),
  payload: z.object({
    /** The whole solved plan, not only what it changes. */
    assignments: z.array(shiftPersonSchema),
    brokenCommitments: z.array(shiftPersonSchema),
    keptCommitments: z.number().int(),
    totalShifts: z.number().int(),
  }),
  /** Who the payload names; only a schedule's list of proposals has it. */
  people: z.array(z.object({ id: z.number().int(), name: z.string() })).optional(),
  decidedBy: z.number().int().nullable(),
  decisionReason: z.string().nullable(),
  createdAt: z.string(),
});
export type ReplanProposal = z.infer<typeof replanProposalSchema>;

/** A skill a person holds; `id` is the skill's, level 1 is the lowest and 5 the highest. */
export const employeeSkillSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  description: z.string().nullable(),
  proficiencyLevel: z.number().int(),
  /** First and last day the skill holds; null leaves that end open. */
  validFrom: z.string().nullable(),
  validUntil: z.string().nullable(),
});
export type EmployeeSkill = z.infer<typeof employeeSkillSchema>;

/** A person on a shift, as the schedule grid shows them. */
const scheduleAssignmentSchema = shiftAssignmentSchema
  .pick({ id: true, shiftId: true, userId: true, status: true })
  .extend({ userName: z.string(), shiftDate: z.string() });
export type ScheduleAssignment = z.infer<typeof scheduleAssignmentSchema>;

/**
 * What `GET /schedules/:id/shifts` returns. Shift dates are plain `YYYY-MM-DD`
 * strings, not timestamps, so the grid's day columns do not depend on the
 * server's timezone.
 */
export const scheduleWithShiftsSchema = scheduleSchema.extend({
  shifts: z.array(
    shiftSchema.extend({ date: z.string(), assignments: z.array(scheduleAssignmentSchema) })
  ),
});
export type ScheduleWithShifts = z.infer<typeof scheduleWithShiftsSchema>;

/** A person of the department, or on loan to it, who is not on the shift. */
export const availableEmployeeSchema = z.object({
  userId: z.number().int(),
  firstName: z.string(),
  lastName: z.string(),
  email: z.string(),
  /** Why the shift cannot be given to them; null when it can. */
  unavailableReason: z.string().nullable(),
});
export type AvailableEmployee = z.infer<typeof availableEmployeeSchema>;

/** A shift still short of people that the caller can take. */
export const openShiftSchema = z.object({
  id: z.number().int(),
  date: z.string(),
  startTime: z.string(),
  endTime: z.string(),
  departmentName: z.string(),
});
export type OpenShift = z.infer<typeof openShiftSchema>;

export interface OpenShifts {
  shifts: OpenShift[];
  /** True when there were more than were checked, so the list is a prefix. */
  truncated: boolean;
}

/** What a generation run did, and how good its schedule is. */
export const generationResultSchema = z.object({
  scheduleId: z.number().int(),
  assignmentsCreated: z.number().int(),
  totalShifts: z.number().int(),
  /** Filled share of the seats the schedule requires, rounded down so that only a full schedule reads 100. */
  coveragePercentage: z.number().int(),
  /** `PROPOSED`: the schedule was published, so the run recorded a plan for approval instead of writing it. */
  status: z.string(),
  proposalId: z.number().int().optional(),
  proposedAssignments: z.number().int().optional(),
  /** The engine that actually produced this schedule. */
  engine: z.enum(['or-tools', 'greedy']),
  /** Set with or-tools: OPTIMAL is proven, FEASIBLE is the best one found when the time limit stopped the search. */
  solverStatus: z.enum(['OPTIMAL', 'FEASIBLE']).optional(),
  /** Relative distance from the best objective still possible: 0 when OPTIMAL, and it can exceed 1. */
  optimalityGap: z.number().optional(),
  /** Shifts the generated plan leaves below their minimum staff. */
  understaffedShifts: z.array(z.object({ shiftId: z.number().int(), missing: z.number().int() })),
  /** Shifts the generated plan leaves without the qualified people a skill requires. */
  qualifiedStaffShortfalls: z.array(
    z.object({
      shiftId: z.number().int(),
      skill: z.string(),
      level: z.number().int(),
      missing: z.number().int(),
    })
  ),
  /** People whose other work already exceeds a limit, so the run could not use them. */
  overCommittedEmployees: z.array(
    z.object({ userId: z.number().int(), rule: z.string(), detail: z.string() })
  ),
  /** Reported next to the broken ones: an empty broken list alone could mean the diff was never computed. */
  keptCommitments: z.number().int(),
  /** Published assignments this run had to break: someone was told they were working and now is not. */
  brokenCommitments: z.array(z.object({ userId: z.number().int(), shiftId: z.number().int() })),
  /**
   * True when or-tools was requested but the greedy schedule was used, or when
   * the compliance check withheld assignments (#963). False for a greedy draft
   * chosen on purpose.
   */
  degraded: z.boolean(),
  degradedReason: z.string().optional(),
});
export type GenerationResult = z.infer<typeof generationResultSchema>;

/** A soft rule that one person's assignments on a schedule break. */
export const softRuleBreachSchema = z.object({
  rule: z.enum(['consecutiveDaysOff', 'daysOff', 'restAfterNight', 'weekendsInARow', 'nightsInARow', 'weeklyHours']),
  userId: z.number().int(),
  userName: z.string(),
  /** The first day of the week, or the day of the shift, the breach is about; null when it is the whole schedule. */
  date: z.string().nullable(),
  /** What the rule asks for, and what the person has: days, hours or schedules in a row. */
  required: z.number(),
  actual: z.number(),
});
export type SoftRuleBreach = z.infer<typeof softRuleBreachSchema>;

/**
 * The envelope every paginated listing returns alongside `data`.
 *
 * The hand-written component published `limit` and `totalPages` while
 * `sendPaginated` has always emitted `pageSize` and `pages` — two fields that
 * never arrive and two that arrive undocumented, on the envelope of every
 * paginated response in the API.
 *
 * It survived the phantom-field guard because that check asks whether a name
 * exists anywhere in the source, not whether it belongs to this entity:
 * `limit` appears everywhere, and `totalPages` appeared in a second,
 * unused pagination helper whose shape differed. Deriving the component
 * removes the ambiguity — the comparison becomes exact rather than textual.
 */
export const paginationMetaSchema = z.object({
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  pages: z.number().int(),
});
export type PaginationMeta = z.infer<typeof paginationMetaSchema>;

export const webhookSubscriptionSchema = z.object({
  id: z.number().int(),
  url: z.string(),
  eventTypes: z.array(z.enum(['schedule.published', 'assignment.confirmed', 'approval.decided'])),
  isActive: z.boolean(),
  createdAt: timestamp,
});
export type WebhookSubscription = z.infer<typeof webhookSubscriptionSchema>;
