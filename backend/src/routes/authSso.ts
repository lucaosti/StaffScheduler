/**
 * SSO (OIDC) login flow — `/api/v1/auth/sso/*`.
 *
 * Split out of `routes/auth.ts`, which had grown past ~600 lines mixing the
 * password-login session flow with this one. Mounted at the SAME `/auth`
 * prefix as that router (see `app.ts`).
 *
 * Issues the SAME session cookies `routes/auth.ts`'s `/login` issues on
 * success, via the shared `createSessionCookies` (`routes/authSession.ts`) —
 * one implementation of "what a session cookie is", not a second copy of it
 * for this flow.
 *
 * Provider CONFIGURATION (registering/editing an identity provider) is a
 * separate, `settings.manage`-gated concern in `routes/sso.ts` — this router
 * is the public login/callback flow only.
 *
 * @author Luca Ostinelli
 */

import crypto from 'crypto';
import { NextFunction, Request, Response, Router } from 'express';
import { Pool } from 'mysql2/promise';
import { requireModule } from '../middleware/auth';
import { validateParams, validateQuery } from '../middleware/validation';
import { idParam, ssoCallbackQuery } from '../schemas';
import { SsoProviderService, ssoCallbackPath } from '../services/SsoProviderService';
import { SsoAuthService } from '../services/SsoAuthService';
import { UserService } from '../services/UserService';
import { config } from '../config';
import { logger } from '../config/logger';
import { AppError } from '../errors';
import { createSessionCookies } from './authSession';

const isProduction = config.server.env === 'production';

export const createSsoAuthRouter = (pool: Pool): Router => {
  const router = Router();
  const ssoProviders = new SsoProviderService(pool);
  const ssoAuth = new SsoAuthService(pool);
  const userService = new UserService(pool);
  const { setAccessCookie, setRefreshCookie } = createSessionCookies(pool);

  const STATE_COOKIE_NAME = 'sso_state';
  const NONCE_COOKIE_NAME = 'sso_nonce';

  router.use('/sso', requireModule('sso'));

  const ssoStateCookieOptions = (providerId: number) => ({
    httpOnly: true,
    secure: isProduction,
    // NOT the strict cookie options `routes/auth.ts` uses, deliberately: this
    // cookie must survive the trip TO the identity provider and back — a
    // cross-SITE, top-level redirect FROM the IdP's own domain. `SameSite=
    // Strict` (used for every session cookie, all first-party XHR/fetch) is
    // never sent on a cross-site navigation, even a top-level GET, so a
    // Strict state cookie would silently never reach `/callback` and every
    // SSO login would fail with a state mismatch — indistinguishable from an
    // actual CSRF attempt. `Lax` is sent on top-level cross-site GETs, which
    // is exactly what an IdP redirect is, while still refusing it on a
    // cross-site POST/embed.
    sameSite: 'lax' as const,
    path: ssoCallbackPath(providerId),
    // Long enough for a real login (IdP consent screens, MFA prompts), short
    // enough that a stale cookie isn't a standing CSRF-window concern.
    maxAge: 5 * 60 * 1000,
  });

  const clearSsoCookies = (res: Response, providerId: number): void => {
    const path = ssoCallbackPath(providerId);
    res.clearCookie(STATE_COOKIE_NAME, { path });
    res.clearCookie(NONCE_COOKIE_NAME, { path });
  };

  /**
   * Providers an unauthenticated login page may offer — name and id only,
   * never the client secret.
   *
   * @route GET /api/auth/sso/providers
   */
  router.get('/sso/providers', async (_req: Request, res: Response) => {
    res.json({ success: true, data: await ssoProviders.listPublic() });
  });

  /**
   * Starts the OIDC authorization-code flow: redirects the browser to the
   * identity provider with a random `state` (CSRF) and `nonce` (ID-token
   * replay protection), each round-tripped via a short-lived, path-scoped
   * httpOnly cookie rather than server-side session state — this
   * application has none.
   *
   * @route GET /api/auth/sso/:id/login
   */
  router.get('/sso/:id/login', validateParams(idParam), async (_req: Request, res: Response) => {
    const provider = await ssoProviders.getForSignIn(res.locals.params.id);

    const state = crypto.randomUUID();
    const nonce = crypto.randomUUID();
    const cookieOptions = ssoStateCookieOptions(provider.id);
    res.cookie(STATE_COOKIE_NAME, state, cookieOptions);
    res.cookie(NONCE_COOKIE_NAME, nonce, cookieOptions);

    const authorizationUrl = ssoAuth.buildAuthorizationUrl(provider, state, nonce);
    res.redirect(authorizationUrl);
  });

  /**
   * Completes the OIDC flow: verifies `state` against the cookie set at
   * `/login`, exchanges the authorization code for an ID token, verifies the
   * token (signature via the provider's JWKS, issuer, audience, and the
   * `nonce` against the cookie), resolves the result to a local account, and
   * issues the SAME session cookies `/login` issues on a password sign-in.
   *
   * This is a top-level BROWSER NAVIGATION (the identity provider redirects
   * the user's browser here), not an XHR/fetch call, so success and
   * failure both redirect to the frontend rather than returning JSON.
   *
   * @route GET /api/auth/sso/:id/callback
   */
  router.get('/sso/:id/callback', validateParams(idParam), validateQuery(ssoCallbackQuery), async (req: Request, res: Response) => {
    const providerId = res.locals.params.id as number;
    clearSsoCookies(res, providerId);
    const provider = await ssoProviders.getForSignIn(providerId);

    const { code, state } = res.locals.query as { code?: string; state?: string };
    const cookieState = req.cookies?.[STATE_COOKIE_NAME] as string | undefined;
    const cookieNonce = req.cookies?.[NONCE_COOKIE_NAME] as string | undefined;

    // Constant-time-adjacent is not the concern here — `state` is a random
    // UUID with no secret comparison timing to leak; a plain equality check
    // is what every OAuth client library does for this exact comparison.
    if (!code || !state || !cookieState || !cookieNonce || state !== cookieState) {
      throw new AppError('This login attempt has expired or was not started here', 400, 'SSO_STATE_MISMATCH');
    }

    const idToken = await ssoAuth.exchangeCodeForIdToken(provider, code);
    const profile = await ssoAuth.verifyIdToken(provider, idToken, cookieNonce);
    const user = await ssoAuth.findOrCreateUser(provider, profile);
    await userService.recordLogin(user.id);

    setAccessCookie(res, user);
    await setRefreshCookie(req, res, user.id);
    res.redirect(config.cors.origin);
  });

  /*
   * Both steps are browser navigations, so a failure returns to the sign-in
   * page. The URL carries only the code: the details go to the log.
   */
  router.use('/sso/:id/:step', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    logger.warn('SSO sign-in failed:', err);
    const code = err instanceof AppError ? err.code : 'SSO_FAILED';
    res.redirect(`${config.cors.origin}/login?ssoError=${code}`);
  });

  return router;
};
