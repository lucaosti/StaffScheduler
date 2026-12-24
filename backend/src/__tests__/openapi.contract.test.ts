/**
 * OpenAPI contract tests.
 *
 * These guard the boundary between the published contract
 * (`openapi/openapi.json`, whose request bodies are generated from the shared
 * Zod schemas) and the code that must honour it. They run in the normal Jest
 * suite — no database — so every push exercises them, and they catch three
 * distinct failure modes the generator alone cannot:
 *
 *  1. A request-body schema in the spec that is not valid JSON Schema
 *     draft-2020-12 (a generation bug, a bad hand-edit, or a Zod construct
 *     that emits something Ajv rejects). Every documented body is compiled
 *     with Ajv here, so an unusable schema fails loudly instead of silently
 *     shipping to consumers of the spec.
 *  2. Drift between the spec's declared required/optional fields and the Zod
 *     schemas the routes actually validate with: representative payloads are
 *     validated against the compiled spec schema, asserting that a valid body
 *     passes and a body missing a required field is rejected — exactly the
 *     decision the runtime validation makes.
 *  3. Structural regressions in the error envelope: the shared error-response
 *     components must keep the `{ code, message }` shape the whole frontend
 *     (`handleResponse`) and the typed client depend on.
 *
 * Ajv 8's 2020 build is used because OpenAPI 3.1 embeds JSON Schema
 * draft-2020-12; the draft-07 Ajv already present transitively cannot parse
 * the `$defs`/`prefixItems`/`const` constructs Zod 4 emits.
 */

import * as fs from 'fs';
import * as path from 'path';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { z } from 'zod';
import * as sharedSchemas from '@staff-scheduler/shared';

interface JsonObject {
  [key: string]: unknown;
}

const spec = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', '..', 'openapi', 'openapi.json'), 'utf8')
) as {
  paths: Record<
    string,
    Record<
      string,
      {
        requestBody?: { content?: { 'application/json'?: { schema?: JsonObject } } };
        // `name`/`in` are absent on a `$ref` entry — the shape that made the
        // `prm.in === 'query'` filters below skip referenced parameters.
        parameters?: Array<{ name?: string; in?: string; $ref?: string; schema?: JsonObject; required?: boolean }>;
      }
    >
  >;
  components?: {
    responses?: Record<string, JsonObject>;
    schemas?: Record<string, JsonObject>;
    parameters?: Record<string, { name?: string; in?: string }>;
  };
};

/** Resolves a local `#/components/...` $ref one hop; returns the node itself otherwise. */
const resolveRef = (node: unknown): JsonObject => {
  if (node && typeof node === 'object' && '$ref' in node) {
    const ref = (node as { $ref: string }).$ref.replace('#/', '').split('/');
    let cur: unknown = spec;
    for (const part of ref) cur = (cur as JsonObject)?.[part];
    return cur as JsonObject;
  }
  return node as JsonObject;
};

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);

/** Every (method, path) that documents a JSON request body, with its schema. */
const bodySchemas: Array<{ id: string; schema: JsonObject }> = [];
for (const [routePath, methods] of Object.entries(spec.paths)) {
  for (const [method, op] of Object.entries(methods)) {
    const schema = op.requestBody?.content?.['application/json']?.schema;
    if (schema) bodySchemas.push({ id: `${method.toUpperCase()} ${routePath}`, schema });
  }
}

describe('OpenAPI request bodies are valid JSON Schema', () => {
  it('documents at least the known request-bearing endpoints', () => {
    // Sanity floor: if the spec suddenly lost its bodies (e.g. a generation
    // step wrote an empty file), this fails instead of the suite passing
    // vacuously with zero schemas to compile.
    expect(bodySchemas.length).toBeGreaterThan(50);
  });

  it.each(bodySchemas.map((b) => [b.id, b.schema] as const))(
    '%s compiles under draft-2020-12',
    (_id, schema) => {
      expect(() => ajv.compile(schema)).not.toThrow();
    }
  );
});

