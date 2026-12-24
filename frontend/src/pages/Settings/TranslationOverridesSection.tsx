/**
 * Renaming or correcting shipped translation strings without a code deploy.
 *
 * WHY A PLAIN LIST + FORM RATHER THAN A DEDICATED PAGE. One override row is a
 * locale and a key→value map — the same proportion
 * `CostPlansSection` already applies to a comparably small admin surface.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import QueryState from '../../components/QueryState';
import { SUPPORTED_LOCALES } from '../../i18n';
import {
  useTranslationOverridesQuery,
  useCreateTranslationOverride,
  useDeleteTranslationOverride,
  useUpdateTranslationOverride,
} from '../../hooks/useTranslationOverrides';
import type { TranslationOverride } from '../../services/translationOverrideService';
import { useSettingsSectionSave } from '../../hooks/useSettingsSectionSave';

interface Pair {
  key: string;
  value: string;
}

interface Draft {
  locale: string;
  pairs: Pair[];
}

const EMPTY_PAIR: Pair = { key: '', value: '' };

const toDraft = (locale: string, overrides?: Record<string, string>): Draft => ({
  locale,
  pairs: overrides && Object.keys(overrides).length > 0
    ? Object.entries(overrides).map(([key, value]) => ({ key, value }))
    : [{ ...EMPTY_PAIR }],
});

const pairsToOverrides = (pairs: Pair[]): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const { key, value } of pairs) {
    const trimmedKey = key.trim();
    if (trimmedKey === '') continue;
    result[trimmedKey] = value;
  }
  return result;
};

const TranslationOverridesSection: React.FC = () => {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editingId, setEditingId] = useState<number | null>(null);
  const { success: message, error, run, setSuccess: setMessage, setError } = useSettingsSectionSave();

  const overridesQuery = useTranslationOverridesQuery();
  const create = useCreateTranslationOverride();
  const update = useUpdateTranslationOverride();
  const remove = useDeleteTranslationOverride();

  const rows = overridesQuery.data ?? [];

  const startCreating = () => {
    setMessage(null);
    setError(null);
    setEditingId(null);
    setDraft(toDraft(SUPPORTED_LOCALES[0]));
  };

  const startEditing = (row: TranslationOverride) => {
    setMessage(null);
    setError(null);
    setEditingId(row.id);
    setDraft(toDraft(row.locale, row.overrides));
  };

  const resetForm = () => {
    setDraft(null);
    setEditingId(null);
  };

  const updatePair = (index: number, patch: Partial<Pair>) => {
    if (!draft) return;
    const pairs = draft.pairs.map((pair, i) => (i === index ? { ...pair, ...patch } : pair));
    setDraft({ ...draft, pairs });
  };

  const addPair = () => {
    if (!draft) return;
    setDraft({ ...draft, pairs: [...draft.pairs, { ...EMPTY_PAIR }] });
  };

  const removePair = (index: number) => {
    if (!draft) return;
    setDraft({ ...draft, pairs: draft.pairs.filter((_, i) => i !== index) });
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!draft) return;
    const overrides = pairsToOverrides(draft.pairs);
    const ok = await run(
      () =>
        editingId !== null
          ? update.mutateAsync({ id: editingId, overrides })
          : create.mutateAsync({ locale: draft.locale, overrides }),
      editingId !== null ? 'Translation override updated.' : 'Translation override saved.',
      'Failed to save the translation override'
    );
    if (ok) resetForm();
  };

  const handleDelete = async (row: TranslationOverride) => {
    if (!window.confirm(`Remove the ${row.locale} overrides?`)) return;
    await run(() => remove.mutateAsync(row.id), 'Translation override removed.', 'Failed to remove the translation override');
  };

  return (
    <div className="card">
      <div className="card-header d-flex justify-content-between align-items-center">
        <h5 className="mb-0">Translation overrides</h5>
        <button type="button" className="btn btn-sm btn-primary" onClick={startCreating}>
          Add override
        </button>
      </div>
      <div className="card-body">
        <p className="text-muted small">
          Renames or corrects shipped translation strings, layered over the base catalog at sign-in
          and whenever the locale changes — no code deploy needed.
        </p>

        {message && (
          <div className="alert alert-success py-2" role="status">
            {message}
          </div>
        )}
        {error && (
          <div className="alert alert-danger py-2" role="alert">
            {error}
          </div>
        )}

        <QueryState
          isLoading={overridesQuery.isLoading}
          isError={overridesQuery.isError}
          error={overridesQuery.error}
          onRetry={overridesQuery.refetch}
          loadingMessage="Loading translation overrides…"
        >
          <div className="table-responsive">
            <table className="table table-sm align-middle">
              <thead>
                <tr>
                  <th scope="col">Locale</th>
                  <th scope="col">Keys</th>
                  <th scope="col"></th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={3} className="text-muted text-center">
                      No translation overrides set yet.
                    </td>
                  </tr>
                )}
                {rows.map((row) => (
                  <tr key={row.id}>
                    <td className="text-uppercase small text-muted">{row.locale}</td>
                    <td>{Object.keys(row.overrides).length}</td>
                    <td className="text-end">
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-secondary me-2"
                        onClick={() => startEditing(row)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-danger"
                        onClick={() => handleDelete(row)}
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </QueryState>

        {draft && (
          <form className="border rounded p-3 mt-3" onSubmit={handleSubmit}>
            <h6 className="mb-3">{editingId !== null ? 'Edit override' : 'New override'}</h6>

            <div className="row g-3 mb-3">
              <div className="col-md-4">
                <label className="form-label" htmlFor="override-locale">
                  Locale
                </label>
                <select
                  id="override-locale"
                  className="form-select"
                  required
                  disabled={editingId !== null}
                  value={draft.locale}
                  onChange={(e) => setDraft({ ...draft, locale: e.target.value })}
                >
                  {SUPPORTED_LOCALES.map((locale) => (
                    <option key={locale} value={locale}>
                      {locale}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <label className="form-label">Overrides</label>
            {draft.pairs.map((pair, index) => (
              <div className="row g-2 mb-2" key={index}>
                <div className="col-5">
                  <input
                    className="form-control font-monospace"
                    placeholder="auth.signIn"
                    aria-label="Translation key"
                    value={pair.key}
                    onChange={(e) => updatePair(index, { key: e.target.value })}
                  />
                </div>
                <div className="col-6">
                  <input
                    className="form-control"
                    placeholder="Enter"
                    aria-label="Translation value"
                    value={pair.value}
                    onChange={(e) => updatePair(index, { value: e.target.value })}
                  />
                </div>
                <div className="col-1">
                  <button
                    type="button"
                    className="btn btn-outline-danger w-100"
                    aria-label="Remove key"
                    onClick={() => removePair(index)}
                  >
                    ×
                  </button>
                </div>
              </div>
            ))}
            <button type="button" className="btn btn-sm btn-outline-secondary mb-3" onClick={addPair}>
              Add key
            </button>

            <div className="d-flex gap-2">
              <button type="submit" className="btn btn-primary" disabled={create.isPending || update.isPending}>
                {create.isPending || update.isPending ? 'Saving…' : editingId !== null ? 'Save' : 'Create'}
              </button>
              <button type="button" className="btn btn-link" onClick={resetForm}>
                Cancel
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
};

export default TranslationOverridesSection;
