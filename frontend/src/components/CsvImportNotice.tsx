/**
 * What a CSV import created, with the one-time links to hand over.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import type { CsvImportResult } from '../types';
import InvitationNotice from './InvitationNotice';

const CsvImportNotice: React.FC<{ result: CsvImportResult | undefined }> = ({ result }) => {
  const { t } = useTranslation();
  if (!result) return null;
  return (
    <>
      <div className="alert alert-success" role="status">{t('csvImport.done', { count: result.inserted })}</div>
      {result.invitationLinks?.map(({ email, link }) => (
        <InvitationNotice key={email} account={{ email, invitationLink: link }} />
      ))}
    </>
  );
};

export default CsvImportNotice;
