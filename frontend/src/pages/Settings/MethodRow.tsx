/**
 * MethodRow — one two-factor method's status row plus its enroll/disable
 * forms, when this row is the one active in useTwoFactorEnrollment's state
 * machine. See TwoFactorSection.tsx.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { TwoFactorMethodType, TwoFactorSetup } from '../../services/twoFactorService';
import type { EnrollmentStep, PossessionProof } from './useTwoFactorEnrollment';

const PROOF_BUTTON: Record<PossessionProof['action'], string> = {
  disable: 'btn-outline-danger',
  setup: 'btn-primary',
};

interface Props {
  methodType: TwoFactorMethodType;
  isEnabled: boolean;
  isEnrolling: boolean;
  /** Set while this row's action waits for a code from an enabled method. */
  proof: PossessionProof | null;
  proofInputShown: boolean;
  step: EnrollmentStep;
  code: string;
  busy: boolean;
  onStartEnrollment: (methodType: TwoFactorMethodType) => void;
  onCancelEnrollment: () => void;
  onTotpOrEmailSubmit: (methodType: TwoFactorMethodType) => (e: React.FormEvent) => void;
  onWebAuthnContinue: (data: TwoFactorSetup) => void;
  onStartDisable: (methodType: TwoFactorMethodType) => void;
  onCancelProof: () => void;
  onRequestEmailProof: () => void;
  onRunWebAuthnProof: (proof: PossessionProof) => void;
  onSubmitProof: (proof: PossessionProof) => void;
  onShowProofInput: () => void;
  onCodeChange: (value: string) => void;
}

