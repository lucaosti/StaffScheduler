/**
 * User directory routes (F22).
 *
 *   GET   /api/directory/me                 own profile + custom fields
 *   GET   /api/directory/users/:id          another user's profile (manager)
 *   PUT   /api/directory/users/:id/fields   bulk upsert custom fields (manager)
 *   DELETE /api/directory/users/:id/fields/:key  remove a custom field
 *   GET   /api/directory/users/:id/vcard    vCard for a single user
 *   GET   /api/directory/vcard.vcf?ids=…    vCard archive for a list of users
 *   POST  /api/directory/import-vcard/preview  dry run: what import-vcard would do (user.manage)
 *   POST  /api/directory/import-vcard       vCard JSON import (user.manage)
 *
 * @author Luca Ostinelli
 */

import { Pool } from 'mysql2/promise';
import bcrypt from 'bcrypt';
import { Router, Request, Response } from 'express';
import { authenticate, requirePermission } from '../middleware/auth';
import { validateBody, validateParams, validateQuery } from '../middleware/validation';
import {
  directoryFieldsBody,
  importVcardBody,
  importVcardPreviewBody,
  idParam,
  idAndKeyParam,
  vcardQuery,
} from '../schemas';
import { unusablePassword } from '../services/PasswordTokenService';
import { UserDirectoryService } from '../services/UserDirectoryService';
import { UserAuthorityService } from '../services/access/UserAuthorityService';
import { accessScope } from '../middleware/accessScope';
import { config } from '../config';

const error = (res: Response, status: number, code: string, message: string): void => {
  res.status(status).json({ success: false, error: { code, message } });
};

export const createDirectoryRouter = (pool: Pool): Router => {
  const router = Router();
  const service = new UserDirectoryService(pool);
  // Directory fields are part of another person's account, so writing them is
  // held to the same authority rule as the account itself (#810).
  const authority = new UserAuthorityService(pool, 'user.manage');
  // A profile is a person, so reading one is held to the caller's scope (#813 review).
  const scope = accessScope(pool);

  router.use(authenticate);

  router.get('/me', async (req: Request, res: Response) => {
    const profile = await service.getProfile(req.user!.id);
    if (!profile) return error(res, 404, 'NOT_FOUND', 'Profile not found');
    res.json({ success: true, data: profile });
  });

  router.get('/users/:id', requirePermission('user.read'), validateParams(idParam), scope.reach('user.read', 'user', 'params.id'), async (_req: Request, res: Response) => {
    const profile = await service.getProfile(res.locals.params.id);
    if (!profile) return error(res, 404, 'NOT_FOUND', 'Profile not found');
    res.json({ success: true, data: profile });
  });

  router.put('/users/:id/fields', requirePermission('user.manage'), validateParams(idParam), validateBody(directoryFieldsBody), async (req: Request, res: Response) => {
    await authority.assertCanManageUser(req.user!, res.locals.params.id);
    const fields = res.locals.body.fields;
    await service.setFields(res.locals.params.id, fields);
    const profile = await service.getProfile(res.locals.params.id);
    res.json({ success: true, data: profile });
  });

  router.delete(
    '/users/:id/fields/:key',
    requirePermission('user.manage'),
    validateParams(idAndKeyParam),
    async (req: Request, res: Response) => {
      await authority.assertCanManageUser(req.user!, res.locals.params.id);
      const ok = await service.removeField(res.locals.params.id, res.locals.params.key);
      if (!ok) return error(res, 404, 'NOT_FOUND', 'Field not found');
      res.json({ success: true });
    }
  );

  router.get('/users/:id/vcard', requirePermission('user.read'), validateParams(idParam), scope.reach('user.read', 'user', 'params.id'), async (_req: Request, res: Response) => {
    const profile = await service.getProfile(res.locals.params.id);
    if (!profile) return error(res, 404, 'NOT_FOUND', 'Profile not found');
    const vcf = await service.exportVcf([profile.id]);
    res
      .status(200)
      .type('text/vcard; charset=utf-8')
      .set('Content-Disposition', `attachment; filename="${profile.email}.vcf"`)
      .send(vcf);
  });

  router.get('/vcard.vcf', requirePermission('user.read'), validateQuery(vcardQuery), async (_req: Request, res: Response) => {
    const ids = (res.locals.query.ids as string)
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (ids.length === 0) return error(res, 400, 'VALIDATION_ERROR', 'ids query param is required');
    const vcf = await service.exportVcf(ids);
    res
      .status(200)
      .type('text/vcard; charset=utf-8')
      .set('Content-Disposition', 'attachment; filename="directory.vcf"')
      .send(vcf);
  });

  router.post(
    '/import-vcard/preview',
    requirePermission('user.manage'),
    validateBody(importVcardPreviewBody),
    async (_req: Request, res: Response) => {
      const { vcf } = res.locals.body as { vcf: string };
      const out = await service.previewImportVcf(vcf);
      res.json({ success: true, data: out });
    }
  );

  router.post(
    '/import-vcard',
    requirePermission('user.manage'),
    validateBody(importVcardBody),
    scope.reach('user.manage', 'orgUnit', 'body.orgUnitId'),
    async (req: Request, res: Response) => {
      const { vcf, orgUnitId, defaultPassword, sendInvitation } = res.locals.body as {
        vcf: string;
        orgUnitId: number;
        defaultPassword?: string;
        sendInvitation?: boolean;
      };
      const passwordHash = await bcrypt.hash(defaultPassword ?? unusablePassword(), config.security.bcryptRounds);
      const out = await service.importVcf(vcf, {
        orgUnitId,
        defaultPasswordHash: passwordHash,
        sendInvitations: sendInvitation,
        createdBy: req.user!.id,
        actor: req.user!,
      });
      res.json({ success: true, data: out });
  }
  );

  return router;
};
