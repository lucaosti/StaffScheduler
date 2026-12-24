/**
 * User routes — `/api/users`, the administrative account surface.
 *
 * WHY THIS EXISTS ALONGSIDE `/api/employees`, WHICH RETURNS THE SAME ROWS. The
 * two are the same data behind different authority. `/api/employees` is the
 * workforce view a scheduling manager reaches with `employee.read`. This router
 * is the administrative view: account lifecycle, activation, role assignment.
 * Merging them would mean one permission gate for two genuinely different
 * capabilities, and the narrower one would have to become the wider one.
 * `/api/employees` can still create accounts and set roles (`employee.manage`),
 * so both routers hold every account write to `UserAuthorityService` — an
 * earlier version of this comment claimed it could not, and the rule guarding
 * only this router was bypassed through the other one (#809).
 *
 * WHY THE PASSWORD COLUMN IS NEVER SELECTED INTO A RESPONSE. The column is
 * `password_hash` (never `password`), and the shared `User` type deliberately
 * declares no credential fields at all. It used to declare `passwordHash`,
 * `salt`, `resetToken`, `resetTokenExpiry` and `notificationToken` on a type
 * the browser consumes — inert only because nothing read them, which is not a
 * safety property. Removing them from the type is what makes an accidental
 * `SELECT *` reaching the client a compile error rather than a leak.
 *
 * @author Luca Ostinelli
 */

import { Router } from 'express';
import { Pool } from 'mysql2/promise';
import { PersonalDataService } from '../services/PersonalDataService';
import { UserService } from '../services/UserService';
import { scopeFilter } from '../services/access/AccessPolicy';
import { UserAuthorityService } from '../services/access/UserAuthorityService';
import { authenticate, requirePermission, userHasPermission } from '../middleware/auth';
import { accessScope } from '../middleware/accessScope';
import { ForbiddenError } from '../errors';
import { parsePagination, sendPaginated } from '../middleware/pagination';
import { validateParams, validateBody, validateQuery } from '../middleware/validation';
import { idParam, createUserBody, updateUserBody, userListQuery, eraseUserBody } from '../schemas';
import { UpdateUserRequest, User } from '../types';

