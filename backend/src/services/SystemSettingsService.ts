/**
 * Application-wide settings: a generic (category, key) → value store,
 * whose rows are declared in `settingsRegistry`.
 *
 * Every row carries its own `default_value` and a `type` tag alongside the
 * current `value` — both stored as strings — so `resetSetting` can restore a
 * known-good value without a separate defaults table, and the frontend can
 * render the right input control without hardcoding per-setting knowledge
 * here. `is_editable` gates `updateSetting`/`resetSetting` with a
 * `ForbiddenError`: some rows describe fixed system behavior that must be
 * visible but must not be changed from this generic path.
 *
 * `getCurrency`/`setCurrency` exist because everyone reads the currency, while
 * the generic path is for administrators.
 *
 * @author Luca Ostinelli
 */

import { Pool, RowDataPacket } from 'mysql2/promise';
import { commit, usingConnection } from '../utils/transaction';
import { ForbiddenError, NotFoundError, ValidationError } from '../errors';
import { SystemSetting } from '../types';
import { logger } from '../config/logger';
import { findSetting } from './settingsRegistry';

/**
 * SystemSettingsService Class
 * 
 * Provides system-wide configuration management with support for:
 * - Categorized settings
 * - Type-safe value storage
 * - Default value fallback
 * - Setting reset functionality
 */
export class SystemSettingsService {
  /**
   * Creates a new SystemSettingsService instance
   * 
   * @param pool - MySQL connection pool for database operations
   */
  constructor(private pool: Pool) {}

