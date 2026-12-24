/**
 * A workflow of one step that somebody can decide, for the suites that are about
 * something else than who approves.
 *
 * @author Luca Ostinelli
 */

import { ApprovalDecisionService } from '../../services/ApprovalDecisionService';
import { ApprovalWorkflowService } from '../../services/ApprovalWorkflowService';
import { ApproverResolutionService } from '../../services/ApproverResolutionService';
import { contextOf } from './approvalContext';

export const stubWorkflow = (): void => {
  jest
    .spyOn(ApprovalWorkflowService.prototype, 'getWorkflowByChangeType')
    .mockResolvedValue({ id: 10, steps: [{ id: 20, stepOrder: 1 }] } as never);
  jest.spyOn(ApproverResolutionService.prototype, 'subjectContext').mockResolvedValue(contextOf(7));
  jest.spyOn(ApproverResolutionService.prototype, 'canCreatePendingApprovalForStep').mockResolvedValue(true);
  jest
    .spyOn(ApprovalDecisionService.prototype, 'createPendingApprovalForStep')
    .mockResolvedValue({ id: 501, autoApprove: false } as never);
};
