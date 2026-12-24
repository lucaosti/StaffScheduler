/**
 * How the holder of a new account will first sign in: through an invitation,
 * so that nobody else ever knows the password, or with one set for them.
 *
 * @author Luca Ostinelli
 */

import React, { useId } from 'react';
import { useTranslation } from 'react-i18next';
import type { InitialCredential } from '../types';

interface Props {
  value: InitialCredential;
  onChange: (value: InitialCredential) => void;
}

const CredentialChoice: React.FC<Props> = ({ value, onChange }) => {
  const { t } = useTranslation();
  const id = useId();
  const invited = 'sendInvitation' in value;

  return (
    <fieldset>
      <legend className="form-label fs-6">{t('credential.legend')}</legend>
      <div className="form-check">
        <input
          id={`${id}-invite`}
          type="radio"
          className="form-check-input"
          name={id}
          checked={invited}
          onChange={() => onChange({ sendInvitation: true })}
          aria-describedby={`${id}-invite-help`}
        />
        <label className="form-check-label" htmlFor={`${id}-invite`}>{t('credential.invite')}</label>
        <div id={`${id}-invite-help`} className="form-text mt-0">{t('credential.inviteHelp')}</div>
      </div>
      <div className="form-check">
        <input
          id={`${id}-set`}
          type="radio"
          className="form-check-input"
          name={id}
          checked={!invited}
          onChange={() => onChange({ password: '' })}
        />
        <label className="form-check-label" htmlFor={`${id}-set`}>{t('credential.setPassword')}</label>
      </div>
      {'password' in value && (
        <div className="mt-2">
          <label className="form-label" htmlFor={`${id}-password`}>{t('credential.password')}</label>
          <input
            id={`${id}-password`}
            type="password"
            className="form-control"
            value={value.password}
            onChange={(e) => onChange({ password: e.target.value })}
            minLength={8}
            autoComplete="new-password"
            aria-describedby={`${id}-password-help`}
            required
          />
          <div id={`${id}-password-help`} className="form-text">{t('credential.passwordHelp')}</div>
        </div>
      )}
    </fieldset>
  );
};

export default CredentialChoice;
