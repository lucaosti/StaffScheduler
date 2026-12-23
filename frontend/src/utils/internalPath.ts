/**
 * Is this navigation target somewhere inside this application?
 *
 * Two navigations take a target that did not come from the code: the post-login
 * redirect and a notification's link. A target is internal when it starts with a
 * single slash and holds nothing a browser could read as a host: `//host` is
 * protocol-relative, and browsers turn the backslash of `/\host` into a slash.
 * The router fixed its own open redirects in 7.18; this check does not depend on it.
 *
 * @author Luca Ostinelli
 */

/** Where a rejected target goes instead. */
export const SAFE_FALLBACK = '/dashboard';

export const isInternalPath = (target: unknown): target is string => {
  if (typeof target !== 'string' || target.length === 0) return false;
  if (target[0] !== '/') return false;
  if (target[1] === '/' || target[1] === '\\') return false;
  // A backslash anywhere is never meaningful in a path this app produces, and
  // browsers normalise it to a slash — so a later one can still form an
  // authority after a segment the router considers harmless.
  return !target.includes('\\');
};

/** The target if it is internal, otherwise somewhere that certainly is. */
export const internalPathOr = (target: unknown, fallback = SAFE_FALLBACK): string =>
  isInternalPath(target) ? target : fallback;
