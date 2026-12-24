/**
 * useTwoFactorEnrollment — the enroll/disable state machine for
 * TwoFactorSection: which method (if any) is being enrolled or disabled,
 * the current step of that flow, and the mutating calls themselves.
 *
 * Turning a method off, and adding one to an account that already has one,
 * both start by proving possession of an enabled method (`proof`).
 *
 * Only one flow runs at a time: `enrolling` and `proof` each hold a single
 * method rather than a flag per method, so starting a second flow replaces
 * the first.
 *
 * @author Luca Ostinelli
 */

import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../../contexts/AuthContext';
import { useActionFeedback } from '../../hooks/useActionFeedback';
import { twoFactorMethodsKey } from '../../hooks/useTwoFactorMethods';
import {
  beginTwoFactorSetup,
  disableTwoFactor,
  enableTwoFactor,
  requestTwoFactorChallenge,
  TwoFactorMethodType,
  TwoFactorSetup,
} from '../../services/twoFactorService';
import { runWebAuthnAuthentication, runWebAuthnRegistration } from '../../services/webAuthnClient';
import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';

export type EnrollmentStep =
  | { phase: 'idle' }
  | { phase: 'setup'; data: TwoFactorSetup }
  | { phase: 'webauthn-ready'; data: TwoFactorSetup };

/** A proof of possession in progress, and what it is for. */
export interface PossessionProof {
  action: 'disable' | 'setup';
  /** The method being turned off or added. */
  target: TwoFactorMethodType;
  /** The enabled method whose code is asked for. */
  method: TwoFactorMethodType;
}

export function useTwoFactorEnrollment(enabledMethods: TwoFactorMethodType[]) {
  const { refreshUser } = useAuth();
  const { message, setMessage, run: act } = useActionFeedback();
  const queryClient = useQueryClient();

  const [enrolling, setEnrolling] = useState<TwoFactorMethodType | null>(null);
  const [step, setStep] = useState<EnrollmentStep>({ phase: 'idle' });
  const [proof, setProof] = useState<PossessionProof | null>(null);
  const [proofInputShown, setProofInputShown] = useState(false);
  const [code, setCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);

  const loadMethods = () => queryClient.invalidateQueries({ queryKey: twoFactorMethodsKey });

  const beginSetup = (
    methodType: TwoFactorMethodType,
    current?: { currentCode: string; currentMethodType: TwoFactorMethodType }
  ) =>
    beginTwoFactorSetup(methodType, current).then((res) => {
      const data = res.data ?? {};
      setEnrolling(methodType);
      setStep(methodType === 'webauthn' ? { phase: 'webauthn-ready', data } : { phase: 'setup', data });
    });

  const startProof = (next: PossessionProof) => {
    setProof(next);
    setProofInputShown(next.method === 'totp');
    setCode('');
    setMessage(null);
  };

  const cancelProof = () => {
    setProof(null);
    setMessage(null);
  };

  const startEnrollment = async (methodType: TwoFactorMethodType) => {
    setEnrolling(null);
    if (enabledMethods.length > 0) {
      startProof({ action: 'setup', target: methodType, method: enabledMethods[0] });
      return;
    }
    setBusy(true);
    setCode('');
    await act(beginSetup(methodType));
    setBusy(false);
  };

  const cancelEnrollment = () => {
    setEnrolling(null);
    setStep({ phase: 'idle' });
    setCode('');
    setMessage(null);
  };

  const confirmEnrollment = async (methodType: TwoFactorMethodType, confirmCode: string) => {
    setBusy(true);
    const ok = await act(
      enableTwoFactor(confirmCode, methodType).then((res) => {
        // Held in state rather than shown from the response and forgotten:
        // this may be the only time the server ever produces them.
        if (res.data?.recoveryCodes.length) setRecoveryCodes(res.data.recoveryCodes);
      })
    );
    if (ok) {
      setEnrolling(null);
      setStep({ phase: 'idle' });
      setCode('');
      await Promise.all([loadMethods(), refreshUser()]);
    }
    setBusy(false);
  };

  const handleTotpOrEmailSubmit = (methodType: TwoFactorMethodType) => (e: React.FormEvent) => {
    e.preventDefault();
    void confirmEnrollment(methodType, code);
  };

  const handleWebAuthnContinue = async (data: TwoFactorSetup) => {
    setBusy(true);
    const ok = await act(
      runWebAuthnRegistration(data as unknown as PublicKeyCredentialCreationOptionsJSON).then((response) =>
        confirmEnrollment('webauthn', response)
      )
    );
    if (!ok) setBusy(false);
  };

  const startDisable = (methodType: TwoFactorMethodType) =>
    startProof({ action: 'disable', target: methodType, method: methodType });

  /** Presents the proof: the code goes with the request it authorises. */
  const finishProof = async ({ action, target, method }: PossessionProof, proofCode: string) => {
    const ok = await act(
      action === 'disable'
        ? disableTwoFactor(proofCode, target)
        : beginSetup(target, { currentCode: proofCode, currentMethodType: method })
    );
    if (!ok) return;
    setProof(null);
    setCode('');
    if (action === 'disable') await Promise.all([loadMethods(), refreshUser()]);
  };

  /** For email: sends a fresh code and reveals the input for it. */
  const requestEmailProof = async () => {
    setBusy(true);
    const ok = await act(requestTwoFactorChallenge('email'));
    if (ok) setProofInputShown(true);
    setBusy(false);
  };

  /** For WebAuthn: the passkey assertion IS the proof, so request the challenge and run the ceremony in one action — there is no code to type. */
  const runWebAuthnProof = async (current: PossessionProof) => {
    setBusy(true);
    await act(
      requestTwoFactorChallenge('webauthn').then((res) => {
        if (!res.data) throw new Error('No WebAuthn challenge was returned');
        return runWebAuthnAuthentication(res.data as unknown as PublicKeyCredentialRequestOptionsJSON).then(
          (response) => finishProof(current, response)
        );
      })
    );
    setBusy(false);
  };

  const submitProof = async (current: PossessionProof) => {
    setBusy(true);
    await finishProof(current, code);
    setBusy(false);
  };

  return {
    message,
    setMessage,
    enrolling,
    step,
    proof,
    proofInputShown,
    showProofInput: () => setProofInputShown(true),
    code,
    setCode,
    recoveryCodes,
    setRecoveryCodes,
    busy,
    startEnrollment,
    cancelEnrollment,
    handleTotpOrEmailSubmit,
    handleWebAuthnContinue,
    startDisable,
    cancelProof,
    requestEmailProof,
    runWebAuthnProof,
    submitProof,
  };
}
