/**
 * Application Configuration Module
 * 
 * Centralizes all configuration settings for the Staff Scheduler backend.
 * Loads environment variables and provides typed configuration objects
 * for different application components.
 * 
 * Features:
 * - Environment variable loading with defaults
 * - Type-safe configuration objects
 * - Database connection settings
 * - JWT configuration
 * - Logging configuration
 * - Server and security settings
 * 
 * @author Luca Ostinelli
 */

import dotenv from 'dotenv';
import { defaultDbPoolLimit, defaultDbQueueLimit } from './hardware';

dotenv.config();

const isProduction = process.env.NODE_ENV === 'production';

function requireSecret(envVar: string, name: string): string {
  const value = process.env[envVar];
  if (isProduction && (!value || value.startsWith('fallback') || value.includes('change-in-production') || value.includes('your-super-secret'))) {
    throw new Error(`${name} must be explicitly set in production. Do not use placeholder values.`);
  }
  return value || `fallback-${name.toLowerCase().replace(/\s/g, '-')}`;
}

// requireProductionSecret: throws if value equals the insecure default in production.
// requireSecret: throws if value is absent or contains known placeholder substrings.
/**
 * Returns the environment variable value, but throws at startup when running in
 * production and the value matches the known insecure default.  In development
 * and test environments the default is returned as-is so that local setup
 * remains zero-configuration.
 */
function requireProductionSecret(envVar: string, insecureDefault: string): string {
  const value = process.env[envVar] ?? insecureDefault;
  if (isProduction && value === insecureDefault) {
    throw new Error(`[config] ${envVar} must be set to a non-default value in production`);
  }
  return value;
}

/**
 * Parses a jsonwebtoken-style duration string ("24h", "7d", "15m", "30s",
 * or a bare number of seconds) into milliseconds. Falls back to the given
 * default when the value is not in a recognized format, so the auth cookie
 * lifetime always stays in lockstep with the JWT expiry.
 */
function parseDurationMs(value: string, fallbackMs: number): number {
  const match = /^(\d+)\s*([smhd])?$/i.exec(value.trim());
  if (!match) return fallbackMs;
  const amount = parseInt(match[1], 10);
  const unit = (match[2] ?? 's').toLowerCase();
  const multiplier =
    unit === 's' ? 1_000 :
    unit === 'm' ? 60_000 :
    unit === 'h' ? 3_600_000 :
    86_400_000; // 'd'
  return amount * multiplier;
}

/**
 * Splits CORS_ORIGIN into its comma-separated origins. A list rather than one
 * value because the web SPA and the Capacitor shells call the same API from
 * different origins (`capacitor://localhost` on iOS, `https://localhost` on
 * Android), and a browser accepts exactly one echoed origin per response, so
 * the server must know every legitimate one. A blank value or a list of empty
 * entries falls back to the default rather than to an empty allow-list that
 * would lock the web app out.
 */
function parseOriginList(value: string | undefined, fallback: string): string[] {
  const origins = (value ?? '').split(',').map((origin) => origin.trim()).filter(Boolean);
  return origins.length > 0 ? origins : [fallback];
}

/**
 * Throws unless `value` is exactly an http(s) origin (scheme, host, optional
 * port — no path, no trailing slash). Applied to the first CORS_ORIGIN entry
 * only: the SSO callback redirects to it and WebAuthn derives its relying-party
 * ID from it, so a malformed value would surface much later as a broken login
 * rather than here. The other entries are left alone on purpose, because a
 * non-special scheme such as `capacitor://` has no URL origin to compare
 * against (`new URL(...).origin` is the string "null"), and an entry that can
 * never match simply allows nothing.
 */
function requireHttpOrigin(value: string): void {
  let origin: string | null = null;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' || url.protocol === 'http:') origin = url.origin;
  } catch {
    /* unparseable: origin stays null and fails the comparison below */
  }
  if (origin !== value) {
    throw new Error(
      `[config] the first CORS_ORIGIN entry must be the web app's http(s) origin (e.g. https://app.example.com), got "${value}"`
    );
  }
}

