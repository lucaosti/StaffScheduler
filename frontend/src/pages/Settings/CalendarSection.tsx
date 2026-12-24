/**
 * CalendarSection — iCal feed management for the Settings page.
 *
 * SEVERAL NAMED TOKENS, each revocable on its own. There used to be one per
 * person, and "rotate" overwrote it: adding a second device silently broke the
 * first, which is the opposite of what a calendar subscription is for — set up
 * once, expected to keep working until deliberately stopped.
 *
 * WHY THE URL IS SHOWN ONLY FOR A TOKEN JUST CREATED. Only the digest is
 * stored, so the raw value exists exactly once, in the response that created
 * it. The page says so rather than offering a "show" button that could not
 * work: a caller able to redisplay it would mean the secret was kept, which is
 * the whole thing hashing avoids.
 *
 * WHY REVOKED TOKENS STAY IN THE LIST. A feed that vanished would be
 * indistinguishable from one that was never created — and "did I already revoke
 * the lost phone?" is the question this screen exists to answer.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import AggregateFeedBuilder from './AggregateFeedBuilder';
import QueryState from '../../components/QueryState';
import { useDepartmentsQuery } from '../../hooks/useDepartments';
import { useAuth } from '../../contexts/AuthContext';
import { can } from '../../utils/permissions';
import { useRolesAndPermissionsQuery } from '../../hooks/useRbac';
import { useCalendarTokensQuery, useCalendarTokenMutations } from '../../hooks/useCalendarTokens';
import { CalendarToken, buildFeedUrl } from '../../services/calendarService';
import { useSettingsSectionSave } from '../../hooks/useSettingsSectionSave';

const CLIENTS = [
  { id: 'google', name: 'Google Calendar', icon: 'bi-google', steps: ['step1', 'step2', 'step3'] },
  { id: 'apple', name: 'Apple Calendar (macOS / iOS)', icon: 'bi-apple', steps: ['step1', 'step2', 'step3'] },
  { id: 'outlook', name: 'Outlook (Microsoft 365)', icon: 'bi-microsoft', steps: ['step1', 'step2', 'step3'] },
  { id: 'thunderbird', name: 'Thunderbird', icon: 'bi-envelope', steps: ['step1', 'step2'] },
];

const CalendarSection: React.FC = () => {
  const { t } = useTranslation();
  const [label, setLabel] = useState('');
  /** The one token whose raw URL can be shown: the one just created. */
  const [freshUrl, setFreshUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // Which client's instructions are expanded. React state rather than
  // Bootstrap's `data-bs-toggle="collapse"`, whose JavaScript the app never
  // loads (see components/Dropdown.tsx for why it stays unloaded); one index
  // keeps the accordion's one-open-at-a-time behaviour.
  const [openClient, setOpenClient] = useState<number | null>(null);
  // No success banner here — the fresh-URL reveal and the list re-rendering
  // are the confirmation; `run`'s success path is unused, only its error
  // handling is.
  const { error, setError, run } = useSettingsSectionSave();

  // The filter options for the aggregate builder. Only a role manager may list
  // the roles. Both are ordinary cached queries; a failure leaves the selects empty rather than breaking the page,
  // which is the right degradation for something that only shapes a URL.
  const departmentsQuery = useDepartmentsQuery();
  const { user } = useAuth();
  const rolesQuery = useRolesAndPermissionsQuery(can(user, 'role.manage'));

  const tokensQuery = useCalendarTokensQuery();
  const tokens: CalendarToken[] = tokensQuery.data ?? [];
  const { create, revoke } = useCalendarTokenMutations();
  const busy = create.isPending || revoke.isPending;

  const handleCopy = async () => {
    if (!freshUrl) return;
    try {
      await navigator.clipboard.writeText(freshUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError(t('settings.calendar.copyFailed'));
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    let created: Awaited<ReturnType<typeof create.mutateAsync>> | undefined;
    const ok = await run(
      async () => { created = await create.mutateAsync(label); },
      '',
      t('settings.calendar.createFailed')
    );
    if (ok && created) {
      setFreshUrl(buildFeedUrl(created.token));
      setLabel('');
    }
  };

  const handleRevoke = async (token: CalendarToken) => {
    if (
      !window.confirm(
        t('settings.calendar.confirmRevoke', { name: token.label })
      )
    )
      return;
    await run(() => revoke.mutateAsync(token.id), '', t('settings.calendar.revokeFailed'));
  };

  return (
    <div className="row">
      <div className="col-lg-9">

        {/* Feed URL card */}
        <div className="card mb-4">
          <div className="card-header d-flex align-items-center gap-2">
            <i className="bi bi-calendar-event fs-5" aria-hidden="true"></i>
            <h5 className="mb-0">{t('settings.calendar.title')}</h5>
          </div>
          <div className="card-body">
            <p className="text-muted mb-3">
              {t('settings.calendar.intro')}
            </p>

            {error && (
              <div className="alert alert-danger" role="alert">
                <i className="bi bi-exclamation-triangle me-2" aria-hidden="true"></i>
                {error}
              </div>
            )}

            {freshUrl && (
              <div className="alert alert-success" role="status">
                <p className="mb-2">
                  <strong>{t('settings.calendar.copyNow')}</strong> {t('settings.calendar.copyNowHelp')}
                </p>
                <div className="input-group mb-2">
                  <input
                    id="feed-url"
                    type="text"
                    className="form-control font-monospace"
                    value={freshUrl}
                    readOnly
                    aria-label={t('settings.calendar.feedUrl')}
                  />
                  <button
                    className={`btn ${copied ? 'btn-success' : 'btn-outline-secondary'}`}
                    type="button"
                    onClick={handleCopy}
                    aria-label={t('settings.calendar.copyUrl')}
                  >
                    <i
                      className={`bi ${copied ? 'bi-check-lg' : 'bi-clipboard'} me-1`}
                      aria-hidden="true"
                    ></i>
                    {copied ? t('common.copied') : t('common.copy')}
                  </button>
                </div>
                <button
                  className="btn btn-sm btn-outline-secondary"
                  type="button"
                  onClick={() => setFreshUrl(null)}
                >
                  {t('settings.calendar.saved')}
                </button>
              </div>
            )}

            <div className="alert alert-info d-flex align-items-start gap-2 mb-3" role="note">
              <i className="bi bi-info-circle-fill flex-shrink-0 mt-1" aria-hidden="true"></i>
              <div>
                <strong>{t('settings.calendar.fastest')}</strong> {t('settings.calendar.fastestHelp')}
              </div>
            </div>

            <form className="row g-2 align-items-end mb-3" onSubmit={handleCreate}>
              <div className="col-md-5">
                <label className="form-label" htmlFor="token-label">
                  {t('settings.calendar.name')}
                </label>
                <input
                  id="token-label"
                  className="form-control"
                  placeholder={t('settings.calendar.nameExample')}
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  required
                />
              </div>
              <div className="col-auto">
                <button type="submit" className="btn btn-primary" disabled={busy}>
                  {t('settings.calendar.create')}
                </button>
              </div>
            </form>

            <QueryState
              isLoading={tokensQuery.isLoading}
              isError={tokensQuery.isError}
              error={tokensQuery.error}
              onRetry={() => tokensQuery.refetch()}
              isEmpty={tokens.length === 0}
              loadingMessage={t('common.loading')}
              empty={
                <p className="text-muted mb-0">
                  {t('settings.calendar.none')}
                </p>
              }
            >
              <table className="table table-sm align-middle mb-0">
                <thead>
                  <tr>
                    <th>{t('settings.calendar.columnName')}</th>
                    <th>{t('settings.calendar.columnCreated')}</th>
                    <th>{t('settings.calendar.columnStatus')}</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {tokens.map((token) => (
                    <tr key={token.id}>
                      <td>{token.label}</td>
                      <td className="text-muted">{String(token.createdAt).slice(0, 10)}</td>
                      <td>
                        {/* Revoked rows stay: "did I already revoke the lost
                            phone?" is the question this screen answers. */}
                        {token.revokedAt ? (
                          <span className="badge bg-secondary">
                            {t('settings.calendar.revokedOn', { date: String(token.revokedAt).slice(0, 10) })}
                          </span>
                        ) : (
                          <span className="badge bg-success">{t('settings.calendar.active')}</span>
                        )}
                      </td>
                      <td className="text-end">
                        {!token.revokedAt && (
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-danger"
                            onClick={() => handleRevoke(token)}
                            disabled={busy}
                          >
                            {t('settings.calendar.revoke')}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </QueryState>
          </div>
        </div>

        <div className="mb-4">
          {/* It asks for a first feed URL when there are none, so not before they are known. */}
          {tokensQuery.data && (
            <AggregateFeedBuilder
              tokens={tokens}
              departments={(departmentsQuery.data ?? []).map((d) => ({ id: Number(d.id), name: d.name }))}
              roles={(rolesQuery.data?.roles ?? []).map((r) => ({ id: Number(r.id), name: r.name }))}
            />
          )}
        </div>

        {/* Per-client instructions */}
        <div className="card">
          <div className="card-header">
            <h5 className="mb-0">{t('settings.calendar.howTo')}</h5>
          </div>
          <div className="card-body p-0">
            <div className="accordion accordion-flush" id="client-instructions">
              {CLIENTS.map((client, idx) => (
                <div className="accordion-item" key={client.name}>
                  <h2 className="accordion-header" id={`heading-${idx}`}>
                    <button
                      className={`accordion-button${openClient === idx ? '' : ' collapsed'}`}
                      type="button"
                      onClick={() => setOpenClient(openClient === idx ? null : idx)}
                      aria-expanded={openClient === idx}
                      aria-controls={`collapse-${idx}`}
                    >
                      <i className={`bi ${client.icon} me-2`} aria-hidden="true"></i>
                      {client.name}
                    </button>
                  </h2>
                  <div
                    id={`collapse-${idx}`}
                    className={`accordion-collapse collapse${openClient === idx ? ' show' : ''}`}
                    aria-labelledby={`heading-${idx}`}
                  >
                    <div className="accordion-body">
                      <ol className="mb-3">
                        {client.steps.map((step) => (
                          <li key={step} className="mb-1">{t(`settings.calendar.${client.id}.${step}`)}</li>
                        ))}
                      </ol>
                      <div className="alert alert-warning d-flex align-items-start gap-2 mb-0" role="note">
                        <i className="bi bi-clock-history flex-shrink-0 mt-1" aria-hidden="true"></i>
                        <span>{t(`settings.calendar.${client.id}.refresh`)}</span>
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

      </div>
    </div>
  );
};

export default CalendarSection;
