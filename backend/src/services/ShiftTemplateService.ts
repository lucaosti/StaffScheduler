/**
 * Shift template CRUD.
 *
 * A template is a reusable pattern (department, time window, staffing
 * range) that `ShiftService.createShiftsFromTemplate` expands into real
 * shift rows across a date range — that expansion stays on `ShiftService`
 * itself (it reads `shift_templates` directly rather than through this
 * class), since generating shifts is a shift-lifecycle operation, not a
 * template one. This class owns only the template records themselves.
 *
 * Split out of the former single `ShiftService`, which mixed shift CRUD
 * with template CRUD under one class past 800 lines.
 *
 * @author Luca Ostinelli
 */

import { Pool, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { commit, usingConnection } from '../utils/transaction';
import { assertNotCut, UNPAGINATED_LIMIT } from '../utils/sql';
import {
  ShiftTemplate,
  CreateShiftTemplateRequest,
  UpdateShiftTemplateRequest,
  SqlParam,
} from '../types';
import { logger } from '../config/logger';
import { AuditLogService } from './AuditLogService';
import { unitCondition } from './access/AccessPolicy';
import { addRequiredSkills, readRequiredSkills, replaceRequiredSkills } from './requiredSkills';
import type { NamedRequiredSkill } from '../schemas';

const mapTemplate = (row: RowDataPacket, requiredSkills: NamedRequiredSkill[] = []): ShiftTemplate => ({
  id: row.id,
  name: row.name,
  description: row.description,
  departmentId: row.department_id,
  startTime: row.start_time,
  endTime: row.end_time,
  minStaff: row.min_staff,
  maxStaff: row.max_staff,
  requiredSkills,
  isActive: Boolean(row.is_active),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export class ShiftTemplateService {
  private audit: AuditLogService;

  constructor(private pool: Pool) {
    this.audit = new AuditLogService(pool);
  }

  /** `orgUnitIds` bounds the list to templates of those units' departments; absent = unrestricted. */
  async getAllShiftTemplates(orgUnitIds?: number[]): Promise<ShiftTemplate[]> {
    const scope = unitCondition('org_unit_id', orgUnitIds);
    const where = scope ? ` AND department_id IN (SELECT id FROM departments WHERE ${scope.sql})` : '';
    try {
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT * FROM shift_templates WHERE is_active = 1${where} ORDER BY name ASC ${UNPAGINATED_LIMIT}`,
        scope?.params ?? []
      );
      assertNotCut(rows, 'shift templates');
      const skills = await readRequiredSkills(this.pool, 'template', rows.map((row) => row.id));
      return rows.map((row) => mapTemplate(row, skills.get(row.id)));
    } catch (error) {
      logger.error('Failed to get shift templates:', error);
      throw error;
    }
  }

  async getShiftTemplateById(id: number): Promise<ShiftTemplate | null> {
    try {
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        'SELECT * FROM shift_templates WHERE id = ? LIMIT 1',
        [id]
      );
      if (rows.length === 0) return null;
      const skills = await readRequiredSkills(this.pool, 'template', [id]);
      return mapTemplate(rows[0], skills.get(id));
    } catch (error) {
      logger.error('Failed to get shift template:', error);
      throw error;
    }
  }

  async createShiftTemplate(templateData: CreateShiftTemplateRequest, actorId?: number): Promise<ShiftTemplate> {
    return usingConnection(this.pool, async (connection) => {
      try {
        await connection.beginTransaction();
        const [result] = await connection.execute<ResultSetHeader>(
          'INSERT INTO shift_templates (name, description, department_id, start_time, end_time, min_staff, max_staff) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [templateData.name, templateData.description || null, templateData.departmentId, templateData.startTime, templateData.endTime, templateData.minStaff, templateData.maxStaff]
        );
        await addRequiredSkills(connection, 'template', result.insertId, templateData.requiredSkills);
        await this.audit.write(
          {
            actorId: actorId ?? null,
            action: 'shift_template.create',
            entityType: 'shift_template',
            entityId: result.insertId,
            description: `Shift template created: ${templateData.name}`,
            after: { ...templateData },
            throwOnFailure: true,
          },
          connection
        );
        await commit(connection);
        logger.info('Shift template created: ' + result.insertId);
        const created = await this.getShiftTemplateById(result.insertId);
        if (!created) throw new Error('Failed to retrieve created shift template');
        return created;
      } catch (error) {
        await connection.rollback();
        logger.error('Failed to create shift template:', error);
        throw error;
      }
    });
  }

  async updateShiftTemplate(
    id: number,
    templateData: UpdateShiftTemplateRequest,
    actorId?: number
  ): Promise<ShiftTemplate | null> {
    const before = await this.getShiftTemplateById(id);
    if (!before) return null;

    return usingConnection(this.pool, async (connection) => {
      try {
        await connection.beginTransaction();
        // Every fragment pushed below is a hardcoded string literal, never derived from
        // user-controlled input.  The UPDATE template is therefore not susceptible to
        // SQL injection through column-name interpolation.
        const updates: string[] = [];
        const values: SqlParam[] = [];
        if (templateData.name !== undefined) {
          updates.push('name = ?');
          values.push(templateData.name);
        }
        if (templateData.description !== undefined) {
          updates.push('description = ?');
          values.push(templateData.description);
        }
        if (templateData.startTime !== undefined) {
          updates.push('start_time = ?');
          values.push(templateData.startTime);
        }
        if (templateData.endTime !== undefined) {
          updates.push('end_time = ?');
          values.push(templateData.endTime);
        }
        if (templateData.minStaff !== undefined) {
          updates.push('min_staff = ?');
          values.push(templateData.minStaff);
        }
        if (templateData.maxStaff !== undefined) {
          updates.push('max_staff = ?');
          values.push(templateData.maxStaff);
        }
        if (updates.length > 0) {
          values.push(id);
          await connection.execute(`UPDATE shift_templates SET ${updates.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, values);
        }
        await replaceRequiredSkills(connection, 'template', id, templateData.requiredSkills);
        await this.audit.write(
          {
            actorId: actorId ?? null,
            action: 'shift_template.update',
            entityType: 'shift_template',
            entityId: id,
            description: `Shift template updated: ${before.name}`,
            before: { ...before },
            after: { ...before, ...templateData },
            throwOnFailure: true,
          },
          connection
        );
        await commit(connection);
        logger.info('Shift template updated: ' + id);
        return this.getShiftTemplateById(id);
      } catch (error) {
        await connection.rollback();
        logger.error('Failed to update shift template:', error);
        throw error;
      }
    });
  }

  /**
   * Retires a template. SOFT, and deliberately so: shifts already created from
   * it are ordinary shifts with their own rows, and a template is a pattern
   * used at a moment rather than a thing those shifts belong to. Deleting the
   * pattern must not reach back into schedules that have already run.
   *
   * Returns false for an id that matched nothing, so the route's 404 is
   * reachable. It previously returned `true` unconditionally, which made
   * deleting a template that does not exist report "deleted successfully" —
   * the 404 branch above it could never be taken.
   */
  async deleteShiftTemplate(id: number, actorId?: number): Promise<boolean> {
    return usingConnection(this.pool, async (connection) => {
      try {
        await connection.beginTransaction();
        const [result] = await connection.execute<ResultSetHeader>(
          'UPDATE shift_templates SET is_active = 0 WHERE id = ? AND is_active = 1',
          [id]
        );
        if (result.affectedRows > 0) {
          await this.audit.write(
            {
              actorId: actorId ?? null,
              action: 'shift_template.delete',
              entityType: 'shift_template',
              entityId: id,
              description: 'Shift template deactivated',
              throwOnFailure: true,
            },
            connection
          );
        }
        await commit(connection);
        if (result.affectedRows === 0) return false;
        logger.info('Shift template deleted: ' + id);
        return true;
      } catch (error) {
        await connection.rollback();
        logger.error('Failed to delete shift template:', error);
        throw error;
      }
    });
  }
}
