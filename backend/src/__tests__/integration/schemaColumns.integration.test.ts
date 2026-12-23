/**
 * Every body schema against the columns it writes (#935): a number the schema
 * accepts must fit, so a new field or column cannot reopen the gap between
 * "valid" and "storable".
 *
 * @author Luca Ostinelli
 */

import mysql from 'mysql2/promise';
import { z } from 'zod';
import { migrationUpSql } from '../helpers/schema';
import { scanRoutes } from '../../../scripts/generate-openapi';
import * as schemas from '../../schemas';

const DB_NAME = 'staff_scheduler_columns';
const INT_MAX = 2_147_483_647;

/** The table a body (or a list inside it) is written to; its columns are the fields in snake_case. */
const TABLES: Record<string, string> = {
  createUserBody: 'users',
  updateUserBody: 'users',
  'batchCreateEmployeesBody.employees': 'users',
  createApprovalWorkflowBody: 'approval_workflows',
  'createApprovalWorkflowBody.steps': 'approval_steps',
  updateApprovalWorkflowBody: 'approval_workflows',
  'updateApprovalWorkflowBody.steps': 'approval_steps',
  createShiftBody: 'shifts',
  updateShiftBody: 'shifts',
  createShiftTemplateBody: 'shift_templates',
  updateShiftTemplateBody: 'shift_templates',
  createOnCallPeriodBody: 'on_call_periods',
  updateOnCallPeriodBody: 'on_call_periods',
  addEmployeeSkillBody: 'user_skills',
  upsertPreferencesBody: 'user_preferences',
  createEmploymentContractBody: 'employment_contracts',
  updateEmploymentContractBody: 'employment_contracts',
  employeeFieldPolicyBody: 'employee_field_policies',
  costPlanBody: 'cost_plans',
  costPlanUpdateBody: 'cost_plans',
};

/** Left alone because both features are being removed (#1073). */
const BEING_REMOVED = new Set(['changeRequestCreateBody', 'updateApprovalMatrixBody']);

type Json = Record<string, any>;
interface Leaf {
  /** Schema name, then the path of the object holding the field. */
  owner: string;
  field: string;
  json: Json;
}

/** Every scalar a schema accepts. List items and `anyOf` variants count for the field that holds them. */
const leaves = (json: Json, owner: string, field = ''): Leaf[] => {
  const variants: Json[] | undefined = json.anyOf ?? json.oneOf;
  if (variants) return variants.flatMap((v) => leaves(v, owner, field));
  if (json.items) return leaves(json.items, owner, field);
  if (json.properties) {
    const path = field ? `${owner}.${field}` : owner;
    return Object.entries<Json>(json.properties).flatMap(([key, sub]) => leaves(sub, path, key));
  }
  return [{ owner, field, json }];
};

const bodyLeaves = [...new Set(scanRoutes().flatMap((op) => op.schemaName ?? []))]
  .filter((name) => !BEING_REMOVED.has(name))
  .flatMap((name) =>
    leaves(z.toJSONSchema((schemas as unknown as Record<string, z.ZodType>)[name], { io: 'input' }) as Json, name)
  );

const isType = (json: Json, ...types: string[]): boolean => [json.type].flat().some((t) => types.includes(t));

const snake = (field: string): string => field.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

const columns = new Map<string, mysql.RowDataPacket>();

beforeAll(async () => {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    multipleStatements: true,
  });
  try {
    await db.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
    await db.query(`CREATE DATABASE ${DB_NAME} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await db.query(`USE ${DB_NAME}`);
    await db.query(migrationUpSql());
    const [rows] = await db.query<mysql.RowDataPacket[]>(
      'SELECT * FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ?',
      [DB_NAME]
    );
    rows.forEach((row) => columns.set(`${row.TABLE_NAME}.${row.COLUMN_NAME}`, row));
    await db.query(`DROP DATABASE ${DB_NAME}`);
  } finally {
    await db.end();
  }
}, 90_000);

/** The largest number a column holds. Ids written elsewhere than the mapped table are INT. */
const largest = (column?: mysql.RowDataPacket): number => {
  if (column?.DATA_TYPE === 'tinyint') return 127;
  if (column?.DATA_TYPE === 'decimal') {
    return Number((10 ** (column.NUMERIC_PRECISION - column.NUMERIC_SCALE) - 10 ** -column.NUMERIC_SCALE).toFixed(column.NUMERIC_SCALE));
  }
  return INT_MAX;
};

it('maps only tables that exist', () => {
  const tables = new Set([...columns.keys()].map((key) => key.split('.')[0]));
  expect(Object.values(TABLES).filter((table) => !tables.has(table))).toEqual([]);
});

it('accepts no number that its column cannot hold', () => {
  const tooWide = bodyLeaves
    .filter(({ json }) => isType(json, 'integer', 'number'))
    .filter(({ owner, field, json }) => {
      const max = largest(columns.get(`${TABLES[owner]}.${snake(field)}`));
      return !(json.maximum <= max && (json.exclusiveMinimum ?? json.minimum) >= -max);
    })
    .map(({ owner, field, json }) => `${owner}.${field}: ${JSON.stringify(json)}`);
  expect(tooWide).toEqual([]);
});
