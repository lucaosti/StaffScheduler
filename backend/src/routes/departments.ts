/**
 * Department routes — CRUD plus membership management for `/api/departments`.
 *
 * Follows the standard route shape: validate with a Zod schema from
 * `@staff-scheduler/shared`, construct the service, call one method, return the
 * envelope. Errors are never caught here — a rejected handler's promise
 * reaches the central `errorHandler` on its own, which is what keeps the
 * error contract in one place instead of re-derived per route.
 *
 * WHY THIS IS A FACTORY (`createDepartmentsRouter(pool)`) RATHER THAN A
 * MODULE-LEVEL ROUTER. The pool is created once in `index.ts` and injected.
 * The alternative — a singleton the router imports — makes the router
 * impossible to mount against a different database, which is exactly what the
 * real-MySQL integration suite does when it points the app at a throwaway
 * schema. Every router that touches data follows this shape; the exceptions
 * take no pool because they need none (`metrics`, `openapi`, `events`) or,
 * in `health`'s case, deliberately use the shared `database` singleton, since
 * a liveness probe must report on the connection the application actually
 * holds rather than one handed to it.
 *
 * NOTE ON DEPARTMENTS VS ORG UNITS. Both exist and they are not the same axis:
 * a department is the SCHEDULING unit that owns schedules and shifts, while an
 * org unit is the hierarchical node that owns responsibility, approvals and
 * management chains. A department may reference an org unit (`orgUnitId`) but
 * neither contains the other. Conflating them is the most common misreading of
 * this domain, which is why the two have separate routers.
 *
 * @author Luca Ostinelli
 */

import { Router } from 'express';
import { Pool } from 'mysql2/promise';
import { DepartmentService } from '../services/DepartmentService';
import { UserService } from '../services/UserService';
import { GeofenceService } from '../services/GeofenceService';
import { KioskService } from '../services/KioskService';
import { authenticate, requirePermission, requireModuleForUser, userHasPermission } from '../middleware/auth';
import { accessScope } from '../middleware/accessScope';
import { assertInScope, scopeFilter, scopeFor } from '../services/access/AccessPolicy';
import { ForbiddenError, NotFoundError } from '../errors';
import { validateParams, validateBody, validateQuery } from '../middleware/validation';
import {
  idParam,
  idAndUserIdParam,
  idAndGeofenceIdParam,
  idAndKioskIdParam,
  createDepartmentBody,
  updateDepartmentBody,
  addUserToDepartmentBody,
  departmentListQuery,
  createGeofenceBody,
  updateGeofenceBody,
  createKioskDeviceBody,
} from '../schemas';
import { UpdateDepartmentRequest, User } from '../types';

