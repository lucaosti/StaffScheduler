/**
 * What routes a request of someone who belongs nowhere, unless the test says otherwise.
 *
 * @author Luca Ostinelli
 */

import type { ResolveContext } from '../../services/ApproverResolutionService';

export const contextOf = (actorUserId: number, over: Partial<ResolveContext> = {}): ResolveContext => ({
  actorUserId,
  orgUnitId: null,
  departmentIds: [],
  roleIds: [],
  ...over,
});
