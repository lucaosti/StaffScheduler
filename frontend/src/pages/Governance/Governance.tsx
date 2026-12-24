/**
 * Governance page: configure who is responsible for what over which subject
 * group. The route requires `responsibility.read`; editing requires
 * `responsibility.manage`.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../contexts/AuthContext';
import ResponsibilityMatrix from './ResponsibilityMatrix';

const Governance: React.FC = () => {
  const { t } = useTranslation();
  const { user } = useAuth();

  return (
    <div className="governance-page">
      <div className="page-header">
        <h1>{t('governance.title')}</h1>
        <p className="text-muted">{t('governance.subtitle')}</p>
      </div>

      <ResponsibilityMatrix canManage={user?.permissions?.includes('responsibility.manage') ?? false} />
    </div>
  );
};

export default Governance;
