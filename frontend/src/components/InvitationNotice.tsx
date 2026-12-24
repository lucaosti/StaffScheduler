/**
 * What became of an invitation: emailed, or, on a system without email, the
 * one-time link the administrator has to hand over. Renders nothing for an
 * account that was not invited.
 *
 * @author Luca Ostinelli
 */

import React, { useId } from 'react';
import { useTranslation } from 'react-i18next';
import type { Invited } from '../types';

const InvitationNotice: React.FC<{ account: ({ email: string } & Invited) | null }> = ({ account }) => {
  const { t } = useTranslation();
  const id = useId();
  if (account?.invitationLink === undefined) return null;

  const { email, invitationLink } = account;
  return (
    <div className="alert alert-success" role="status">
      {invitationLink === null ? (
        t('invitation.emailed', { email })
      ) : (
        <>
          <label className="form-label" htmlFor={id}>{t('invitation.handOver', { email })}</label>
          <input
            id={id}
            className="form-control font-monospace"
            value={invitationLink}
            onFocus={(e) => e.target.select()}
            readOnly
          />
        </>
      )}
    </div>
  );
};

export default InvitationNotice;