/**
 * The least OPTIMIZATION_TIMEOUT the solver bridge can honour, in ms.
 *
 * The solver is given the watchdog minus a margin of at least 5 s, and never
 * less than 1 s (`solverTimeLimitSeconds`). Below about 6 s that limit reaches
 * the watchdog itself, so a run searching to its limit is killed first — the
 * race #837 removed. Ten seconds keeps at least 5 s of search and 5 s of
 * margin. Refused rather than raised: a value this small is a mistake, and
 * silently running with a different one would hide it.
 */
const MIN_OPTIMIZATION_TIMEOUT_MS = 10_000;

function parseOptimizationTimeout(raw: string | undefined): number {
  const value = parseInt(raw || '300000', 10);
  if (!Number.isFinite(value) || value < MIN_OPTIMIZATION_TIMEOUT_MS) {
    throw new Error(
      `[config] OPTIMIZATION_TIMEOUT must be at least ${MIN_OPTIMIZATION_TIMEOUT_MS} ms, got "${raw}"`
    );
  }
  return value;
}

/** The key that encrypts SSO client secrets, or null when unset, which keeps SSO off. */
function parseSsoSecretKey(raw: string | undefined): Buffer | null {
  if (!raw) return null;
  if (!/^[0-9a-f]{64}$/i.test(raw)) {
    throw new Error('[config] SSO_SECRET_KEY must be 64 hexadecimal digits, as openssl rand -hex 32 prints');
  }
  return Buffer.from(raw, 'hex');
}

const corsAllowedOrigins = parseOriginList(process.env.CORS_ORIGIN, 'http://localhost:3000');
requireHttpOrigin(corsAllowedOrigins[0]);

