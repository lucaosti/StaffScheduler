/**
 * usePolicyActions — create/toggle/delete handlers and the
 * compliance-preset apply flow. Extracted out of Policies.tsx;
 * the shared error banner and confirm modal stay owned by the page since
 * they are visible across both tabs.
 *
 * @author Luca Ostinelli
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as policyService from '../../services/policyService';
import type { CreatePolicyInput, Policy, CompliancePreset } from '../../services/policyService';

interface ConfirmState {
  show: boolean;
  title: string;
  message: string;
  onConfirm: () => void;
}

export function usePolicyActions(
  presets: CompliancePreset[],
  refresh: () => void,
  setError: (message: string | null) => void,
  setConfirm: (state: ConfirmState) => void
) {
  const { t } = useTranslation();
  const [selectedPreset, setSelectedPreset] = useState('');
  const [busy, setBusy] = useState(false);

  const handleApplyPreset = () => {
    if (!selectedPreset) return;
    const preset = presets.find((p) => p.key === selectedPreset);
    const ruleCount = preset?.rules.length;
    setConfirm({
      show: true,
      title: t('policies.preset.title'),
      message: t('policies.preset.confirmMessage', {
        name: preset?.name ?? selectedPreset,
        count: ruleCount !== undefined ? String(ruleCount) : t('policies.preset.countFallback'),
        policyWord:
          ruleCount === 1 ? t('policies.preset.policySingular') : t('policies.preset.policyPlural'),
      }),
      onConfirm: async () => {
        setConfirm({ show: false, title: '', message: '', onConfirm: () => undefined });
        setBusy(true);
        setError(null);
        try {
          await policyService.applyPreset(selectedPreset);
          setSelectedPreset('');
          await refresh();
        } catch (err) {
          setError((err as Error).message);
        } finally {
          setBusy(false);
        }
      },
    });
  };

  const handleCreatePolicy = async (input: CreatePolicyInput): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await policyService.createPolicy({ ...input, description: input.description || null });
      await refresh();
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePolicyActive = async (p: Policy) => {
    setBusy(true);
    setError(null);
    try {
      await policyService.updatePolicy(p.id, { isActive: !p.isActive });
      await refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleDeletePolicy = (id: number) => {
    setConfirm({
      show: true,
      title: t('policies.deletePolicy.title'),
      message: t('policies.deletePolicy.message'),
      onConfirm: async () => {
        setConfirm({ show: false, title: '', message: '', onConfirm: () => undefined });
        setBusy(true);
        setError(null);
        try {
          await policyService.deletePolicy(id);
          await refresh();
        } catch (err) {
          setError((err as Error).message);
        } finally {
          setBusy(false);
        }
      },
    });
  };

  return {
    selectedPreset,
    setSelectedPreset,
    busy,
    handleApplyPreset,
    handleCreatePolicy,
    handleTogglePolicyActive,
    handleDeletePolicy,
  };
}
