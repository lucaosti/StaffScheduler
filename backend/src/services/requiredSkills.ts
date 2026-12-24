/**
 * The skills a shift or a shift template asks for, read and written here only,
 * so no writer can drop the levels and head counts stored beside the skill.
 *
 * @author Luca Ostinelli
 */

import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { NamedRequiredSkill, RequiredSkill } from '../schemas';

const TABLES = {
  shift: { table: 'shift_skills', owner: 'shift_id' },
  template: { table: 'shift_template_skills', owner: 'template_id' },
} as const;
type OwnerKind = keyof typeof TABLES;

/**
 * True when the person aliased `u` lacks a skill the shift (one parameter) asks
 * for, or holds it below the level everyone needs. A level never recorded
 * passes, as in the optimizer: unknown is not low.
 */
export const LACKS_REQUIRED_SKILL_SQL = `EXISTS (
  SELECT 1 FROM shift_skills ss
    LEFT JOIN user_skills us ON us.skill_id = ss.skill_id AND us.user_id = u.id
   WHERE ss.shift_id = ? AND (us.user_id IS NULL OR us.proficiency_level < ss.min_proficiency)
)`;

/** The requirements of each owner that has any, by owner id. */
export async function readRequiredSkills(
  db: Pool | PoolConnection,
  kind: OwnerKind,
  ownerIds: number[]
): Promise<Map<number, NamedRequiredSkill[]>> {
  const byOwner = new Map<number, NamedRequiredSkill[]>();
  if (ownerIds.length === 0) return byOwner;
  const { table, owner } = TABLES[kind];
  const [rows] = await db.execute<RowDataPacket[]>(
    `SELECT r.${owner} AS owner_id, r.skill_id, sk.name, r.min_proficiency, r.min_qualified_level, r.min_qualified_staff
       FROM ${table} r
       JOIN skills sk ON sk.id = r.skill_id
      WHERE r.${owner} IN (${ownerIds.map(() => '?').join(', ')})
      ORDER BY sk.name`,
    ownerIds
  );
  for (const row of rows) {
    const skills = byOwner.get(row.owner_id) ?? [];
    skills.push({
      skillId: row.skill_id,
      skillName: row.name,
      minProficiency: row.min_proficiency,
      minQualifiedLevel: row.min_qualified_level,
      minQualifiedStaff: row.min_qualified_staff,
    });
    byOwner.set(row.owner_id, skills);
  }
  return byOwner;
}

/** Gives a new shift or template its requirements. */
export async function addRequiredSkills(
  connection: PoolConnection,
  kind: OwnerKind,
  ownerId: number,
  skills: RequiredSkill[] = []
): Promise<void> {
  if (skills.length === 0) return;
  const { table, owner } = TABLES[kind];
  await connection.execute(
    `INSERT INTO ${table} (${owner}, skill_id, min_proficiency, min_qualified_level, min_qualified_staff)
     VALUES ${skills.map(() => '(?, ?, ?, ?, ?)').join(', ')}`,
    skills.flatMap((skill) => [
      ownerId,
      skill.skillId,
      skill.minProficiency ?? null,
      skill.minQualifiedLevel ?? null,
      skill.minQualifiedStaff ?? null,
    ])
  );
}

/** Replaces the whole list; an absent list leaves the stored one alone. */
export async function replaceRequiredSkills(
  connection: PoolConnection,
  kind: OwnerKind,
  ownerId: number,
  skills: RequiredSkill[] | undefined
): Promise<void> {
  if (!skills) return;
  const { table, owner } = TABLES[kind];
  await connection.execute(`DELETE FROM ${table} WHERE ${owner} = ?`, [ownerId]);
  await addRequiredSkills(connection, kind, ownerId, skills);
}
