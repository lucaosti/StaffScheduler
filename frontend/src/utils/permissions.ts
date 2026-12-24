import type { User } from '../types';

/** True when the user holds any of the codes; false while the permissions are unknown. */
export const can = (user: Pick<User, 'permissions'> | null, ...codes: string[]): boolean =>
  codes.some((code) => user?.permissions?.includes(code));