  /**
   * Gets all system settings
   * 
   * @returns Promise resolving to array of all settings
   */
  async getAllSettings(): Promise<SystemSetting[]> {
    try {
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT 
          id,
          category,
          \`key\`,
          value,
          type,
          default_value AS defaultValue,
          description,
          is_editable AS isEditable,
          created_at AS createdAt,
          updated_at AS updatedAt
        FROM system_settings
        ORDER BY category, \`key\``
      );

      return rows as SystemSetting[];
    } catch (error) {
      logger.error('Error getting all settings:', error);
      throw error;
    }
  }

  /**
   * Gets settings by category
   * 
   * @param category - Setting category (e.g., 'general', 'scheduling', 'notifications')
   * @returns Promise resolving to array of settings in the category
   */
  async getSettingsByCategory(category: string): Promise<SystemSetting[]> {
    try {
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT 
          id,
          category,
          \`key\`,
          value,
          type,
          default_value AS defaultValue,
          description,
          is_editable AS isEditable,
          created_at AS createdAt,
          updated_at AS updatedAt
        FROM system_settings
        WHERE category = ?
        ORDER BY \`key\``,
        [category]
      );

      return rows as SystemSetting[];
    } catch (error) {
      logger.error('Error getting settings by category:', error);
      throw error;
    }
  }

  /**
   * Gets a specific setting value
   * 
   * @param category - Setting category
   * @param key - Setting key
   * @returns Promise resolving to the setting value or default value
   */
  async getSetting(category: string, key: string): Promise<string> {
    try {
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        'SELECT value, default_value AS defaultValue FROM system_settings WHERE category = ? AND `key` = ? LIMIT 1',
        [category, key]
      );

      if (rows.length === 0) {
        throw new NotFoundError(`Setting not found: ${category}.${key}`);
      }

      return rows[0].value || rows[0].defaultValue;
    } catch (error) {
      logger.error('Error getting setting:', error);
      throw error;
    }
  }

  /**
   * Updates a setting value
   * 
   * @param category - Setting category
   * @param key - Setting key
   * @param value - New value
   * @returns Promise resolving to the updated setting
   */
  async updateSetting(category: string, key: string, value: string): Promise<SystemSetting> {
    const parsed = findSetting(category, key)?.schema.safeParse(value);
    if (parsed?.error) {
      throw new ValidationError(`Setting ${category}.${key}: ${parsed.error.issues[0].message}`);
    }

    return usingConnection(this.pool, async (connection) => {
    
      try {
        await connection.beginTransaction();

        const [existingRows] = await connection.execute<RowDataPacket[]>(
          'SELECT id, is_editable AS isEditable FROM system_settings WHERE category = ? AND `key` = ? LIMIT 1',
          [category, key]
        );

        if (existingRows.length === 0) {
          throw new NotFoundError(`Setting not found: ${category}.${key}`);
        }

        if (!existingRows[0].isEditable) {
          throw new ForbiddenError(`Setting ${category}.${key} is not editable`);
        }

        await connection.execute(
          'UPDATE system_settings SET value = ?, updated_at = CURRENT_TIMESTAMP WHERE category = ? AND `key` = ?',
          [value, category, key]
        );

        const [updatedRows] = await connection.execute<RowDataPacket[]>(
          `SELECT 
            id,
            category,
            \`key\`,
            value,
            type,
            default_value AS defaultValue,
            description,
            is_editable AS isEditable,
            created_at AS createdAt,
            updated_at AS updatedAt
          FROM system_settings
          WHERE category = ? AND \`key\` = ?
          LIMIT 1`,
          [category, key]
        );

        await commit(connection);
      
        logger.info(`Setting ${category}.${key} updated`);
        return updatedRows[0] as SystemSetting;
      } catch (error) {
        await connection.rollback();
        logger.error('Error updating setting:', error);
        throw error;
      }
    });
  }

  /**
   * Resets a setting to its default value
   * 
   * @param category - Setting category
   * @param key - Setting key
   * @returns Promise resolving to the reset setting
   */
  async resetSetting(category: string, key: string): Promise<SystemSetting> {
    return usingConnection(this.pool, async (connection) => {
    
      try {
        await connection.beginTransaction();

        const [rows] = await connection.execute<RowDataPacket[]>(
          'SELECT default_value AS defaultValue, is_editable AS isEditable FROM system_settings WHERE category = ? AND `key` = ? LIMIT 1',
          [category, key]
        );

        if (rows.length === 0) {
          throw new NotFoundError(`Setting not found: ${category}.${key}`);
        }

        if (!rows[0].isEditable) {
          throw new ForbiddenError(`Setting ${category}.${key} is not editable`);
        }

        const defaultValue = rows[0].defaultValue;

        await connection.execute(
          'UPDATE system_settings SET value = ?, updated_at = CURRENT_TIMESTAMP WHERE category = ? AND `key` = ?',
          [defaultValue, category, key]
        );

        const [updatedRows] = await connection.execute<RowDataPacket[]>(
          `SELECT 
            id,
            category,
            \`key\`,
            value,
            type,
            default_value AS defaultValue,
            description,
            is_editable AS isEditable,
            created_at AS createdAt,
            updated_at AS updatedAt
          FROM system_settings
          WHERE category = ? AND \`key\` = ?
          LIMIT 1`,
          [category, key]
        );

        await commit(connection);
      
        logger.info(`Setting ${category}.${key} reset to default`);
        return updatedRows[0] as SystemSetting;
      } catch (error) {
        await connection.rollback();
        logger.error('Error resetting setting:', error);
        throw error;
      }
    });
  }

  /**
   * Gets the currency setting
   * 
   * @returns Promise resolving to currency code
   */
  async getCurrency(): Promise<string> {
    try {
      return await this.getSetting('general', 'currency');
    } catch (_error) {
      logger.warn('Currency setting not found, returning default EUR');
      return 'EUR';
    }
  }

  /**
   * Sets the currency setting
   * 
   * @param currency - ISO 4217 code
   * @returns Promise resolving when complete
   */
  async setCurrency(currency: string): Promise<void> {
    try {
      await this.updateSetting('general', 'currency', currency);
    } catch (error) {
      logger.error('Error setting currency:', error);
      throw error;
    }
  }
}