export const createDepartmentsRouter = (pool: Pool) => {
  const router = Router();
  const departmentService = new DepartmentService(pool);
  const geofenceService = new GeofenceService(pool);
  const userService = new UserService(pool);
  const kioskService = new KioskService(pool);
  // Creating, moving, deleting or staffing a department changes which unit its
  // schedules, shifts and assignments belong to (#813 review), so these writes
  // are held to scope: the department, the unit it moves to, and the person.
  const scope = accessScope(pool);
  const MANAGE_CODES = ['department.manage', 'settings.manage'];

  // `department.manage` granted for units reaches their departments. Granted
  // for the whole organization, it reaches only those its holder heads.
  const unitCodes = (user: User): string[] =>
    scopeFor(user, 'department.manage') === null ? ['settings.manage'] : MANAGE_CODES;

  /** Refuses (403 without a permission that applies, 404 out of scope) a caller who does not manage the department. */
  const assertManages = async (user: User, departmentId: number): Promise<void> => {
    const heads = (await departmentService.getDepartmentById(departmentId))?.managerId === user.id;
    const codes = heads ? MANAGE_CODES : unitCodes(user);
    if (!codes.some((code) => userHasPermission(user, code))) throw new ForbiddenError('Insufficient permissions');
    await scope.policy.assertReach(user, codes, 'department', departmentId);
  };

  /** The departments of the units the caller manages, and those they head or belong to. */
  const visibleTo = (user: User) => {
    const orgUnitIds = scopeFilter(user, unitCodes(user));
    return orgUnitIds && { userId: user.id, orgUnitIds };
  };

  const getVisible = async (user: User, id: number) => {
    const [department] = await departmentService.getAllDepartments({ id, visibleTo: visibleTo(user) });
    if (!department) throw new NotFoundError('Department not found');
    return department;
  };

  router.get('/', authenticate, validateQuery(departmentListQuery), async (req, res) => {
    const departments = await departmentService.getAllDepartments({ ...res.locals.query, visibleTo: visibleTo(req.user!) });
    res.json({ success: true, data: departments });
  });

  router.get('/:id', authenticate, validateParams(idParam), async (req, res) => {
    res.json({ success: true, data: await getVisible(req.user!, res.locals.params.id) });
  });

  router.post('/', authenticate, requirePermission('department.manage'), validateBody(createDepartmentBody), scope.reach('department.manage', 'orgUnit', 'body.orgUnitId'), async (req, res) => {
    const departmentData = res.locals.body;
    // A department in no unit is one a scoped manager could never reach again.
    if (departmentData.orgUnitId === undefined) assertInScope(req.user!, 'department.manage', null, 'Org unit');

    if (departmentData.managerId) {
      const manager = await userService.getUserById(departmentData.managerId);
      if (!manager) {
        return res.status(400).json({
          success: false,
          error: { code: 'INVALID_INPUT', message: 'Specified manager not found' }
        });
      }
    }

    const createdDepartment = await departmentService.createDepartment(departmentData);

    res.status(201).json({ success: true, data: createdDepartment });
  });

  router.put('/:id', authenticate, validateParams(idParam), validateBody(updateDepartmentBody), async (req, res) => {
    const user = req.user!;
    const departmentId = res.locals.params.id;
    const departmentData: UpdateDepartmentRequest = res.locals.body;

    await assertManages(user, departmentId);
    if (departmentData.orgUnitId !== undefined) await scope.policy.assertReach(user, MANAGE_CODES, 'orgUnit', departmentData.orgUnitId);

    if (departmentData.managerId) {
      const manager = await userService.getUserById(departmentData.managerId);
      if (!manager) {
        return res.status(400).json({
          success: false,
          error: { code: 'INVALID_INPUT', message: 'Specified manager not found' }
        });
      }
    }

    const updatedDepartment = await departmentService.updateDepartment(departmentId, departmentData);

    res.json({ success: true, data: updatedDepartment });
  });

  router.delete('/:id', authenticate, validateParams(idParam), async (req, res) => {
    const user = req.user!;
    const departmentId = res.locals.params.id;

    if (!userHasPermission(user, 'settings.manage')) {
      return res.status(403).json({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Only administrators can delete departments' }
      });
    }
    await scope.policy.assertReach(user, 'settings.manage', 'department', departmentId);

    await departmentService.deleteDepartment(departmentId);

    res.json({ success: true, data: { message: 'Department deleted successfully' } });
  });

  router.post('/:id/users', authenticate, validateParams(idParam), validateBody(addUserToDepartmentBody), async (req, res) => {
    const user = req.user!;
    const departmentId = res.locals.params.id;
    const { userId } = res.locals.body;

    await assertManages(user, departmentId);
    // placeableUser: an account in no unit yet may be placed here (AccessPolicy).
    await scope.policy.assertReach(user, MANAGE_CODES, 'placeableUser', userId);

    const targetUser = await userService.getUserById(userId);
    if (!targetUser) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_INPUT', message: 'User not found' }
      });
    }

    const department = await departmentService.getDepartmentById(departmentId);
    if (!department) {
      return res.status(404).json({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Department not found' }
      });
    }

    await departmentService.addUserToDepartment(departmentId, userId);

    res.status(201).json({ success: true, data: { message: 'User added to department successfully' } });
  });

  router.delete('/:id/users/:userId', authenticate, validateParams(idAndUserIdParam), async (req, res) => {
    const user = req.user!;
    const departmentId = res.locals.params.id;
    const targetUserId = res.locals.params.userId;

    await assertManages(user, departmentId);
    await scope.policy.assertReach(user, MANAGE_CODES, 'user', targetUserId);
    await departmentService.removeUserFromDepartment(departmentId, targetUserId);

    res.json({ success: true, data: { message: 'User removed from department successfully' } });
  });

  router.get('/:id/stats', authenticate, validateParams(idParam), async (req, res) => {
    const { id } = await getVisible(req.user!, res.locals.params.id);
    const stats = await departmentService.getDepartmentStatsByDepartment(id);

    res.json({ success: true, data: stats });
  });

  router.get('/:id/geofences', authenticate, requireModuleForUser('kiosk'), validateParams(idParam), async (req, res) => {
    const departmentId = res.locals.params.id;
    await assertManages(req.user!, departmentId);
    const geofences = await geofenceService.listForDepartment(departmentId);
    res.json({ success: true, data: geofences });
  });

  router.post('/:id/geofences', authenticate, requireModuleForUser('kiosk'), validateParams(idParam), validateBody(createGeofenceBody), async (req, res) => {
    const departmentId = res.locals.params.id;
    await assertManages(req.user!, departmentId);
    const geofence = await geofenceService.create(departmentId, res.locals.body);
    res.status(201).json({ success: true, data: geofence });
  });

  router.put('/:id/geofences/:geofenceId', authenticate, requireModuleForUser('kiosk'), validateParams(idAndGeofenceIdParam), validateBody(updateGeofenceBody), async (req, res) => {
    const departmentId = res.locals.params.id;
    await assertManages(req.user!, departmentId);
    const geofence = await geofenceService.update(departmentId, res.locals.params.geofenceId, res.locals.body);
    res.json({ success: true, data: geofence });
  });

  router.delete('/:id/geofences/:geofenceId', authenticate, requireModuleForUser('kiosk'), validateParams(idAndGeofenceIdParam), async (req, res) => {
    const departmentId = res.locals.params.id;
    await assertManages(req.user!, departmentId);
    await geofenceService.delete(departmentId, res.locals.params.geofenceId);
    res.json({ success: true, data: { message: 'Geofence deleted successfully' } });
  });

  router.get('/:id/kiosks', authenticate, requireModuleForUser('kiosk'), validateParams(idParam), async (req, res) => {
    const departmentId = res.locals.params.id;
    await assertManages(req.user!, departmentId);
    const devices = await kioskService.listForDepartment(departmentId);
    res.json({ success: true, data: devices });
  });

  // Response carries `token` in plaintext — the ONLY time it exists outside
  // the hash in kiosk_devices; the admin UI must show it once and not offer
  // to display it again, since it genuinely cannot be recovered afterward.
  router.post('/:id/kiosks', authenticate, requireModuleForUser('kiosk'), validateParams(idParam), validateBody(createKioskDeviceBody), async (req, res) => {
    const departmentId = res.locals.params.id;
    await assertManages(req.user!, departmentId);
    const { device, token } = await kioskService.create(departmentId, res.locals.body.name, req.user!.id);
    res.status(201).json({ success: true, data: { ...device, token } });
  });

  router.delete('/:id/kiosks/:kioskId', authenticate, requireModuleForUser('kiosk'), validateParams(idAndKioskIdParam), async (req, res) => {
    const departmentId = res.locals.params.id;
    await assertManages(req.user!, departmentId);
    await kioskService.revoke(departmentId, res.locals.params.kioskId);
    res.json({ success: true, data: { message: 'Kiosk device revoked successfully' } });
  });

  return router;
};
