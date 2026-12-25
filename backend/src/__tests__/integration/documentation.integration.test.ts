/**
 * The router and permission tables of DOCUMENTATION.md against the code (#786,
 * #787). The codes and their grants come from a migrated database, because
 * later migrations change what the first one seeds.
 *
 * @author Luca Ostinelli
 */

import * as fs from 'fs';
import * as path from 'path';
import mysql from 'mysql2/promise';
import { ALL_PERMISSIONS, EMPLOYEE_PERMISSIONS, MANAGER_PERMISSIONS } from '../helpers/permissions';
import { migrationUpSql } from '../helpers/schema';
import { ROUTE_MOUNTS } from '../../../scripts/generate-openapi';

const DB_NAME = 'staff_scheduler_docs';

const documentation = fs.readFileSync(path.join(__dirname, '../../../../DOCUMENTATION.md'), 'utf8');

/** The cells of each table row below `heading`, up to the next heading, whose first cell is `code`. */
const tableRows = (heading: string): string[][] =>
  documentation
    .split(`\n### ${heading}\n`)[1]
    .split(/\n#+ /)[0]
    .split('\n')
    .filter((line) => line.startsWith('| `'))
    .map((line) => line.split(' | ').map((cell) => cell.replace(/^\| `|`$| \|$/g, '')));

/** Each permission code with the default roles that hold it. */
const granted: Record<string, string> = {};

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
      `SELECT p.code, GROUP_CONCAT(r.name ORDER BY FIELD(r.name, 'Administrator', 'Manager', 'Employee') SEPARATOR ', ') AS roles
         FROM permissions p
         LEFT JOIN role_permissions rp ON rp.permission_id = p.id
         LEFT JOIN roles r ON r.id = rp.role_id
        GROUP BY p.id, p.code`
    );
    rows.forEach((row) => { granted[row.code] = row.roles; });
    await db.query(`DROP DATABASE ${DB_NAME}`);
  } finally {
    await db.end();
  }
}, 90_000);

it('has a row for every mounted router', () => {
  const documented = tableRows('Routers').map(([prefix]) => prefix);
  expect(ROUTE_MOUNTS.map(({ prefix }) => prefix).filter((prefix) => !documented.includes(prefix))).toEqual([]);
});

it('lists every permission code with its default roles', () => {
  const documented = tableRows('Permission codes').map(([code, , roles]) => [code, roles]);
  expect(Object.fromEntries(documented)).toEqual(granted);
});

it.each([
  ['Administrator', ALL_PERMISSIONS],
  ['Manager', MANAGER_PERMISSIONS],
  ['Employee', EMPLOYEE_PERMISSIONS],
])('gives the test fixture of the %s role its real grants', (role, fixture) => {
  const codes = Object.keys(granted).filter((code) => granted[code].split(', ').includes(role));
  expect([...fixture].sort()).toEqual(codes.sort());
});
