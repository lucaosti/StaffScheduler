/**
 * MethodRow — one two-factor method's status row plus its enroll/disable
 * forms, when this row is the one active in useTwoFactorEnrollment's state
 * machine. See TwoFactorSection.tsx.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { TwoFactorMethodType, TwoFactorSetup } from '../../services/twoFactorService';
import type { EnrollmentStep, PossessionProof } from './useTwoFactorEnrollment';

const METHOD_LABELS: Record<TwoFactorMethodType, string> = {
  totp: 'Authenticator app',
  webauthn: 'Passkey',
  email: 'Email code',
};

const METHOD_DESCRIPTIONS: Record<TwoFactorMethodType, string> = {
  totp: 'A time-based code from an authenticator app (Google Authenticator, 1Password, etc.).',
  webauthn: 'A passkey stored on this device or a security key.',
  email: 'A one-time code sent to your account email.',
};

const PROOF_ACTION: Record<PossessionProof['action'], string> = { disable: 'turn off', setup: 'set up' };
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
}) => (
  <div className="border rounded p-3 mb-3">
    <div className="d-flex justify-content-between align-items-start">
      <div>
        <h3 className="h6 mb-1">{METHOD_LABELS[methodType]}</h3>
        <p className="text-muted small mb-2">{METHOD_DESCRIPTIONS[methodType]}</p>
        <span className={`badge ${isEnabled ? 'bg-success' : 'bg-secondary'}`}>
          {isEnabled ? 'Enabled' : 'Not enabled'}
        </span>
      </div>
      {isEnabled && !proof && (
        <button
          type="button"
          className="btn btn-sm btn-outline-danger"
          onClick={() => onStartDisable(methodType)}
        >
          Turn off
        </button>
      )}
      {!isEnabled && !isEnrolling && !proof && (
        <button
          type="button"
          className="btn btn-sm btn-primary"
          onClick={() => onStartEnrollment(methodType)}
          disabled={busy}
        >
          Set up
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
          Continue with passkey to {PROOF_ACTION[proof.action]}
        </button>
        <button type="button" className="btn btn-link" onClick={onShowProofInput}>
          Use a recovery code instead
        </button>
        <button type="button" className="btn btn-link" onClick={onCancelProof}>
          Cancel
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
          Send code to my email
        </button>
        <button type="button" className="btn btn-link" onClick={onShowProofInput}>
          Use a recovery code instead
        </button>
        <button type="button" className="btn btn-link" onClick={onCancelProof}>
          Cancel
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
              ? 'Code from this method, or a recovery code'
              : `Code from your current method (${METHOD_LABELS[proof.method]}), or a recovery code`}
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
            Confirm {PROOF_ACTION[proof.action]}
          </button>
          <button type="button" className="btn btn-link" onClick={onCancelProof}>
            Cancel
          </button>
        </div>
      </form>
    )}

    {isEnrolling && methodType === 'totp' && step.phase === 'setup' && (
      <form className="mt-2" onSubmit={onTotpOrEmailSubmit('totp')}>
        <p className="mb-1">
          Add this to your authenticator app, then enter the code it shows.
        </p>
        <p className="font-monospace small">
          <span className="d-block">{String(step.data.otpauthUri ?? '')}</span>
          <span className="d-block text-muted">Secret: {String(step.data.secret ?? '')}</span>
        </p>
        <div className="row g-2 align-items-end">
          <div className="col-auto">
            <label className="form-label" htmlFor="twofa-totp-code">Code from your app</label>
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
              Enable
            </button>
            <button type="button" className="btn btn-link" onClick={onCancelEnrollment}>
              Cancel
            </button>
          </div>
        </div>
      </form>
    )}

    {isEnrolling && methodType === 'email' && step.phase === 'setup' && (
      <form className="mt-2" onSubmit={onTotpOrEmailSubmit('email')}>
        <p className="mb-2">We sent a code to your account email. Enter it below.</p>
        <div className="row g-2 align-items-end">
          <div className="col-auto">
            <label className="form-label" htmlFor="twofa-email-code">Code from your email</label>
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
              Enable
            </button>
            <button type="button" className="btn btn-link" onClick={onCancelEnrollment}>
              Cancel
            </button>
          </div>
        </div>
      </form>
    )}

    {isEnrolling && methodType === 'webauthn' && step.phase === 'webauthn-ready' && (
      <div className="mt-2">
        <p className="mb-2">
          Your browser will ask you to create a passkey using this device or a security key.
        </p>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => onWebAuthnContinue(step.data)}
          disabled={busy}
        >
          Continue with passkey
        </button>
        <button type="button" className="btn btn-link" onClick={onCancelEnrollment}>
          Cancel
        </button>
      </div>
    )}
  </div>
);

export default MethodRow;