export const config = {
  server: {
    port: parseInt(process.env.PORT || '3001'),
    env: process.env.NODE_ENV || 'development',
    // How many reverse-proxy hops in front of this process to trust for
    // X-Forwarded-For/-Proto (Express's `trust proxy`). Defaults to 0 (off):
    // a directly-exposed instance (dev, or a single-instance deployment with
    // no LB) must NOT trust this header, or any client could spoof its own
    // req.ip and bypass IP-keyed rate limiting. Set to 1 only when actually
    // running behind exactly one trusted proxy — the nginx load balancer
    // ops/nginx/backend-lb.conf puts in front of the docker-compose.scale.yml
    // overlay.
    trustProxyHops: parseInt(process.env.TRUST_PROXY_HOPS || '0', 10),
  },
  database: {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '3306'),
    database: process.env.DB_NAME || 'staff_scheduler',
    user: process.env.DB_USER || 'scheduler_user',
    password: requireProductionSecret('DB_PASSWORD', 'scheduler_password'),
    // Falls back to a hardware-derived default (see config/hardware.ts) when
    // unset, so the same image self-tunes from a Raspberry Pi to a datacenter
    // Xeon instead of carrying one fixed number for every deployment; an
    // explicit env var always wins.
    connectionLimit: parseInt(process.env.DB_POOL_LIMIT || String(defaultDbPoolLimit())),
    queueLimit:      parseInt(process.env.DB_QUEUE_LIMIT || String(defaultDbQueueLimit())),
    connectTimeout:  10_000,
    // Optional read replica for analytical SELECTs (reports, calendar feeds,
    // audit log listing/export — see config/database.ts's createReadPool).
    // Unset in a single-instance deployment, which is the point: those
    // services then keep querying the primary, byte-for-byte the same as
    // before this existed. Credentials/database default to the primary's own
    // when not given explicitly, since a replica is normally the same
    // schema/user under a different host.
    replicaHost: process.env.DB_REPLICA_HOST || null,
    replicaPort: parseInt(process.env.DB_REPLICA_PORT || String(parseInt(process.env.DB_PORT || '3306'))),
    replicaDatabase: process.env.DB_REPLICA_NAME || process.env.DB_NAME || 'staff_scheduler',
    replicaUser: process.env.DB_REPLICA_USER || process.env.DB_USER || 'scheduler_user',
    replicaPassword: process.env.DB_REPLICA_PASSWORD || requireProductionSecret('DB_PASSWORD', 'scheduler_password'),
    replicaConnectionLimit: parseInt(process.env.DB_REPLICA_POOL_LIMIT || process.env.DB_POOL_LIMIT || String(defaultDbPoolLimit())),
  },
  jwt: {
    secret: requireSecret('JWT_SECRET', 'JWT_SECRET'),
    // Access token: short-lived by design. Longevity is now provided by the
    // rotating refresh token, so a leaked access token is only usable for a
    // few minutes. Default 15m; still overridable for special deployments.
    expiresIn: process.env.JWT_EXPIRES_IN || '15m',
    expiresInMs: parseDurationMs(process.env.JWT_EXPIRES_IN || '15m', 15 * 60 * 1000),
    // Refresh token lifetime: the session's real length. 30 days by default;
    // rotation on every use means a token is short-lived in practice even
    // though the family can live this long.
    refreshExpiresInMs: parseDurationMs(
      process.env.JWT_REFRESH_EXPIRES_IN || '30d',
      30 * 24 * 60 * 60 * 1000
    ),
  },
  auth: {
    // TTL (ms) for the per-user auth context cache in the authenticate
    // middleware. 0 (default) disables caching: permissions are resolved from
    // the database on every request, so grants/revocations apply immediately.
    // Setting a small TTL (e.g. 5000) trades that immediacy for a large cut
    // in per-request query load; revocations then take up to TTL to apply.
    permissionCacheTtlMs: Math.max(0, parseInt(process.env.AUTH_PERMISSION_CACHE_TTL_MS || '0')),
  },
  email: {
    host: process.env.EMAIL_HOST || 'smtp.gmail.com',
    port: parseInt(process.env.EMAIL_PORT || '587'),
    secure: process.env.EMAIL_SECURE === 'true',
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASSWORD,
    },
    from: {
      name: process.env.EMAIL_FROM_NAME || 'Staff Scheduler',
      address: process.env.EMAIL_FROM_ADDRESS || 'noreply@staffscheduler.com',
    },
  },
  upload: {
    maxSize: parseInt(process.env.UPLOAD_MAX_SIZE || '10485760'), // 10MB
    allowedTypes: (process.env.UPLOAD_ALLOWED_TYPES || 'image/jpeg,image/png,application/pdf').split(','),
  },
  webPush: {
    vapidPublicKey: process.env.VAPID_PUBLIC_KEY,
    vapidPrivateKey: process.env.VAPID_PRIVATE_KEY,
    // A contact the push service can reach if it needs to reach the sender
    // (e.g. to report abuse) — the VAPID spec requires a mailto: or https: URL.
    vapidSubject: process.env.VAPID_SUBJECT || 'mailto:admin@staffscheduler.com',
  },
  gusto: {
    // No production credentials ship with this repository — `isGustoConfigured()`
    // (see GustoProvider.ts) gates on these being set, mirroring
    // `isEmailConfigured()`. An operator wires their own Gusto account in via
    // their runtime `.env`, the same as email/push.
    apiKey: process.env.GUSTO_API_KEY,
    companyId: process.env.GUSTO_COMPANY_ID,
    apiBaseUrl: process.env.GUSTO_API_BASE_URL || 'https://api.gusto.com',
  },
  nativePush: {
    // Native (Capacitor) push, gated by `isNativePushConfigured()` (see
    // NativePushService.ts) — same posture as `gusto` above: no production
    // credentials ship with this repository, and either transport can be
    // configured independently since a deployment may ship only one platform
    // at first. Android delivers through FCM's legacy HTTP API (a single
    // server-key bearer token); iOS delivers through APNs, which needs a
    // full key identity (key id + team id + the .p8 private key content) to
    // mint the ES256 JWT APNs requires per request, plus the app's bundle id
    // as the push `topic`.
    fcmServerKey: process.env.FCM_SERVER_KEY,
    apnsKeyId: process.env.APNS_KEY_ID,
    apnsTeamId: process.env.APNS_TEAM_ID,
    apnsPrivateKey: process.env.APNS_PRIVATE_KEY,
    apnsBundleId: process.env.APNS_BUNDLE_ID,
  },
  reports: {
    storagePath: process.env.REPORT_STORAGE_PATH || './reports',
    cleanupDays: parseInt(process.env.REPORT_CLEANUP_DAYS || '30'),
  },
  optimization: {
    // Default to the most optimal engine. 'or-tools' attempts the Python CP-SAT
    // solver first and, if it is unavailable, degrades to greedy *visibly*
    // (engine/degraded surfaced in the result). 'greedy' (or legacy
    // 'javascript') selects the fast best-effort draft engine on purpose.
    engine: process.env.OPTIMIZATION_ENGINE || 'or-tools',
    timeout: parseOptimizationTimeout(process.env.OPTIMIZATION_TIMEOUT), // 5 minutes by default
    maxIterations: parseInt(process.env.OPTIMIZATION_MAX_ITERATIONS || '10000'),
    populationSize: parseInt(process.env.OPTIMIZATION_POPULATION_SIZE || '100'),
    mutationRate: parseFloat(process.env.OPTIMIZATION_MUTATION_RATE || '0.1'),
    crossoverRate: parseFloat(process.env.OPTIMIZATION_CROSSOVER_RATE || '0.8'),
  },
  approvals: {
    // How often overdue approval steps are escalated. 0 turns it off.
    escalationIntervalMs: parseInt(process.env.ESCALATION_INTERVAL_MS || '300000', 10),
  },
  metrics: {
    // Static bearer token protecting GET /metrics. Empty leaves the endpoint
    // open (dev only); set it in any networked deployment.
    token: process.env.METRICS_TOKEN || '',
  },
  logging: {
    level: process.env.LOG_LEVEL || 'info',
    file: process.env.LOG_FILE || './logs/app.log',
    maxSize: process.env.LOG_MAX_SIZE || '10m',
    maxFiles: parseInt(process.env.LOG_MAX_FILES || '5'),
  },
  security: {
    bcryptRounds: Math.max(10, parseInt(process.env.BCRYPT_ROUNDS || '12')),
    rateLimitWindow: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000'), // 1 minute
    rateLimitMax: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS || '200'),
    // An organization bucket aggregates every employee behind it, so charging
    // it the per-caller budget would throttle a large tenant at the size of a
    // small one. Ten times the per-caller figure is a starting point, not a
    // derived number: it is the smallest multiple that keeps a department-sized
    // tenant from noticing the ceiling in normal use.
    rateLimitOrgMax: parseInt(process.env.RATE_LIMIT_ORG_MAX_REQUESTS || '2000'),
    // How long the one-time link of a password reset / an account invitation works.
    passwordResetTtlMs: parseDurationMs(process.env.PASSWORD_RESET_TTL || '1h', 60 * 60 * 1000),
    invitationTtlMs: parseDurationMs(process.env.INVITATION_TTL || '7d', 7 * 24 * 60 * 60 * 1000),
  },
  cors: {
    // The first entry is the web app's own origin: the SSO callback redirects
    // there, password links open it and WebAuthn derives its relying-party ID
    // from it, all of which need one browser origin, not a set. The rest are
    // extra origins allowed to make credentialed cross-origin calls (the
    // mobile shells).
    origin: corsAllowedOrigins[0],
    allowedOrigins: corsAllowedOrigins,
  },
  sso: {
    secretKey: parseSsoSecretKey(process.env.SSO_SECRET_KEY),
  },
  redis: {
    // On by default: the shared caches (JTI blacklist, auth-context, module
    // state) use Redis whenever it is reachable, so a multi-instance
    // deployment is consistent out of the box without extra configuration.
    // `REDIS_URL` overrides the connection string (credentials/TLS/db-index
    // travel together in one URL); the localhost default matches the compose
    // service and a typical local Redis. Set REDIS_ENABLED=false to force the
    // legacy in-process behaviour for a deployment that genuinely cannot run
    // Redis — the caches fall back transparently either way, so this flag is
    // only about suppressing connection attempts, not correctness.
    enabled: process.env.REDIS_ENABLED !== 'false',
    url: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
  },
  notifications: {
    enabled: process.env.NOTIFICATIONS_ENABLED === 'true',
    emailEnabled: process.env.EMAIL_NOTIFICATIONS_ENABLED !== 'false',
    inAppEnabled: process.env.IN_APP_NOTIFICATIONS_ENABLED !== 'false',
  },
};
