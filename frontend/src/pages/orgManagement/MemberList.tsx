/**
 * MemberList — Department members list with add/make-primary/remove actions.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import type { OrgUnit, UserOrgUnit } from '../../services/orgService';
import type { Employee } from '../../types';
import { personName } from '../../utils/personName';
import EmptyState from '../../components/EmptyState';
import PersonOptions from '../../components/PersonOptions';

interface Props {
  units: OrgUnit[];
  selectedUnitId: number | null;
  members: UserOrgUnit[];
  people: Employee[];
  busy: boolean;
  canManage: boolean;
  memberForm: { userId: string; isPrimary: boolean };
  onUnitSelect: (id: number | null) => void;
  onMemberFormChange: (v: { userId: string; isPrimary: boolean }) => void;
  onAddMember: (e: React.FormEvent) => void;
  onSetPrimary: (userId: number) => void;
  onRemoveMember: (userId: number) => void;
}

const MemberList: React.FC<Props> = ({
  units,
  selectedUnitId,
  members,
  people,
  busy,
  canManage,
  memberForm,
  onUnitSelect,
  onMemberFormChange,
  onAddMember,
  onSetPrimary,
  onRemoveMember,
}) => {
  const { t } = useTranslation();
  return (
  <div className="card">
    <div className="card-body">
      <div className="row g-2 mb-3">
        <div className="col-md-6">
          <label className="form-label" htmlFor="memberUnit">{t('memberList.orgUnit')}</label>
          <select
            id="memberUnit"
            className="form-select"
            value={selectedUnitId ?? ''}
            onChange={(e) => onUnitSelect(e.target.value ? Number(e.target.value) : null)}
          >
            <option value="">{t('memberList.select')}</option>
            {units.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {selectedUnitId !== null && (
        <>
          {canManage && (
            <form className="row g-2 mb-3" onSubmit={onAddMember}>
              <div className="col-md-3">
                <select
                  className="form-select"
                  aria-label={t('departments.person')}
                  value={memberForm.userId}
                  onChange={(e) => onMemberFormChange({ ...memberForm, userId: e.target.value })}
                  required
                >
                  <option value="">{t('departments.choosePerson')}</option>
                  <PersonOptions people={people.filter((p) => !members.some((m) => m.userId === Number(p.id)))} />
                </select>
              </div>
              <div className="col-md-3 d-flex align-items-center">
                <div className="form-check">
                  <input
                    type="checkbox"
                    id="memberPrimary"
                    className="form-check-input"
                    checked={memberForm.isPrimary}
                    onChange={(e) =>
                      onMemberFormChange({ ...memberForm, isPrimary: e.target.checked })
                    }
                  />
                  <label className="form-check-label" htmlFor="memberPrimary">
                    {t('memberList.primary')}
                  </label>
                </div>
              </div>
              <div className="col-md-2">
                <button className="btn btn-primary w-100" disabled={busy}>
                  {t('memberList.addMember')}
                </button>
              </div>
            </form>
          )}

          {members.length === 0 ? (
            <EmptyState
              icon="bi-people"
              title={t('memberList.emptyTitle')}
              message={t('memberList.emptyMessage')}
            />
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">{t('memberList.columns.user')}</th>
                  <th scope="col">{t('memberList.columns.primary')}</th>
                  <th scope="col">{t('memberList.columns.assigned')}</th>
                  <th scope="col" className="text-end">{t('memberList.columns.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {members.map((m) => (
                  <tr key={m.id}>
                    <td>{personName(people, m.userId)}</td>
                    <td>
                      {m.isPrimary ? (
                        <span className="badge bg-primary">{t('memberList.primaryBadge')}</span>
                      ) : (
                        '-'
                      )}
                    </td>
                    <td>{m.assignedAt}</td>
                    <td className="text-end">
                      {!m.isPrimary && canManage && (
                        <button
                          className="btn btn-sm btn-outline-primary me-1"
                          onClick={() => onSetPrimary(m.userId)}
                          disabled={busy}
                        >
                          {t('memberList.makePrimary')}
                        </button>
                      )}
                      {canManage && (
                        <button
                          className="btn btn-sm btn-outline-danger"
                          onClick={() => onRemoveMember(m.userId)}
                          disabled={busy}
                        >
                          {t('memberList.remove')}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </div>
  </div>
  );
};

export default MemberList;
