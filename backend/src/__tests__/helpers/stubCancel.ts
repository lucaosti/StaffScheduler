import { ApprovalDecisionService } from '../../services/ApprovalDecisionService';

/** Answers the next `cancelRequest`: whether its guarded update found a request to cancel. */
export const stubCancel = (cancelled: boolean): jest.SpyInstance =>
  jest.spyOn(ApprovalDecisionService.prototype, 'cancelRequest').mockResolvedValueOnce(cancelled);