describe('request bodies enforce their documented contract', () => {
  const validate = (routePath: string, method: string) => {
    const schema = spec.paths[routePath]?.[method]?.requestBody?.content?.['application/json']?.schema;
    if (!schema) throw new Error(`no request body documented for ${method} ${routePath}`);
    return ajv.compile(schema);
  };

  it('POST /schedules accepts a well-formed body and rejects a missing required field', () => {
    const check = validate('/schedules', 'post');
    expect(
      check({ name: 'July', startDate: '2026-07-01', endDate: '2026-07-31', departmentId: 3 })
    ).toBe(true);
    // departmentId is required — omitting it must fail, matching the route's
    // Zod validation.
    expect(check({ name: 'July', startDate: '2026-07-01', endDate: '2026-07-31' })).toBe(false);
    // Malformed date pattern must fail.
    expect(check({ name: 'July', startDate: 'yesterday', endDate: '2026-07-31', departmentId: 3 })).toBe(
      false
    );
  });

  it('POST /auth/login requires email and password', () => {
    const check = validate('/auth/login', 'post');
    expect(check({ email: 'a@b.com', password: 'secret' })).toBe(true);
    expect(check({ email: 'a@b.com' })).toBe(false);
  });

  it('POST /employees requires the core identity fields', () => {
    const check = validate('/employees', 'post');
    expect(
      check({ email: 'a@b.com', password: 'secret12', firstName: 'A', lastName: 'B' })
    ).toBe(true);
    expect(check({ email: 'a@b.com', password: 'secret12', firstName: 'A' })).toBe(false);
  });
});

/**
 * Every documented query parameter must be backed by a `validateQuery` schema.
 *
 * This is the regression guard for the defect that motivated the mechanism:
 * `parameters` used to be hand-curated prose that nothing compared against the
 * code, so six endpoints published filters their handlers never read — a caller
 * narrowing by `userId` or `isActive` silently received everything. The
 * generator now derives them and refuses to run on a mismatch; this test makes
 * the same guarantee visible in the normal suite, where a developer sees it.
 */
