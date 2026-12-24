/**
 * Imports shifts from a CSV file. A row names its schedule and department by
 * id, which no page shows, so the template comes with those of the schedule
 * chosen here.
 *
 * @author Luca Ostinelli
 */

import React, { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import CsvImportModal from '../../components/CsvImportModal';
import { useScheduleMutations } from '../../hooks/useSchedulePage';
import type { CsvImportResult, Schedule } from '../../types';
import { toLocalDateString } from '../../utils/format';

const templateFor = ({ id, departmentId, startDate }: Schedule) => ({
  fileName: 'shifts.csv',
  csv:
    'scheduleId,departmentId,date,startTime,endTime,minStaff,maxStaff\r\n' +
    `${id},${departmentId},${toLocalDateString(startDate)},09:00,17:00,1,2\r\n`,
});

interface Props {
  /** At least one. */
  schedules: Schedule[];
  onImported: (result: CsvImportResult | undefined) => void;
  onClose: () => void;
}

const ImportShiftsModal: React.FC<Props> = ({ schedules, onImported, onClose }) => {
  const { t } = useTranslation();
  const selectId = useId();
  const [schedule, setSchedule] = useState(schedules[0]);
  const { mutate, isPending, error, reset } = useScheduleMutations().importShifts;

  return (
    <CsvImportModal
      title={t('schedule.importShifts')}
      help={t('schedule.importShiftsHelp')}
      template={templateFor(schedule)}
      isReady
      isImporting={isPending}
      error={error}
      onReset={reset}
      onImport={(csv) => mutate(csv, { onSuccess: ({ data }) => onImported(data) })}
      onClose={onClose}
    >
      <div className="mb-3">
        <label className="form-label" htmlFor={selectId}>{t('schedule.templateSchedule')}</label>
        <select
          id={selectId}
          className="form-select"
          value={String(schedule.id)}
          onChange={(e) => setSchedule(schedules.find((s) => String(s.id) === e.target.value)!)}
        >
          {schedules.map((s) => (
            <option key={s.id} value={String(s.id)}>
              {t('schedule.optionRange', {
                name: s.name,
                start: toLocalDateString(s.startDate),
                end: toLocalDateString(s.endDate),
              })}
            </option>
          ))}
        </select>
      </div>
    </CsvImportModal>
  );
};

export default ImportShiftsModal;
