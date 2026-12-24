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
import { can } from '../../utils/permissions';
import ResponsibilityMatrix from './ResponsibilityMatrix';

const Governance: React.FC = () => {
  const { t } = useTranslation();
  const { user } = useAuth();
  const canManage = can(user, 'responsibility.manage');

  return (
    <div className="governance-page">
      <div className="page-header">
        <h1>{t('governance.title')}</h1>
        <p className="text-muted">{t('governance.subtitle')}</p>
      </div>

      <ResponsibilityMatrix canManage={canManage} />
    </div>
  );
};

export default Governance;
