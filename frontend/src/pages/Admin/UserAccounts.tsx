/**
 * User accounts — who can sign in, and with which roles.
 *
 * WHY THIS IS NOT THE EMPLOYEES PAGE. `/employees` is the staff record used
 * for scheduling; this is the ACCOUNT. They share a person and almost nothing
 * else, and conflating them is how a deactivated account keeps appearing in a
 * roster. The page says which of the two it is, because "user" and "employee"
 * are the same word to most readers.
 *
 * WHY DEACTIVATE AND NOT DELETE. The endpoint is `DELETE`; the effect is to
 * set `is_active = 0`. The row stays, and so does everything hanging off it —
 * assignments worked, decisions made, the audit trail. That is the right
 * behaviour and the wrong word, so the control says what happens rather than
 * what the verb is. An account with history cannot simply disappear, and a
 * button promising it would be lying.
 *
 * WHY INACTIVE ACCOUNTS ARE LISTED. Hiding them would make a deactivated
 * account indistinguishable from one that was never created — which is the
 * question someone is asking when they cannot find a colleague.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../contexts/AuthContext';
import ConfirmModal from '../../components/ConfirmModal';
import CredentialChoice from '../../components/CredentialChoice';
import ExportCsvLink from '../../components/ExportCsvLink';
import InvitationNotice from '../../components/InvitationNotice';
import OrgUnitSelect from '../../components/OrgUnitSelect';
import { can } from '../../utils/permissions';
import QueryState from '../../components/QueryState';
import { useFreedDutiesText, useUserAccountsQuery, useUserAccountMutations } from '../../hooks/useUserAccounts';
import { useRolesAndPermissionsQuery } from '../../hooks/useRbac';
import type { UserAccount } from '../../services/userAccountService';
import type { InitialCredential, Invited } from '../../types';
import { useActionFeedback } from '../../hooks/useActionFeedback';
import ErasePersonModal from './ErasePersonModal';

const UserAccounts: React.FC = () => {
  const { t } = useTranslation();
  const { user } = useAuth();
  const { message, run: act } = useActionFeedback();
  const canRead = can(user, 'user.read', 'user.read_all');
  const canManage = can(user, 'user.manage');
  const canListRoles = can(user, 'role.manage');
  const canManagePrivacy = can(user, 'privacy.manage');

  const [search, setSearch] = useState('');
  const [email, setEmail] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [credential, setCredential] = useState<InitialCredential>({ sendInvitation: true });
  const [roleId, setRoleId] = useState('');
  const [orgUnitId, setOrgUnitId] = useState<number>();
  const [invited, setInvited] = useState<({ email: string } & Invited) | null>(null);
  const [erasing, setErasing] = useState<UserAccount | null>(null);
  const [deactivating, setDeactivating] = useState<UserAccount | null>(null);
  const freedDuties = useFreedDutiesText(deactivating?.id);

  const accounts = useUserAccountsQuery(search ? { search } : {}, canRead);
  const rbac = useRolesAndPermissionsQuery(canListRoles);
  const { create, update, deactivate, sendLink } = useUserAccountMutations();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    await act(
      create
        .mutateAsync({
          email,
          firstName,
          lastName,
          ...credential,
          orgUnitId,
          ...(roleId ? { roleIds: [Number(roleId)] } : {}),
        })
        .then(({ data }) => {
          setInvited(data ?? null);
          setEmail('');
          setFirstName('');
          setLastName('');
          setCredential({ sendInvitation: true });
        })
    );
  };

  if (!canRead) {
    return (
      <div className="container-fluid py-3">
        <h1 className="h4">{t('admin.userAccounts.title')}</h1>
        <p className="text-muted">{t('admin.userAccounts.noPermission')}</p>
      </div>
    );
  }

  return (
    <div className="container-fluid py-3">
      <h1 className="h4 mb-1">{t('admin.userAccounts.title')}</h1>
      <p className="text-muted">
        {t('admin.userAccounts.subtitle')}
      </p>

      {message && (
        <div className="alert alert-warning" role="alert">
          {message}
        </div>
      )}

      <InvitationNotice account={invited} />

      {erasing && <ErasePersonModal account={erasing} onClose={() => setErasing(null)} />}

      {deactivating && (
        <ConfirmModal
          show
          title={t('admin.userAccounts.deactivateTitle', {
            name: `${deactivating.firstName} ${deactivating.lastName}`.trim(),
          })}
          message={`${t('admin.userAccounts.deactivateWarning')} ${freedDuties}`}
          confirmLabel={t('admin.userAccounts.deactivate')}
          cancelLabel={t('common.cancel')}
          onConfirm={() => {
            setDeactivating(null);
            act(deactivate.mutateAsync(deactivating.id));
          }}
          onCancel={() => setDeactivating(null)}
        />
      )}

      {canManage && (
        <form className="row g-2 align-items-end mb-4" onSubmit={submit}>
          <div className="col-md-3">
            <label className="form-label" htmlFor="account-email">{t('admin.userAccounts.form.email')}</label>
            <input
              id="account-email"
              type="email"
              className="form-control"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
            />
          </div>
          <div className="col-md-2">
            <label className="form-label" htmlFor="account-first">{t('admin.userAccounts.form.firstName')}</label>
            <input
              id="account-first"
              className="form-control"
              value={firstName}
              onChange={(e) => setFirstName(e.target.value)}
              required
            />
          </div>
          <div className="col-md-2">
            <label className="form-label" htmlFor="account-last">{t('admin.userAccounts.form.lastName')}</label>
            <input
              id="account-last"
              className="form-control"
              value={lastName}
              onChange={(e) => setLastName(e.target.value)}
              required
            />
          </div>
          {canListRoles && (
            <div className="col-md-2">
              <label className="form-label" htmlFor="account-role">{t('admin.userAccounts.form.role')}</label>
              <select
                id="account-role"
                className="form-select"
                aria-describedby="account-role-help"
                value={roleId}
                onChange={(e) => setRoleId(e.target.value)}
              >
                <option value="">{t('admin.userAccounts.form.defaultRole')}</option>
                {(rbac.data?.roles ?? []).map((r) => (
                  <option key={String(r.id)} value={String(r.id)}>{r.name}</option>
                ))}
              </select>
            </div>
          )}
          <div className="col-md-3">
            <OrgUnitSelect value={orgUnitId} onChange={setOrgUnitId} />
          </div>
          {canListRoles && (
            <div id="account-role-help" className="col-12 form-text">{t('admin.userAccounts.form.roleHelp')}</div>
          )}
          <div className="col-12">
            <CredentialChoice value={credential} onChange={setCredential} />
          </div>
          <div className="col-auto">
            <button type="submit" className="btn btn-primary" disabled={create.isPending}>
              {t('admin.userAccounts.form.createAccount')}
            </button>
          </div>
        </form>
      )}

      <div className="mb-3">
        <label className="form-label" htmlFor="account-search">{t('admin.userAccounts.search.label')}</label>
        <input
          id="account-search"
          className="form-control"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t('admin.userAccounts.search.placeholder')}
        />
      </div>

      <QueryState
        isLoading={accounts.isLoading}
        isError={accounts.isError}
        error={accounts.error}
        onRetry={accounts.refetch}
        isEmpty={(accounts.data?.length ?? 0) === 0}
        loadingMessage={t('admin.userAccounts.loading')}
        empty={<p className="text-muted">{t('admin.userAccounts.empty')}</p>}
      >
        <table className="table table-sm align-middle">
          <thead>
            <tr>
              <th>{t('admin.userAccounts.table.name')}</th>
              <th>{t('admin.userAccounts.table.email')}</th>
              <th>{t('admin.userAccounts.table.roles')}</th>
              <th>{t('admin.userAccounts.table.status')}</th>
              {(canManage || canManagePrivacy) && <th />}
            </tr>
          </thead>
          <tbody>
            {(accounts.data ?? []).map((a: UserAccount) => (
              <tr key={a.id}>
                <td>{[a.firstName, a.lastName].filter(Boolean).join(' ')}</td>
                <td>{a.email}</td>
                <td>{(a.roles ?? []).map((r) => r.name).join(', ') || t('common.emptyValue')}</td>
                <td>
                  <span className={`badge ${a.isActive ? 'bg-success' : 'bg-secondary'}`}>
                    {t(`admin.userAccounts.status.${a.erasedAt ? 'erased' : a.isActive ? 'active' : 'deactivated'}`)}
                  </span>
                </td>
                {(canManage || canManagePrivacy) && (
                  <td className="text-end">
                    {canManage && a.isActive && a.id !== user?.id && (
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-secondary me-2"
                        onClick={() =>
                          act(
                            sendLink.mutateAsync(a.id).then(({ data }) =>
                              setInvited({ email: a.email, invitationLink: data?.passwordLink })
                            )
                          )
                        }
                        disabled={sendLink.isPending}
                      >
                        {a.lastLogin === null ? t('invitation.send') : t('admin.userAccounts.passwordLink')}
                      </button>
                    )}
                    {canManage && !a.erasedAt && (a.isActive ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-danger"
                        onClick={() => setDeactivating(a)}
                        disabled={deactivate.isPending}
                      >
                        {t('admin.userAccounts.deactivate')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-secondary"
                        onClick={() => act(update.mutateAsync({ id: a.id, isActive: true }))}
                        disabled={update.isPending}
                      >
                        {t('admin.userAccounts.reactivate')}
                      </button>
                    ))}
                    {canManagePrivacy && !a.erasedAt && (
                      <>
                        <ExportCsvLink
                          path={`/users/${a.id}/export`}
                          label={t('admin.userAccounts.exportData')}
                          className="btn btn-sm btn-outline-secondary ms-2"
                        />
                        {a.id !== user?.id && (
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-danger ms-2"
                            onClick={() => setErasing(a)}
                          >
                            {t('admin.userAccounts.eraseData')}
                          </button>
                        )}
                      </>
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </QueryState>
    </div>
  );
};

export default UserAccounts;
