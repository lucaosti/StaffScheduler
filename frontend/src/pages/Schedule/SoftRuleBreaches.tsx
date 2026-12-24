/**
 * SoftRuleBreaches — the soft rules one schedule breaks, and for whom. Read only
 * when opened: the check costs as much as loading a whole generation.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import QueryState from '../../components/QueryState';
import { useSoftRuleBreaches } from '../../hooks/useSchedulePage';
import type { Schedule, SoftRuleBreach } from '../../types';

const MESSAGE_KEYS: Record<SoftRuleBreach['rule'], string> = {
  consecutiveDaysOff: 'schedule.softRules.consecutiveDaysOff',
  daysOff: 'schedule.softRules.daysOff',
  restAfterNight: 'schedule.softRules.restAfterNight',
  weekendsInARow: 'schedule.softRules.weekendsInARow',
  nightsInARow: 'schedule.softRules.nightsInARow',
  weeklyHours: 'schedule.softRules.weeklyHours',
};

const SoftRuleBreaches: React.FC<{ scheduleId: Schedule['id'] }> = ({ scheduleId }) => {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const { data: breaches = [], isLoading, isError, refetch } = useSoftRuleBreaches(scheduleId, isOpen);
  return (
    <details className="small mb-2" onToggle={(e) => setIsOpen(e.currentTarget.open)}>
      <summary>{t('schedule.softRules.title')}</summary>
      <QueryState
        isLoading={isLoading}
        isError={isError}
        error={t('schedule.softRules.loadFailed')}
        onRetry={refetch}
        isEmpty={breaches.length === 0}
        empty={t('schedule.softRules.none')}
      >
        <ul className="mb-0">
          {breaches.map(({ rule, userName, date, required, actual }, index) => (
            <li key={index}>{t(MESSAGE_KEYS[rule], { name: userName, date, required, actual })}</li>
          ))}
        </ul>
      </QueryState>
    </details>
  );
};

export default SoftRuleBreaches;
