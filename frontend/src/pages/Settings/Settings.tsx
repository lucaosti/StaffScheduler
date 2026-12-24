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

  const [activeTab, setActiveTab] = useState<'personal' | 'work' | 'calendar' | 'security' | 'system' | 'modules' | 'fields' | 'geofences' | 'kiosks' | 'costPlans' | 'webhooks' | 'translations' | 'sso'>('personal');

  return (
    <div className="container-fluid py-4">
      {/* Header */}
      <div className="row mb-4">
        <div className="col">
          <h1 className="h3 mb-0">Settings</h1>
          <p className="text-muted mb-0">
            Configure your preferences and manage hospital settings
          </p>
        </div>
      </div>

      {/* Navigation Tabs */}
      <div className="row mb-4">
        <div className="col">
          <ul className="nav nav-tabs">
            <li className="nav-item">
              <button
                className={`nav-link ${activeTab === 'personal' ? 'active' : ''}`}
                onClick={() => setActiveTab('personal')}
              >
                <i className="bi bi-person me-2" aria-hidden="true"></i>Personal
              </button>
            </li>
            <li className="nav-item">
              <button
                className={`nav-link ${activeTab === 'work' ? 'active' : ''}`}
                onClick={() => setActiveTab('work')}
              >
                <i className="bi bi-briefcase me-2" aria-hidden="true"></i>Work Preferences
              </button>
            </li>
            <li className="nav-item">
              <button
                className={`nav-link ${activeTab === 'calendar' ? 'active' : ''}`}
                onClick={() => setActiveTab('calendar')}
              >
                <i className="bi bi-calendar-event me-2" aria-hidden="true"></i>Calendar
              </button>
            </li>
            <li className="nav-item">
              <button
                className={`nav-link ${activeTab === 'security' ? 'active' : ''}`}
                onClick={() => setActiveTab('security')}
              >
                <i className="bi bi-shield-lock me-2" aria-hidden="true"></i>Security
              </button>
            </li>
            {isAdmin && (
              <li className="nav-item">
                <button
                  className={`nav-link ${activeTab === 'system' ? 'active' : ''}`}
                  onClick={() => setActiveTab('system')}
                >
                  <i className="bi bi-gear me-2" aria-hidden="true"></i>System
                </button>
              </li>
            )}
            {isAdmin && (
              <li className="nav-item">
                <button
                  className={`nav-link ${activeTab === 'modules' ? 'active' : ''}`}
                  onClick={() => setActiveTab('modules')}
                >
                  <i className="bi bi-toggles me-2" aria-hidden="true"></i>Modules
                </button>
              </li>
            )}
            {isAdmin && (
              <li className="nav-item">
                <button
                  className={`nav-link ${activeTab === 'fields' ? 'active' : ''}`}
                  onClick={() => setActiveTab('fields')}
                >
                  <i className="bi bi-input-cursor-text me-2" aria-hidden="true"></i>Employee Fields
                </button>
              </li>
            )}
            {canManageKiosks && (
              <li className="nav-item">
                <button
                  className={`nav-link ${activeTab === 'geofences' ? 'active' : ''}`}
                  onClick={() => setActiveTab('geofences')}
                >
                  <i className="bi bi-geo-alt me-2" aria-hidden="true"></i>{t('settings.kiosk.geofences')}
                </button>
              </li>
            )}
            {canManageKiosks && (
              <li className="nav-item">
                <button
                  className={`nav-link ${activeTab === 'kiosks' ? 'active' : ''}`}
                  onClick={() => setActiveTab('kiosks')}
                >
                  <i className="bi bi-tablet me-2" aria-hidden="true"></i>{t('settings.kiosk.devices')}
                </button>
              </li>
            )}
            {canManageCostPlans && (
              <li className="nav-item">
                <button
                  className={`nav-link ${activeTab === 'costPlans' ? 'active' : ''}`}
                  onClick={() => setActiveTab('costPlans')}
                >
                  <i className="bi bi-cash-coin me-2" aria-hidden="true"></i>Cost Plans
                </button>
              </li>
            )}
            {canManageWebhooks && (
              <li className="nav-item">
                <button
                  className={`nav-link ${activeTab === 'webhooks' ? 'active' : ''}`}
                  onClick={() => setActiveTab('webhooks')}
                >
                  <i className="bi bi-broadcast me-2" aria-hidden="true"></i>Webhooks
                </button>
              </li>
            )}
            {isAdmin && (
              <li className="nav-item">
                <button
                  className={`nav-link ${activeTab === 'translations' ? 'active' : ''}`}
                  onClick={() => setActiveTab('translations')}
                >
                  <i className="bi bi-translate me-2" aria-hidden="true"></i>Translations
                </button>
              </li>
            )}
            {canManageSso && (
              <li className="nav-item">
                <button
                  className={`nav-link ${activeTab === 'sso' ? 'active' : ''}`}
                  onClick={() => setActiveTab('sso')}
                >
                  <i className="bi bi-box-arrow-in-right me-2" aria-hidden="true"></i>Single Sign-On
                </button>
              </li>
            )}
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
