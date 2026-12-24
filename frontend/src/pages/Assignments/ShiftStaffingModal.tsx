/**
 * The people of one shift, in a dialog over the page that lists the shift.
 * Only for a caller who may assign.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import Modal from '../../components/Modal';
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
    <Modal
      title={t('shifts.staffModalTitle', {
        date: toLocalDateString(shift.date),
        startTime: formatTime(shift.startTime),
        endTime: formatTime(shift.endTime),
      })}
      onClose={onClose}
      dialogClassName="modal-lg"
    >
      <div className="modal-body">
        <ShiftAssignmentPanel shiftId={Number(shift.id)} canManage={canManage} />
      </div>
    </Modal>
  );
};

export default ShiftStaffingModal;
