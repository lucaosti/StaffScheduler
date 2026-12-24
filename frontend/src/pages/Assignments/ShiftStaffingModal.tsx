/**
 * The people of one shift, in a dialog over the page that lists the shift.
 * Only for a caller who may assign.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import type { Shift } from '../../types';
import { formatTime, toLocalDateString } from '../../utils/format';
import ShiftAssignmentPanel from './ShiftAssignmentPanel';

interface Props {
  shift: Pick<Shift, 'id' | 'date' | 'startTime' | 'endTime'>;
  /** False for a shift of an archived schedule, whose people can only be looked at. */
  canManage: boolean;
  onClose: () => void;
}

const ShiftStaffingModal: React.FC<Props> = ({ shift, canManage, onClose }) => {
  const { t } = useTranslation();
  return (
    <div
      className="modal d-block"
      role="dialog"
      tabIndex={-1}
      style={{ backgroundColor: 'rgba(0,0,0,.5)' }}
    >
      <div className="modal-dialog modal-lg" role="document">
        <div className="modal-content">
          <div className="modal-header">
            <h2 className="modal-title h5">
              {t('shifts.staffModalTitle', {
                date: toLocalDateString(shift.date),
                startTime: formatTime(shift.startTime),
                endTime: formatTime(shift.endTime),
              })}
            </h2>
            <button type="button" className="btn-close" aria-label={t('common.close')} onClick={onClose} />
          </div>
          <div className="modal-body">
            <ShiftAssignmentPanel shiftId={Number(shift.id)} canManage={canManage} />
          </div>
        </div>
      </div>
    </div>
  );
};

export default ShiftStaffingModal;
