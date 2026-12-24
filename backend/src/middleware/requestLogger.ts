/**
 * HTTP Access Logger Middleware
 *
 * Emits one structured JSON log line per request upon response finish.
 * Fields logged: method, path, statusCode, durationMs, ip, userId, requestId.
 * The query string is left out: a calendar feed carries its token there.
 *
 * Mount this middleware immediately after the requestId middleware so that
 * getRequestId() can read the AsyncLocalStorage context set by requestId.
 *
 * @author Luca Ostinelli
 */

import { Request, Response, NextFunction } from 'express';
import { logger } from '../config/logger';
import { getRequestId } from './requestContext';

export function requestLogger(req: Request, res: Response, next: NextFunction): void {
  const start = Date.now();

  res.on('finish', () => {
    const durationMs = Date.now() - start;
    logger.info('http', {
      method: req.method,
      path: req.originalUrl.split('?')[0],
      statusCode: res.statusCode,
      durationMs,
      ip: req.ip,
      userId: req.user?.id ?? null,
      requestId: getRequestId() ?? null,
    });
  });

  next();
}
