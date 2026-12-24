/**
 * Settings Page Component for Staff Scheduler
 *
 * Thin coordinator that composes the Settings tabs from sub-components.
 * The System tab is only shown to users with the settings.manage permission.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../contexts/AuthContext';
import { can } from '../../utils/permissions';
import { useEnabledModules } from '../../hooks/useModules';
import AccountSection from '../Settings/AccountSection';
import ChangePasswordSection from '../Settings/ChangePasswordSection';
import PreferencesSection from '../Settings/PreferencesSection';
import ProfileSection from '../Settings/ProfileSection';
import RetentionSection from '../Settings/RetentionSection';
import SystemSection from '../Settings/SystemSection';
import ModulesSection from '../Settings/ModulesSection';
import CalendarSection from '../Settings/CalendarSection';
import FieldPolicySection from '../Settings/FieldPolicySection';
import TwoFactorSection from '../Settings/TwoFactorSection';
import GeofenceSection from '../Settings/GeofenceSection';
import KioskDevicesSection from '../Settings/KioskDevicesSection';
import CostPlansSection from '../Settings/CostPlansSection';
import WebhooksSection from '../Settings/WebhooksSection';
import TranslationOverridesSection from '../Settings/TranslationOverridesSection';
import SsoProvidersSection from '../Settings/SsoProvidersSection';

const Settings: React.FC = () => {
  const { t } = useTranslation();
  const { user } = useAuth();
  const { isModuleOn } = useEnabledModules();
  const isAdmin = can(user, 'settings.manage');
  const canManageKiosks = isAdmin && isModuleOn('kiosk');
  const canManageSso = isAdmin && isModuleOn('sso');
  // Separate from `isAdmin`: deciding what the organization is measured
  // against is `report.manage`, not `settings.manage` — the same read/write
  // separation the backend draws for cost plans.
  const canManageCostPlans = can(user, 'report.manage') && isModuleOn('budgets');
  const canManageWebhooks = isAdmin && isModuleOn('integrations');

  const tabs = ([
    ['personal', 'bi-person', true],
    ['work', 'bi-briefcase', true],
    ['calendar', 'bi-calendar-event', true],
    ['security', 'bi-shield-lock', true],
    ['system', 'bi-gear', isAdmin],
    ['modules', 'bi-toggles', isAdmin],
    ['fields', 'bi-input-cursor-text', isAdmin],
    ['geofences', 'bi-geo-alt', canManageKiosks],
    ['kiosks', 'bi-tablet', canManageKiosks],
    ['costPlans', 'bi-cash-coin', canManageCostPlans],
    ['webhooks', 'bi-broadcast', canManageWebhooks],
    ['translations', 'bi-translate', isAdmin],
    ['sso', 'bi-box-arrow-in-right', canManageSso],
  ] as const).filter(([, , shown]) => shown);
  const [activeTab, setActiveTab] = useState<(typeof tabs)[number][0]>('personal');

  return (
    <div className="container-fluid py-4">
      {/* Header */}
      <div className="row mb-4">
        <div className="col">
          <h1 className="h3 mb-0">{t('settings.title')}</h1>
          <p className="text-muted mb-0">
            {t('settings.subtitle')}
          </p>
        </div>
      </div>

      {/* Navigation Tabs */}
      <div className="row mb-4">
        <div className="col">
          <ul className="nav nav-tabs">
            {tabs.map(([tab, icon]) => (
              <li className="nav-item" key={tab}>
                <button className={`nav-link ${activeTab === tab ? 'active' : ''}`} onClick={() => setActiveTab(tab)}>
                  <i className={`bi ${icon} me-2`} aria-hidden="true"></i>{t(`settings.tabs.${tab}`)}
                </button>
              </li>
            ))}
          </ul>
        </div>
      </div>

      {activeTab === 'personal' && (
        <>
          {user && <AccountSection user={user} />}
          <PreferencesSection />
        </>
      )}

      {activeTab === 'work' && <ProfileSection />}

      {activeTab === 'calendar' && <CalendarSection />}

      {activeTab === 'security' && (
        <>
          <ChangePasswordSection />
          <TwoFactorSection />
        </>
      )}

      {activeTab === 'system' && isAdmin && (
        <>
          <SystemSection />
          <RetentionSection />
        </>
      )}

      {activeTab === 'modules' && isAdmin && <ModulesSection />}

      {activeTab === 'fields' && isAdmin && <FieldPolicySection />}

      {activeTab === 'geofences' && canManageKiosks && <GeofenceSection />}

      {activeTab === 'kiosks' && canManageKiosks && <KioskDevicesSection />}

      {activeTab === 'costPlans' && canManageCostPlans && <CostPlansSection />}

      {activeTab === 'webhooks' && canManageWebhooks && <WebhooksSection />}

      {activeTab === 'translations' && isAdmin && <TranslationOverridesSection />}

      {activeTab === 'sso' && canManageSso && <SsoProvidersSection />}
    </div>
  );
};

export default Settings;
