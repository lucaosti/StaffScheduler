/**
 * SoftRuleBreaches — the soft rules one schedule breaks, and for whom. Folded,
 * because this is the only place that names them and the list can be long.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import ErrorAlert from '../../components/ErrorAlert';
import { useSoftRuleBreaches } from '../../hooks/useSchedulePage';
import type { SoftRuleBreach } from '../../types';

const MESSAGE_KEYS: Record<SoftRuleBreach['rule'], string> = {
  consecutiveDaysOff: 'schedule.softRules.consecutiveDaysOff',
  daysOff: 'schedule.softRules.daysOff',
  restAfterNight: 'schedule.softRules.restAfterNight',
  weekendsInARow: 'schedule.softRules.weekendsInARow',
  nightsInARow: 'schedule.softRules.nightsInARow',
};

const SoftRuleBreaches: React.FC<{ scheduleId: string | number }> = ({ scheduleId }) => {
  const { t } = useTranslation();
  const { data: breaches = [], error, refetch } = useSoftRuleBreaches(scheduleId);
  if (error) return <ErrorAlert message={t('schedule.softRules.loadFailed')} onRetry={refetch} />;
  if (breaches.length === 0) return null;
  return (
    <details className="small mb-2">
      <summary className="fw-bold">{t('schedule.softRules.title', { total: breaches.length })}</summary>
      <ul className="mb-0">
        {breaches.map(({ rule, userName, date, required, actual }, index) => (
          <li key={index}>{t(MESSAGE_KEYS[rule], { name: userName, date, required, actual })}</li>
        ))}
      </ul>
    </details>
  );
};

export default SoftRuleBreaches;
