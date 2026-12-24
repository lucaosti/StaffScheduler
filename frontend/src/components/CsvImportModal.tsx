/**
 * The dialog that imports a CSV file: a template to start from, the file, and
 * the rows the server refused, by number. A file is imported whole or not at
 * all, so the person corrects it and chooses it again.
 *
 * @author Luca Ostinelli
 */

import React, { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../services/apiUtils';
import FormModal from './FormModal';

interface Props {
  title: string;
  /** What the columns of the file are. */
  help: string;
  template: { fileName: string; csv: string };
  /** False while a choice in `children` is missing. */
  isReady: boolean;
  isImporting: boolean;
  error: unknown;
  /** Called when another file is chosen: `error` is about the previous one. */
  onReset: () => void;
  onImport: (csv: string) => void;
  onClose: () => void;
  children: React.ReactNode;
}

const CsvImportModal: React.FC<Props> = ({
  title,
  help,
  template,
  isReady,
  isImporting,
  error,
  onReset,
  onImport,
  onClose,
  children,
}) => {
  const { t } = useTranslation();
  const id = useId();
  const [csv, setCsv] = useState('');
  const [notUtf8, setNotUtf8] = useState(false);
  const refusedRows = error instanceof ApiError ? (error.details ?? []).filter(({ row }) => row !== undefined) : [];

  const chooseFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    onReset();
    setCsv('');
    setNotUtf8(false);
    const reader = new FileReader();
    reader.onload = () => {
      try {
        // readAsText would replace the letters it cannot read, and import garbled names.
        setCsv(new TextDecoder('utf-8', { fatal: true }).decode(reader.result as ArrayBuffer));
      } catch {
        setNotUtf8(true);
      }
    };
    reader.readAsArrayBuffer(file);
  };

  // A browser reports no change when the same file, now corrected, is chosen again.
  const forgetFile = (e: React.MouseEvent<HTMLInputElement>) => {
    e.currentTarget.value = '';
    setCsv('');
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    onImport(csv);
  };

  return (
    <FormModal
      title={title}
      error={notUtf8 ? t('csvImport.notUtf8') : error}
      isSaving={isImporting}
      submitLabel={t('csvImport.submit')}
      canSubmit={isReady && csv !== ''}
      onSubmit={submit}
      onClose={onClose}
    >
      {refusedRows.length > 0 && (
        <ul className="overflow-auto" style={{ maxHeight: '12rem' }}>
          {refusedRows.map(({ row, message }) => (
            <li key={row}>{t('csvImport.refusedRow', { row, message })}</li>
          ))}
        </ul>
      )}
      <p>{help}</p>
      {children}
      <a
        className="btn btn-sm btn-outline-secondary mb-3"
        href={`data:text/csv;charset=utf-8,${encodeURIComponent(template.csv)}`}
        download={template.fileName}
      >
        <i className="bi bi-download me-1" aria-hidden="true"></i>
        {t('csvImport.template')}
      </a>
      <div>
        <label className="form-label" htmlFor={id}>{t('csvImport.file')}</label>
        <input
          id={id}
          type="file"
          accept=".csv,text/csv"
          className="form-control"
          aria-describedby={`${id}-help`}
          onClick={forgetFile}
          onChange={chooseFile}
        />
        <div id={`${id}-help`} className="form-text">{t('csvImport.fileHelp')}</div>
      </div>
    </FormModal>
  );
};

export default CsvImportModal;