describe('documented query parameters are backed by validateQuery', () => {
  const documented: Array<{ id: string; params: Array<{ name: string; schema?: JsonObject }> }> = [];
  for (const [routePath, methods] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(methods)) {
      // Inline query parameters only. A `$ref` entry has no `in`, so it cannot
      // land here — which was the blind spot; the guards further down assert
      // that no referenced parameter is a query one in the first place.
      const query = (op.parameters ?? []).filter(
        (prm): prm is { name: string; in: string; schema?: JsonObject } =>
          prm.in === 'query' && typeof prm.name === 'string'
      );
      if (query.length > 0) {
        documented.push({
          id: `${method.toUpperCase()} ${routePath}`,
          params: query.map((prm) => ({ name: prm.name, schema: prm.schema })),
        });
      }
    }
  }

  /**
   * Every `*Query` schema the shared package exports, as JSON Schema. A
   * documented parameter must be a property of one of these — that is what
   * "derived from the code" means, and hand-adding a parameter to the spec
   * (the original defect) makes this fail.
   */
  const queryShapes = Object.entries(sharedSchemas as Record<string, unknown>)
    .filter(([name, value]) => name.endsWith('Query') && value instanceof z.ZodType)
    .map(([name, value]) => {
      const json = z.toJSONSchema(value as z.ZodType, { io: 'input' }) as {
        properties?: Record<string, JsonObject>;
      };
      return { name, properties: json.properties ?? {} };
    });

  it('documents query parameters on the endpoints that filter', () => {
    // Sanity floor, so an empty spec cannot make the assertions below vacuous.
    expect(documented.length).toBeGreaterThanOrEqual(20);
    expect(queryShapes.length).toBeGreaterThanOrEqual(15);
  });

  it('every documented parameter comes from a shared query schema', () => {
    const orphans: string[] = [];
    for (const { id, params } of documented) {
      for (const { name } of params) {
        const known = queryShapes.some((shape) => name in shape.properties);
        if (!known) orphans.push(`${id} -> ${name}`);
      }
    }
    expect(orphans).toEqual([]);
  });

  it('every documented parameter carries a schema, so the type is published', () => {
    const untyped = documented.flatMap(({ id, params }) =>
      params.filter((prm) => !prm.schema || Object.keys(prm.schema).length === 0).map((prm) => `${id} -> ${prm.name}`)
    );
    expect(untyped).toEqual([]);
  });

  it('no route reads req.query without a validateQuery on the same file', () => {
    // The inverse direction of the guard above. Without it the contract can
    // still lie — by omission: a handler that reads req.query raw accepts a
    // filter the spec never mentions, so the generated client cannot offer it
    // and the value reaches the service unvalidated (it used to arrive through
    // `req.query.status as never` casts). Six endpoints were in that state.
    const routesDir = path.join(__dirname, '..', 'routes');
    const offenders: string[] = [];
    for (const file of fs.readdirSync(routesDir).filter((f) => f.endsWith('.ts'))) {
      const source = fs.readFileSync(path.join(routesDir, file), 'utf8');
      const reads = [
        ...new Set([
          ...[...source.matchAll(/req\.query\.(\w+)/g)].map((m) => m[1]),
          ...[...source.matchAll(/req\.query\[['"](\w+)/g)].map((m) => m[1]),
        ]),
      ];
      if (reads.length > 0 && !source.includes('validateQuery(')) {
        offenders.push(`${file} -> ${reads.join(', ')}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  /**
   * The blind spot both guards shared: a `$ref` parameter object carries only
   * `$ref`, so `prm.in === 'query'` reads `undefined` and classifies it as "not
   * a query parameter". Every check above — and the generator's own — therefore
   * skipped exactly the parameters that are NOT derived from Zod.
   *
   * That is how `components.parameters.limitQuery` published a `limit` filter on
   * six operations no schema has ever accepted (queries are schema-validated, so
   * a client following the contract had it silently stripped) and a duplicate
   * `page` on four more, through a generator reporting a clean run.
   *
   * Asserting the invariant rather than the six symptoms: query parameters are
   * generated, so a referenced one is by construction hand-written and cannot be
   * checked against the code. `in: 'path'` refs stay legitimate — `id` is
   * structural and deliberately hand-written.
   */
  it('references no query parameter, since query parameters are generated', () => {
    const componentParams = (spec.components?.parameters ?? {}) as Record<string, { in?: string }>;
    const referencedQuery: string[] = [];
    for (const [routePath, methods] of Object.entries(spec.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        for (const prm of op.parameters ?? []) {
          const ref = prm.$ref;
          if (!ref) continue;
          const target = componentParams[ref.replace('#/components/parameters/', '')];
          expect(target).toBeDefined();
          if (target?.in === 'query') referencedQuery.push(`${method.toUpperCase()} ${routePath} -> ${ref}`);
        }
      }
    }
    expect(referencedQuery).toEqual([]);
  });

  it('declares no reusable parameter that nothing references', () => {
    // A reusable parameter with no operation behind it is a contract statement
    // nothing can honour, and an invitation to re-attach it later.
    const referenced = new Set<string>();
    for (const methods of Object.values(spec.paths)) {
      for (const op of Object.values(methods)) {
        for (const prm of op.parameters ?? []) {
          if (prm.$ref) referenced.add(prm.$ref.replace('#/components/parameters/', ''));
        }
      }
    }
    const orphaned = Object.keys(spec.components?.parameters ?? {}).filter((n) => !referenced.has(n));
    expect(orphaned).toEqual([]);
  });

  it('documents each query parameter exactly once per operation', () => {
    // OpenAPI requires (name, in) to be unique per operation. Four operations
    // published `page` twice — once inline from Zod, once through the `$ref` —
    // which no validator in the pipeline was looking for.
    const duplicated: string[] = [];
    for (const { id, params } of documented) {
      const seen = new Set<string>();
      for (const { name } of params) {
        if (seen.has(name)) duplicated.push(`${id} -> ${name}`);
        seen.add(name);
      }
    }
    expect(duplicated).toEqual([]);
  });

  it('wires validateQuery at least once per endpoint that documents filters', () => {
    const routesDir = path.join(__dirname, '..', 'routes');
    const allRouteSource = fs
      .readdirSync(routesDir)
      .filter((f) => f.endsWith('.ts'))
      .map((f) => fs.readFileSync(path.join(routesDir, f), 'utf8'))
      .join('\n');
    const wired = (allRouteSource.match(/validateQuery\(/g) ?? []).length;
    expect(wired).toBeGreaterThanOrEqual(documented.length);
  });
});

/**
 * The domain components must state what the shared schemas actually declare.
 *
 * They used to be hand-written with nothing comparing them against the types,
 * and had drifted into describing an older model: `User.role` (a field the API
 * has never sent — it is what made the Sidebar render `undefined` until it was
 * removed), `Permission.category`/`key` instead of `code`/`resource`/`action`,
 * `Role.isBuiltin` instead of `isSystem`. A wrong component is worse than a
 * missing one: it produces wrong types in any client generated from it.
 */
describe('domain components match the shared schemas', () => {
  const DOMAIN = {
    Permission: sharedSchemas.permissionSchema,
    Role: sharedSchemas.roleSchema,
    Shift: sharedSchemas.shiftSchema,
    Schedule: sharedSchemas.scheduleSchema,
    User: sharedSchemas.userSchema,
    Department: sharedSchemas.departmentSchema,
    Policy: sharedSchemas.policySchema,
    TimeOffRequest: sharedSchemas.timeOffRequestSchema,
    OrgUnit: sharedSchemas.orgUnitSchema,
    ShiftSwapRequest: sharedSchemas.shiftSwapRequestSchema,
    AuditLogEntry: sharedSchemas.auditLogEntrySchema,
    Assignment: sharedSchemas.shiftAssignmentSchema,
    EmployeeSkill: sharedSchemas.employeeSkillSchema,
    PaginationMeta: sharedSchemas.paginationMetaSchema,
    Geofence: sharedSchemas.geofenceSchema,
    KioskDevice: sharedSchemas.kioskDeviceSchema,
    WebhookSubscription: sharedSchemas.webhookSubscriptionSchema,
    CostPlan: sharedSchemas.costPlanSchema,
    ScheduleWithShifts: sharedSchemas.scheduleWithShiftsSchema,
    GenerationResult: sharedSchemas.generationResultSchema,
    AvailableEmployee: sharedSchemas.availableEmployeeSchema,
    OpenShift: sharedSchemas.openShiftSchema,
    Unavailability: sharedSchemas.unavailabilitySchema,
    SoftRuleBreach: sharedSchemas.softRuleBreachSchema,
  } as const;

  const componentProps = (name: string): string[] =>
    Object.keys(
      ((spec.components?.schemas?.[name] as { properties?: Record<string, unknown> })?.properties) ?? {}
    ).sort();

  const schemaProps = (schema: z.ZodType): string[] =>
    Object.keys(
      (z.toJSONSchema(schema, {
        io: 'output',
        unrepresentable: 'any',
      }) as { properties?: Record<string, unknown> }).properties ?? {}
    ).sort();

  it.each(Object.keys(DOMAIN))('%s declares exactly the schema\'s fields', (name) => {
    expect(componentProps(name)).toEqual(schemaProps(DOMAIN[name as keyof typeof DOMAIN]));
  });

  it('does not publish User.role, which the API never sends', () => {
    expect(componentProps('User')).not.toContain('role');
  });

  it('publishes the real permission model rather than category/key', () => {
    expect(componentProps('Permission')).toEqual(['action', 'code', 'description', 'id', 'resource']);
  });

  /**
   * The generalisation of the User.role check, covering the components that
   * are still hand-written too: a field the spec publishes must exist
   * somewhere in the source. Four did not — Department.memberCount (the real
   * one is employeeCount), Employee.employeeNumber (on a component for an
   * entity the system does not have; employees are users), Policy.valueType
   * and TimeOffRequest.reviewedBy (the reviewer FK is reviewerId) — so every
   * generated client carried properties that were always undefined.
   */
  it('publishes no field that exists nowhere in the source', () => {
    const roots = ['src', path.join('..', 'packages', 'shared', 'src'), path.join('..', 'frontend', 'src')];
    const sources: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules' || entry.name === 'dist') continue;
          walk(full);
        } else if (/\.tsx?$/.test(entry.name) && full.replace(/\\/g, '/').indexOf('api/schema.ts') === -1) {
          sources.push(fs.readFileSync(full, 'utf8'));
        }
      }
    };
    for (const root of roots) walk(path.join(__dirname, '..', '..', root));
    const haystack = sources.join('\n');

    const phantom: string[] = [];
    for (const [name, schema] of Object.entries(spec.components?.schemas ?? {})) {
      const props = Object.keys((schema as { properties?: Record<string, unknown> }).properties ?? {});
      for (const field of props) {
        // Short names are too generic to attribute; the real defects were all
        // distinctive identifiers.
        if (field.length < 4) continue;
        if (!new RegExp(`\\b${field}\\b`).test(haystack)) phantom.push(`${name}.${field}`);
        // NOTE: this check is textual — it asks whether the name exists
        // anywhere, not whether it belongs to this entity. That is why
        // PaginationMeta.limit and .totalPages slipped through: `limit` is
        // everywhere, and `totalPages` lived in a second, unused pagination
        // helper with a different shape. It is a backstop for the components
        // that are still hand-written; the generated ones are compared field
        // for field against their schema above, which is exact.
      }
    }
    expect(phantom).toEqual([]);
  });

  it('leaves only the envelope types hand-written', () => {
    // ApiSuccess, ApiError and PaginationMeta describe the response wrapper,
    // not a domain entity, so there is no schema to derive them from. Every
    // other component must be generated — a new hand-written entity component
    // fails here rather than joining the set that drifted.
    const handWritten = Object.keys(spec.components?.schemas ?? {}).filter((n) => !(n in DOMAIN));
    // Only the two envelope shapes remain. PaginationMeta was here too, and was
    // wrong — it published `limit`/`totalPages` where the code emits
    // `pageSize`/`pages` — which is the argument for leaving nothing on this
    // list that has a real type behind it.
    expect(handWritten.sort()).toEqual(['ApiError', 'ApiSuccess']);
  });

  it('renders timestamps as wire strings, never as an unrepresentable Date', () => {
    const { date, createdAt } = (spec.components?.schemas?.Shift as {
      properties?: Record<string, { type?: string; format?: string; $ref?: string }>;
    }).properties!;
    expect(createdAt).toEqual({ type: 'string', format: 'date-time' });
    // A calendar day has no time in it.
    expect(date).toEqual({ type: 'string' });
    // A $ref here would be a local $defs, which openapi-typescript cannot resolve.
    expect(createdAt.$ref).toBeUndefined();
  });
});

describe('error-response envelope contract', () => {
  it.each(['Unauthorized', 'Forbidden', 'NotFound', 'ValidationError'])(
    '%s response documents the { code, message } error shape',
    (name) => {
      const component = spec.components?.responses?.[name] as
        | { content?: { 'application/json'?: { schema?: JsonObject } } }
        | undefined;
      // The response documents its schema as a $ref to the shared ApiError
      // component (DRY across every error response); resolve it, then assert
      // the { code, message } shape the frontend depends on.
      const schema = resolveRef(component?.content?.['application/json']?.schema) as {
        properties?: { error?: { properties?: Record<string, unknown> } };
      };
      const errorProps = schema?.properties?.error?.properties;
      expect(errorProps).toBeDefined();
      expect(errorProps).toHaveProperty('code');
      expect(errorProps).toHaveProperty('message');
    }
  );
});
