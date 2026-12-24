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

/** True when the skill of a person aliased `us` holds on the day the shift aliased `s` starts. */
export const SKILL_VALID_SQL = `(
  (us.valid_from IS NULL OR us.valid_from <= s.date) AND (us.valid_until IS NULL OR us.valid_until >= s.date)
)`;

/**
 * True when the person aliased `u` lacks a skill the shift (one parameter) asks
 * for on its day, or holds it below the level everyone needs. A level never
 * recorded passes, as in the optimizer: unknown is not low.
 */
export const LACKS_REQUIRED_SKILL_SQL = `EXISTS (
  SELECT 1 FROM shift_skills ss
    JOIN shifts s ON s.id = ss.shift_id
    LEFT JOIN user_skills us ON us.skill_id = ss.skill_id AND us.user_id = u.id AND ${SKILL_VALID_SQL}
   WHERE ss.shift_id = ? AND (us.user_id IS NULL OR us.proficiency_level < ss.min_proficiency)
)`;

/**
 * True when the person aliased `u` holds a skill the shift aliased `s` asks for,
 * but not on its day. The engines compare names and levels themselves; this is
 * the part they cannot see.
 */
export const REQUIRED_SKILL_LAPSED_SQL = `EXISTS (
  SELECT 1 FROM shift_skills ss
    JOIN user_skills us ON us.skill_id = ss.skill_id AND us.user_id = u.id
   WHERE ss.shift_id = s.id AND NOT ${SKILL_VALID_SQL}
)`;

/**
 * True when a `skill_required` policy bars the person aliased `u` from the
 * shift aliased `s`: it applies to them, they lack one of its skills that day, and no
 * exception for this person on this shift was approved. The scopes are those of
 * `PolicyService.listApplicable`, which a manual assignment goes through.
 */
export const LACKS_POLICY_SKILL_SQL = `EXISTS (
  SELECT 1 FROM policies p
    JOIN JSON_TABLE(p.policy_value, '$.skillIds[*]' COLUMNS (skill_id INT PATH '$')) req
   WHERE p.policy_key = 'skill_required'
     AND p.is_active = 1
     AND req.skill_id IS NOT NULL
     AND (p.scope_type = 'global'
       OR (p.scope_type = 'schedule' AND p.scope_id = s.schedule_id)
       OR (p.scope_type = 'shift_template' AND p.scope_id = s.template_id)
       OR (p.scope_type = 'org_unit' AND EXISTS (
             SELECT 1 FROM user_org_units uo WHERE uo.user_id = u.id AND uo.org_unit_id = p.scope_id)))
     AND NOT EXISTS (
           SELECT 1 FROM user_skills us
            WHERE us.user_id = u.id AND us.skill_id = req.skill_id AND ${SKILL_VALID_SQL})
     AND NOT EXISTS (
           SELECT 1 FROM policy_exception_requests ex
            WHERE ex.policy_id = p.id AND ex.status = 'approved'
              AND ex.target_type = 'shift_assignment' AND ex.target_id = s.id AND ex.user_id = u.id)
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
