/**
 * Deciding what an employee record must contain.
 *
 * WHY THE FIELD LIST COMES FROM THE SERVER. `governableCoreFields` arrives with
 * the policies and is what this offers. Keeping a copy here would drift from the
 * list that actually enforces — and that list is a security boundary: it is what
 * stops a policy naming `password_hash`. A stale copy would either show a field
 * the server refuses, or hide one it accepts, and neither failure announces
 * itself.
 *
 * WHY THE ALWAYS-REQUIRED FIELDS SHOW A DISABLED SWITCH RATHER THAN NO SWITCH.
 * The server forces `email`, `firstName` and `lastName` required whatever a
 * policy says. Offering a working-looking toggle that is silently ignored is the
 * failure to avoid; hiding it entirely would leave someone wondering why the
 * field behaves differently. It is shown, on, disabled, and explained.
 *
 * WHY THE HELP TEXT IS PROMINENT. It is what the employee reads when the rule
 * refuses their value. Left empty they get the generated wording — "does not
 * match the required format" — which tells them nothing they can act on.
 *
 * The table and the per-field editor live in FieldPolicyTable and
 * FieldPolicyForm; the draft shape and its conversions to/from the wire
 * `FieldPolicy` live in fieldPolicyDraft.
 *
 * @author Luca Ostinelli
 */

import React, { useMemo, useState } from 'react';
import QueryState from '../../components/QueryState';
import {
  useDeleteFieldPolicy,
  useFieldPoliciesQuery,
  useSaveFieldPolicy,
} from '../../hooks/useFieldPolicies';
import FieldPolicyTable from './FieldPolicyTable';
import FieldPolicyForm from './FieldPolicyForm';
import { type Draft, toDraft, fromDraft } from './fieldPolicyDraft';

const FieldPolicySection: React.FC = () => {
  const [editing, setEditing] = useState<Draft | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const query = useFieldPoliciesQuery();
  const save = useSaveFieldPolicy();
  const remove = useDeleteFieldPolicy();

  const policies = useMemo(() => query.data?.policies ?? [], [query.data]);
  const fields = query.data?.governableCoreFields ?? [];

  const byKey = useMemo(
    () => new Map(policies.map((policy) => [policy.fieldKey, policy])),
    [policies]
  );

  const startEditing = (fieldKey: string) => {
    setMessage(null);
    setError(null);
    setEditing(toDraft(fieldKey, byKey.get(fieldKey)));
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!editing) return;
    setError(null);
    try {
      await save.mutateAsync(fromDraft(editing));
      setMessage(`Saved the rule for ${editing.fieldKey}.`);
      setEditing(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Failed to save the policy');
    }
  };

  const handleDelete = async (fieldKey: string) => {
    if (!window.confirm(`Remove the rule for ${fieldKey}?`)) return;
    setError(null);
    try {
      await remove.mutateAsync(fieldKey);
      setMessage(`Removed the rule for ${fieldKey}.`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Failed to remove the policy');
    }
  };

  return (
    <div className="card">
      <div className="card-header">
        <h5 className="mb-0">Employee field rules</h5>
      </div>

      <div className="card-body">
        <p className="text-muted small">
          What an employee record must contain here. Checked when a record is <strong>saved</strong>,
          never when one is read — turning a field on does not break the records that predate it.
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
          isLoading={query.isLoading}
          isError={query.isError}
          error={query.error}
          onRetry={query.refetch}
          loadingMessage="Loading the field rules…"
        >
          <FieldPolicyTable fields={fields} byKey={byKey} onEdit={startEditing} onDelete={handleDelete} />
        </QueryState>

        {editing && (
          <FieldPolicyForm
            editing={editing}
            permissionCodes={query.data?.permissionCodes ?? []}
            saving={save.isPending}
            onChange={setEditing}
            onSubmit={handleSave}
            onCancel={() => setEditing(null)}
          />
        )}
      </div>
    </div>
  );
};

export default FieldPolicySection;