export const createUsersRouter = (pool: Pool) => {
  const router = Router();
  const userService = new UserService(pool);
  // Who may write which account and grant which role is decided in one place
  // for every surface that writes accounts — see UserAuthorityService.
  const authority = new UserAuthorityService(pool, 'user.manage');
  const scope = accessScope(pool);
  const personalData = new PersonalDataService(pool);
  const privacyAuthority = new UserAuthorityService(pool, 'privacy.manage');

  // Get all users (scoped by the caller's permissions)
  router.get('/', authenticate, validateQuery(userListQuery), async (req, res) => {
    const user = req.user as User;
    const { search, department, roleId, isActive } = res.locals.query;

    // The unscoped directory requires the dedicated user.read_all grant (or full
    // administration). Everyone else, including managers with user.read, sees
    // the people in the departments they manage.
    const directoryCodes = ['user.read_all', 'settings.manage'].filter((code) => userHasPermission(user, code));
    const seesEveryone = directoryCodes.length > 0;
    const filters = {
      search,
      departmentId: department ? parseInt(department, 10) : undefined,
      roleId,
      isActive,
      managerId: seesEveryone ? undefined : user.id,
      orgUnitIds: scopeFilter(user, seesEveryone ? directoryCodes : 'user.read'),
    };
    const pagination = parsePagination(req);

    if (pagination) {
      const [total, users] = await Promise.all([
        userService.countUsers(filters),
        userService.getAllUsers(filters, { limit: pagination.pageSize, offset: pagination.offset }),
      ]);
      return sendPaginated(res, await scope.policy.hidePrivate(user, users), total, pagination);
    }
    const users = await userService.getAllUsers(filters);
    res.json({ success: true, data: await scope.policy.hidePrivate(user, users) });
  });

  // Create new user. The departments and the org unit the account is placed in
  // are named in the body and held to the caller's scope, exactly as on
  // POST /employees — this is the same write behind a different permission.
  router.post('/', authenticate, requirePermission('user.manage'), validateBody(createUserBody), scope.reach('user.manage', 'department', 'body.departmentIds[]'), scope.reach('user.manage', 'orgUnit', 'body.orgUnitId'), async (req, res) => {
    const user = req.user as User;
    const userData = res.locals.body;

    await authority.assertCanAssignRoles(user, userData.roleIds);

    const [createdUser] = await scope.policy.hidePrivate(user, [await userService.createUser(userData, user.id)]);

    res.status(201).json({ success: true, data: createdUser });
  });

  // Get user by ID: one's own record, or user.read over a unit they belong to.
  router.get('/:id', authenticate, validateParams(idParam), scope.ownerOr('user.read', 'user', 'params.id'), async (req, res) => {
    const targetUser = await userService.getUserById(res.locals.params.id);

    if (!targetUser) {
      return res.status(404).json({
        success: false,
        error: { code: 'NOT_FOUND', message: 'User not found' }
      });
    }

    const [shown] = await scope.policy.hidePrivate(req.user!, [targetUser]);
    res.json({ success: true, data: { ...shown, futureShifts: await userService.countFutureShifts(targetUser.id) } });
  });

  // Update user
  router.put('/:id', authenticate, validateParams(idParam), validateBody(updateUserBody), async (req, res) => {
    const user = req.user as User;
    const userId = res.locals.params.id;

    const canManageUsers = userHasPermission(user, 'user.manage');

    // Users without user management may only edit their own record.
    if (!canManageUsers && user.id !== userId) {
      return res.status(403).json({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Insufficient permissions' }
      });
    }

    const updateData: UpdateUserRequest = res.locals.body;

    // Self-service editors are limited to a small set of profile fields.
    if (!canManageUsers) {
      const allowedFields = ['firstName', 'lastName', 'phone'];
      const invalidFields = Object.keys(updateData).filter(field => !allowedFields.includes(field));

      if (invalidFields.length > 0) {
        return res.status(403).json({
          success: false,
          error: { code: 'FORBIDDEN', message: `You cannot update: ${invalidFields.join(', ')}` }
        });
      }
    }

    // A manager may only write accounts within their own authority, and role
    // changes are subject to the anti-escalation rule (never one's own roles).
    if (canManageUsers) await authority.assertCanManageUser(user, userId, { deactivate: updateData.isActive === false });
    await authority.assertCanAssignRoles(user, updateData.roleIds, userId);
    await authority.assertCanSetDepartments(user, userId, updateData.departmentIds);

    const updatedUser = await userService.updateUser(userId, updateData, user.id);

    if (!updatedUser) {
      return res.status(404).json({
        success: false,
        error: { code: 'NOT_FOUND', message: 'User not found' }
      });
    }

    const [shown] = await scope.policy.hidePrivate(user, [updatedUser]);
    res.json({ success: true, data: shown });
  });

  // Send someone else a link to set a password; one's own takes the current one.
  router.post('/:id/password-link', authenticate, requirePermission('user.manage'), validateParams(idParam), async (req, res) => {
    const user = req.user as User;
    const userId = res.locals.params.id;
    if (user.id === userId) throw new ForbiddenError('Change your own password in Settings');
    await authority.assertCanManageUser(user, userId);
    res.json({ success: true, data: { passwordLink: await userService.sendPasswordLink(userId, user.id) } });
  });

  // Download everything held about a person.
  router.get('/:id/export', authenticate, requirePermission('privacy.manage'), validateParams(idParam), async (req, res) => {
    const user = req.user as User;
    const userId = res.locals.params.id;
    await privacyAuthority.assertCanManageUser(user, userId);
    const data = await personalData.export(userId, user.id);
    res.set('Content-Disposition', `attachment; filename="person-${userId}.json"`).json({ success: true, data });
  });

  // Erase the personal data of someone else, for good.
  router.post('/:id/erase', authenticate, requirePermission('privacy.manage'), validateParams(idParam), validateBody(eraseUserBody), async (req, res) => {
    const user = req.user as User;
    const userId = res.locals.params.id;
    await privacyAuthority.assertCanManageUser(user, userId, { deactivate: true });
    await personalData.erase(userId, res.locals.body.name, user.id);
    res.json({ success: true, message: 'Personal data erased' });
  });

  // Delete user
  router.delete('/:id', authenticate, validateParams(idParam), async (req, res) => {
    const user = req.user as User;
    const userId = res.locals.params.id;

    if (!userHasPermission(user, 'user.manage')) {
      return res.status(403).json({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Insufficient permissions' }
      });
    }

    if (user.id === userId) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_INPUT', message: 'Cannot delete yourself' }
      });
    }

    await authority.assertCanManageUser(user, userId);

    try {
      await userService.deleteUser(userId, user.id);

      res.json({ success: true, message: 'User deleted successfully' });
    } catch (deleteError: any) {
      if (deleteError.message === 'User not found') {
        return res.status(404).json({
          success: false,
          error: { code: 'NOT_FOUND', message: 'User not found' }
        });
      }
      throw deleteError;
    }
  });

  return router;
};
