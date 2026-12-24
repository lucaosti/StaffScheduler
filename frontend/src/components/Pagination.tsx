/**
 * Previous/next controls for a server-paginated list. Renders nothing while
 * everything fits on the first page.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';

interface Props {
  page: number;
  pageSize: number;
  total: number;
  onChange: (page: number) => void;
}

const Pagination: React.FC<Props> = ({ page, pageSize, total, onChange }) => {
  const { t } = useTranslation();
  if (page === 1 && total <= pageSize) return null;

  return (
    <div className="card-footer d-flex align-items-center justify-content-between">
      <button
        type="button"
        className="btn btn-sm btn-outline-secondary"
        disabled={page <= 1}
        onClick={() => onChange(page - 1)}
        aria-label={t('common.pagination.previousAriaLabel')}
      >
        <i className="bi bi-chevron-left" aria-hidden="true"></i> {t('common.pagination.previous')}
      </button>
      <small className="text-muted">
        {t('common.pagination.showing', {
          from: Math.min((page - 1) * pageSize + 1, total),
          to: Math.min(page * pageSize, total),
          total,
        })}
      </small>
      <button
        type="button"
        className="btn btn-sm btn-outline-secondary"
        disabled={page * pageSize >= total}
        onClick={() => onChange(page + 1)}
        aria-label={t('common.pagination.nextAriaLabel')}
      >
        {t('common.pagination.next')} <i className="bi bi-chevron-right" aria-hidden="true"></i>
      </button>
    </div>
  );
};

export default Pagination;
