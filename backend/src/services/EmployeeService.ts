/**
 * Employee Service
 * 
 * Specialized service for managing staff users. In the configurable role
 * model every active user is potentially schedulable staff, so this service
 * exposes the staff roster and per-person convenience operations on top of
 * UserService rather than filtering by a hardcoded role.
 *
 * @module services/EmployeeService
 * @author Luca Ostinelli
 */

import { Pool } from 'mysql2/promise';
import { NotFoundError } from '../errors';
import { UserService } from './UserService';
import type { EmployeeSkill, EmployeeSkillInput } from '@staff-scheduler/shared';
import { User, CreatedUser, CreateUserRequest, UpdateUserRequest } from '../types';
import { logger } from '../config/logger';

/**
 * EmployeeService Class
 *
 * Provides staff-oriented operations over UserService. "Employee" here means
 * schedulable staff, i.e. any active user, not a fixed authorization role.
 */
export class EmployeeService {
  private userService: UserService;

  /**
   * Creates a new EmployeeService instance
   * 
   * @param pool - MySQL connection pool for database operations
   */
  constructor(private pool: Pool) {
    this.userService = new UserService(pool);
  }

  /**
   * Gets all staff (every user; optionally filtered by department/active/search)
   *
   * @param filters - Optional filters (department, active status)
   * @returns Promise resolving to array of staff users
   */
  async getAllEmployees(filters?: {
    departmentId?: number;
    departmentName?: string;
    isActive?: boolean;
    search?: string;
    orgUnitIds?: number[];
  }, pagination?: { limit: number; offset: number }): Promise<User[]> {
    try {
      return await this.userService.getAllUsers({ ...filters }, pagination);
    } catch (error) {
      logger.error('Error getting all employees:', error);
      throw error;
    }
  }

  async countEmployees(filters?: {
    departmentId?: number;
    departmentName?: string;
    isActive?: boolean;
    search?: string;
    orgUnitIds?: number[];
  }): Promise<number> {
    try {
      return await this.userService.countUsers({ ...filters });
    } catch (error) {
      logger.error('Error counting employees:', error);
      throw error;
    }
  }

  /**
   * Gets an employee by ID
   * 
   * Validates that the user is an employee before returning.
   * 
   * @param id - Employee ID
   * @returns Promise resolving to employee user or null
   */
  async getEmployeeById(id: number): Promise<User | null> {
    try {
      return await this.userService.getUserById(id);
    } catch (error) {
      logger.error('Error getting employee by ID:', error);
      throw error;
    }
  }

  /**
   * Gets employees by department
   * 
   * @param departmentId - Department ID
   * @returns Promise resolving to array of employees
   */
  async getEmployeesByDepartment(departmentId: number): Promise<User[]> {
    try {
      return await this.userService.getUsersByDepartment(departmentId);
    } catch (error) {
      logger.error('Error getting employees by department:', error);
      throw error;
    }
  }

  /**
   * Gets employee statistics
   * 
   * @returns Promise resolving to employee statistics
   */
  async getEmployeeStatistics(): Promise<{
    total: number;
    active: number;
    inactive: number;
  }> {
    try {
      // Every user is schedulable staff, so staff headcount equals the
      // overall user headcount.
      const stats = await this.userService.getUserStatistics();
      return {
        total: stats.total,
        active: stats.active,
        inactive: stats.inactive
      };
    } catch (error) {
      logger.error('Error getting employee statistics:', error);
      throw error;
    }
  }

  /**
   * Creates a new employee user
   *
   * @param userData - Employee creation data
   * @param actor - Who creates them, for the field policies and the audit log
   * @returns Promise resolving to the created employee
   */
  async createEmployee(userData: CreateUserRequest, actor?: User): Promise<CreatedUser> {
    try {
      // Roles, if any, are supplied by the caller via `roleIds`.
      return await this.userService.createUser({ ...userData }, actor);
    } catch (error) {
      logger.error('Error creating employee:', error);
      throw error;
    }
  }

  /**
   * Updates an employee user
   *
   * @param id - Employee ID
   * @param userData - Employee update data
   * @param actor - Who makes the change, for the field policies and the audit log
   * @returns Promise resolving to the updated employee
   */
  async updateEmployee(id: number, userData: UpdateUserRequest, actor?: User): Promise<User> {
    try {
      const employee = await this.getEmployeeById(id);
      if (!employee) {
        throw new NotFoundError('Employee not found');
      }
      return await this.userService.updateUser(id, userData, actor);
    } catch (error) {
      logger.error('Error updating employee:', error);
      throw error;
    }
  }

  /**
   * Deletes (soft deletes) an employee user
   * 
   * @param id - Employee ID
   * @returns Promise resolving to success boolean
   */
  async deleteEmployee(id: number, actorId?: number | null): Promise<boolean> {
    try {
      const employee = await this.getEmployeeById(id);
      if (!employee) {
        throw new NotFoundError('Employee not found');
      }
      return await this.userService.deleteUser(id, actorId);
    } catch (error) {
      logger.error('Error deleting employee:', error);
      throw error;
    }
  }

  /**
   * Gets skills for an employee
   * 
   * @param employeeId - Employee ID
   * @returns Promise resolving to array of skills
   */
  async getEmployeeSkills(employeeId: number): Promise<EmployeeSkill[]> {
    try {
      const [rows] = await this.pool.execute<any[]>(
        `SELECT 
          s.id,
          s.name,
          s.description,
          us.proficiency_level AS proficiencyLevel,
          DATE_FORMAT(us.valid_from, '%Y-%m-%d') AS validFrom,
          DATE_FORMAT(us.valid_until, '%Y-%m-%d') AS validUntil
        FROM user_skills us
        INNER JOIN skills s ON us.skill_id = s.id
        WHERE us.user_id = ?
        ORDER BY s.name`,
        [employeeId]
      );
      return rows;
    } catch (error) {
      logger.error('Error getting employee skills:', error);
      throw error;
    }
  }

  /** Gives a skill to an employee, or replaces the level and the validity of one already held. */
  async addEmployeeSkill(
    employeeId: number,
    { skillId, proficiencyLevel, validFrom, validUntil }: EmployeeSkillInput
  ): Promise<void> {
    try {
      await this.pool.execute(
        `INSERT INTO user_skills (user_id, skill_id, proficiency_level, valid_from, valid_until)
        VALUES (?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE proficiency_level = VALUES(proficiency_level),
          valid_from = VALUES(valid_from), valid_until = VALUES(valid_until)`,
        [employeeId, skillId, proficiencyLevel, validFrom ?? null, validUntil ?? null]
      );
      logger.info(`Skill ${skillId} added to employee ${employeeId}`);
    } catch (error) {
      logger.error('Error adding employee skill:', error);
      throw error;
    }
  }

  /**
   * Removes a skill from an employee
   * 
   * @param employeeId - Employee ID
   * @param skillId - Skill ID
   * @returns Promise resolving when complete
   */
  async removeEmployeeSkill(employeeId: number, skillId: number): Promise<void> {
    try {
      await this.pool.execute(
        'DELETE FROM user_skills WHERE user_id = ? AND skill_id = ?',
        [employeeId, skillId]
      );
      logger.info(`Skill ${skillId} removed from employee ${employeeId}`);
    } catch (error) {
      logger.error('Error removing employee skill:', error);
      throw error;
    }
  }
}
