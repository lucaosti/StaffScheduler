/**
 * ShiftLinks — shifts of one schedule that need the planner: the first few, each
 * with a link to its staffing, and how many more there are.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { Link } from 'react-router';
import { useTranslation } from 'react-i18next';

const SHOWN = 5;

interface Props {
  title: (total: number) => string;
  entries: { key: number; shiftId: number; label: string }[];
  /** Links each shift to its staffing; without it the shifts are only named. */
  canAssign: boolean;
}

const ShiftLinks: React.FC<Props> = ({ title, entries, canAssign }) => {
  const { t } = useTranslation();
  if (entries.length === 0) return null;
  return (
    <div className="small mb-2">
      <strong className="text-danger">{title(entries.length)}</strong>
      <ul className="mb-0">
        {entries.slice(0, SHOWN).map(({ key, shiftId, label }) => (
          <li key={key}>{canAssign ? <Link to={`/shifts?staff=${shiftId}`}>{label}</Link> : label}</li>
        ))}
      </ul>
      {entries.length > SHOWN && (
        <span className="text-muted">{t('schedule.moreCount', { count: entries.length - SHOWN })}</span>
      )}
    </div>
  );
};

export default ShiftLinks;
