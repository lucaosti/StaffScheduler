/**
 * Outbound webhook subscription routes (#315).
 *
 *   GET    /api/webhooks                       list the subscriptions
 *   POST   /api/webhooks                       create one — returns the raw HMAC secret once
 *   PUT    /api/webhooks/:id                   update url/eventTypes/isActive
 *   DELETE /api/webhooks/:id                   delete
 *   GET    /api/webhooks/:id/deliveries        delivery log (?limit=)
 *
 * Gated on `settings.manage`: a webhook subscription is organization-wide
 * configuration, the same tier as module toggles and system settings, not a
 * per-department or per-user concern.
 *
 * @author Luca Ostinelli
 */

import { Pool } from 'mysql2/promise';
import { Router, Request, Response } from 'express';
import { authenticate, requirePermission, requireModule } from '../middleware/auth';
import { validateParams, validateBody, validateQuery } from '../middleware/validation';
import { idParam, createWebhookSubscriptionBody, updateWebhookSubscriptionBody, webhookDeliveriesQuery } from '../schemas';
import { WebhookService } from '../services/WebhookService';
import { NotFoundError } from '../errors';

export const createWebhooksRouter = (pool: Pool): Router => {
  const router = Router();
  const service = new WebhookService(pool);

  router.use(authenticate, requireModule('integrations'), requirePermission('settings.manage'));

  router.get('/', async (_req: Request, res: Response) => {
    res.json({ success: true, data: await service.list() });
  });

  router.post('/', validateBody(createWebhookSubscriptionBody), async (req: Request, res: Response) => {
    const { subscription, secret } = await service.create(res.locals.body, req.user!.id);
    res.status(201).json({ success: true, data: { ...subscription, secret } });
  });

  router.put(
    '/:id',
    validateParams(idParam),
    validateBody(updateWebhookSubscriptionBody),
    async (_req: Request, res: Response) => {
      const updated = await service.update(res.locals.params.id, res.locals.body);
      if (!updated) throw new NotFoundError('Webhook subscription not found');
      res.json({ success: true, data: updated });
    }
  );

  router.delete('/:id', validateParams(idParam), async (_req: Request, res: Response) => {
    if (!(await service.delete(res.locals.params.id))) throw new NotFoundError('Webhook subscription not found');
    res.json({ success: true, data: { message: 'Webhook subscription deleted' } });
  });

  router.get(
    '/:id/deliveries',
    validateParams(idParam),
    validateQuery(webhookDeliveriesQuery),
    async (_req: Request, res: Response) => {
      if (!(await service.getById(res.locals.params.id))) throw new NotFoundError('Webhook subscription not found');
      const deliveries = await service.listDeliveries(res.locals.params.id, res.locals.query.limit);
      res.json({ success: true, data: deliveries });
    }
  );

  return router;
};
