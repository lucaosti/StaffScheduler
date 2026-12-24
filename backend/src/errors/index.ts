/**
 * Typed application error hierarchy.
 *
 * Services throw these instead of plain `Error` so that HTTP status codes and
 * stable error codes are carried by the error type itself, not divined from
 * message substrings in every route. A thrown error reaches the central
 * error middleware — via `next(err)` for a synchronous throw, or on its own
 * for a rejected `async` route handler's promise (Express 5 forwards those
 * natively) — which renders the standard envelope:
 *
 *   { success: false, error: { code, message } }
 *
 * Non-AppError exceptions remain internal faults: logged and rendered as a
 * generic 500 carrying the request id, in every environment (#895).
 *
 * @author Luca Ostinelli
 */

export class AppError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** 400 — request shape/content is invalid beyond what Zod middleware covers. */
export class ValidationError extends AppError {
  constructor(message = 'Invalid request') {
    super(message, 400, 'VALIDATION_ERROR');
  }
}

/**
 * 401 — missing or invalid authentication.
 *
 * No service throws this today, and that is deliberate rather than an
 * oversight: authentication is decided in `authenticate` middleware, which
 * returns its envelope directly rather than throwing — not to dodge a
 * missing error path (Express 5 forwards a rejected middleware's promise the
 * same as a route handler's), but because it needs codes this class cannot
 * express — `MISSING_TOKEN`, `INVALID_TOKEN`, `TOKEN_REVOKED` — which the
 * frontend's refresh logic distinguishes. The class stays for any service
 * that genuinely needs a plain 401.
 */
export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication required') {
    super(message, 401, 'UNAUTHORIZED');
  }
}

/** 403 — authenticated but not allowed to perform the action. */
export class ForbiddenError extends AppError {
  constructor(message = 'Access denied') {
    super(message, 403, 'FORBIDDEN');
  }
}

/** 404 — the referenced entity does not exist (or is not visible). */
export class NotFoundError extends AppError {
  constructor(message = 'Resource not found') {
    super(message, 404, 'NOT_FOUND');
  }
}

/**
 * 409 — the request is well-formed but violates a business rule or the
 * current state of the resource (capacity reached, double booking, invalid
 * status transition, duplicate, ...).
 */
export class ConflictError extends AppError {
  constructor(message = 'Request conflicts with the current state') {
    super(message, 409, 'CONFLICT');
  }
}

/**
 * 500 — schedule generation produced no schedule from any engine.
 *
 * A server fault, but typed rather than a plain `Error` because the planner
 * must be TOLD: rendered as the generic internal error, a failed run reads
 * like any other crash, and the code is what lets a client say "generation
 * failed, nothing was changed" (#858). The message is fixed and carries no
 * internal detail; the reason is logged where the failure is detected.
 */
export class OptimizationFailedError extends AppError {
  constructor(
    message = 'Schedule generation failed: no engine produced a schedule. Nothing was proposed or changed.'
  ) {
    super(message, 500, 'OPTIMIZATION_FAILED');
  }
}

/*
 * What a constraint failure means to the client, by MySQL code. A backstop:
 * services still check what deserves its own message, and a race or a rule
 * against the stored row ends here. The driver's text is never sent (#895).
 */
const CONSTRAINT_ERRORS: Record<string, AppError> = {
  ER_DUP_ENTRY: new ConflictError('A record with the same values already exists'),
  ER_ROW_IS_REFERENCED_2: new AppError('This record is still in use', 409, 'IN_USE'),
  ER_NO_REFERENCED_ROW_2: new AppError('A referenced record does not exist', 422, 'REFERENCE_NOT_FOUND'),
  ER_CHECK_CONSTRAINT_VIOLATED: new AppError(
    'The values contradict each other or the stored record',
    400,
    'CONSTRAINT_VIOLATION'
  ),
};

/** The error to show the client, or undefined for an internal fault. */
export const toAppError = (err: unknown): AppError | undefined =>
  err instanceof AppError ? err : CONSTRAINT_ERRORS[(err as { code?: string } | null)?.code ?? ''];