const MethodRow: React.FC<Props> = ({
  methodType,
  isEnabled,
  isEnrolling,
  proof,
  proofInputShown,
  step,
  code,
  busy,
  onStartEnrollment,
  onCancelEnrollment,
  onTotpOrEmailSubmit,
  onWebAuthnContinue,
  onStartDisable,
  onCancelProof,
  onRequestEmailProof,
  onRunWebAuthnProof,
  onSubmitProof,
  onShowProofInput,
  onCodeChange,
}) => {
  const { t } = useTranslation();
  return (
    <div className="border rounded p-3 mb-3">
      <div className="d-flex justify-content-between align-items-start">
        <div>
          <h3 className="h6 mb-1">{t(`settings.twoFactor.names.${methodType}`)}</h3>
          <p className="text-muted small mb-2">{t(`settings.twoFactor.descriptions.${methodType}`)}</p>
          <span className={`badge ${isEnabled ? 'bg-success' : 'bg-secondary'}`}>
            {isEnabled ? t('settings.twoFactor.enabled') : t('settings.twoFactor.notEnabled')}
          </span>
        </div>
        {isEnabled && !proof && (
          <button
            type="button"
            className="btn btn-sm btn-outline-danger"
            onClick={() => onStartDisable(methodType)}
          >
            {t('settings.twoFactor.turnOff')}
          </button>
        )}
        {!isEnabled && !isEnrolling && !proof && (
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={() => onStartEnrollment(methodType)}
            disabled={busy}
          >
            {t('settings.twoFactor.setUp')}
          </button>
        )}
      </div>

      {proof?.method === 'webauthn' && !proofInputShown && (
        <div className="mt-2">
          <button
            type="button"
            className={`btn ${PROOF_BUTTON[proof.action]}`}
            onClick={() => onRunWebAuthnProof(proof)}
            disabled={busy}
          >
            {t(`settings.twoFactor.passkeyTo.${proof.action}`)}
          </button>
          <button type="button" className="btn btn-link" onClick={onShowProofInput}>
            {t('settings.twoFactor.useRecoveryCode')}
          </button>
          <button type="button" className="btn btn-link" onClick={onCancelProof}>
            {t('common.cancel')}
          </button>
        </div>
      )}

      {proof?.method === 'email' && !proofInputShown && (
        <div className="mt-2">
          <button
            type="button"
            className={`btn ${PROOF_BUTTON[proof.action]}`}
            onClick={onRequestEmailProof}
            disabled={busy}
          >
            {t('settings.twoFactor.sendCode')}
          </button>
          <button type="button" className="btn btn-link" onClick={onShowProofInput}>
            {t('settings.twoFactor.useRecoveryCode')}
          </button>
          <button type="button" className="btn btn-link" onClick={onCancelProof}>
            {t('common.cancel')}
          </button>
        </div>
      )}

      {proof && proofInputShown && (
        <form
          className="row g-2 align-items-end mt-2"
          onSubmit={(e) => {
            e.preventDefault();
            onSubmitProof(proof);
          }}
        >
          <div className="col-auto">
            <label className="form-label" htmlFor={`twofa-proof-code-${methodType}`}>
              {proof.action === 'disable'
                ? t('settings.twoFactor.codeFromThis')
                : t('settings.twoFactor.codeFromCurrent', { method: t(`settings.twoFactor.names.${proof.method}`) })}
            </label>
            <input
              id={`twofa-proof-code-${methodType}`}
              className="form-control"
              value={code}
              onChange={(e) => onCodeChange(e.target.value)}
              required
              autoFocus
            />
          </div>
          <div className="col-auto">
            <button type="submit" className={`btn ${PROOF_BUTTON[proof.action]}`} disabled={busy}>
              {t(`settings.twoFactor.confirmTo.${proof.action}`)}
            </button>
            <button type="button" className="btn btn-link" onClick={onCancelProof}>
              {t('common.cancel')}
            </button>
          </div>
        </form>
      )}

      {isEnrolling && methodType === 'totp' && step.phase === 'setup' && (
        <form className="mt-2" onSubmit={onTotpOrEmailSubmit('totp')}>
          <p className="mb-1">
            {t('settings.twoFactor.totpHelp')}
          </p>
          <p className="font-monospace small">
            <span className="d-block">{String(step.data.otpauthUri ?? '')}</span>
            <span className="d-block text-muted">{t('settings.twoFactor.secret', { secret: String(step.data.secret ?? '') })}</span>
          </p>
          <div className="row g-2 align-items-end">
            <div className="col-auto">
              <label className="form-label" htmlFor="twofa-totp-code">{t('settings.twoFactor.codeFromApp')}</label>
              <input
                id="twofa-totp-code"
                className="form-control"
                value={code}
                onChange={(e) => onCodeChange(e.target.value)}
                required
                autoFocus
              />
            </div>
            <div className="col-auto">
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {t('settings.twoFactor.enable')}
              </button>
              <button type="button" className="btn btn-link" onClick={onCancelEnrollment}>
                {t('common.cancel')}
              </button>
            </div>
          </div>
        </form>
      )}

      {isEnrolling && methodType === 'email' && step.phase === 'setup' && (
        <form className="mt-2" onSubmit={onTotpOrEmailSubmit('email')}>
          <p className="mb-2">{t('settings.twoFactor.emailHelp')}</p>
          <div className="row g-2 align-items-end">
            <div className="col-auto">
              <label className="form-label" htmlFor="twofa-email-code">{t('settings.twoFactor.codeFromEmail')}</label>
              <input
                id="twofa-email-code"
                className="form-control"
                value={code}
                onChange={(e) => onCodeChange(e.target.value)}
                autoComplete="one-time-code"
                inputMode="numeric"
                required
                autoFocus
              />
            </div>
            <div className="col-auto">
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {t('settings.twoFactor.enable')}
              </button>
              <button type="button" className="btn btn-link" onClick={onCancelEnrollment}>
                {t('common.cancel')}
              </button>
            </div>
          </div>
        </form>
      )}

      {isEnrolling && methodType === 'webauthn' && step.phase === 'webauthn-ready' && (
        <div className="mt-2">
          <p className="mb-2">
            {t('settings.twoFactor.passkeyHelp')}
          </p>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => onWebAuthnContinue(step.data)}
            disabled={busy}
          >
            {t('settings.twoFactor.continuePasskey')}
          </button>
          <button type="button" className="btn btn-link" onClick={onCancelEnrollment}>
            {t('common.cancel')}
          </button>
        </div>
      )}
    </div>
  );
};

export default MethodRow;
