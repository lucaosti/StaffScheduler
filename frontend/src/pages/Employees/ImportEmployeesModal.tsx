/**
 * Imports new employees from a CSV file. The org unit and the way of signing in
 * are chosen once, for everyone in the file.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import CredentialChoice from '../../components/CredentialChoice';
import CsvImportModal from '../../components/CsvImportModal';
import OrgUnitSelect from '../../components/OrgUnitSelect';
import { useImportEmployees } from '../../hooks/useEmployees';
import type { CsvImportResult, InitialCredential } from '../../types';

const TEMPLATE = {
  fileName: 'employees.csv',
  csv: 'email,firstName,lastName,role,employeeId,phone,position,hourlyRate\r\n',
};

interface Props {
  onImported: (result: CsvImportResult | undefined) => void;
  onClose: () => void;
}

const ImportEmployeesModal: React.FC<Props> = ({ onImported, onClose }) => {
  const { t } = useTranslation();
  const [orgUnitId, setOrgUnitId] = useState<number>();
  const [credential, setCredential] = useState<InitialCredential>({ sendInvitation: true });
  const { mutate, isPending, error, reset } = useImportEmployees();

  const importFile = (csv: string) =>
    mutate({ csv, orgUnitId: orgUnitId as number, credential }, { onSuccess: ({ data }) => onImported(data) });

  return (
    <CsvImportModal
      title={t('employees.import.title')}
      help={t('employees.import.help')}
      template={TEMPLATE}
      isReady={orgUnitId !== undefined && !('password' in credential && credential.password.length < 8)}
      isImporting={isPending}
      error={error}
      onReset={reset}
      onImport={importFile}
      onClose={onClose}
    >
      <div className="mb-3">
        <OrgUnitSelect value={orgUnitId} onChange={setOrgUnitId} />
      </div>
      <div className="mb-3">
        <CredentialChoice value={credential} onChange={setCredential} />
      </div>
    </CsvImportModal>
  );
};

export default ImportEmployeesModal;
