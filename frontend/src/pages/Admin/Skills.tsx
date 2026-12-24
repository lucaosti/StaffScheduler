/**
 * Skills catalogue management.
 *
 * WHY THE USAGE COUNTS ARE IN THE TABLE AND NOT BEHIND A DETAIL VIEW. They are
 * what makes retiring a skill an informed decision — how many people hold it,
 * how many shifts require it — and a count someone has to click for is a count
 * they will decide without.
 *
 * WHY DELETE STAYS VISIBLE ON A SKILL IN USE. Hiding it would leave the reader
 * wondering where it went; the server refuses with the reason and the
 * alternative, and showing that answer teaches the rule once. Disabling the
 * button silently would teach nothing.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../contexts/AuthContext';
import { can } from '../../utils/permissions';
import QueryState from '../../components/QueryState';
import { useSkillsQuery, useSkillMutations } from '../../hooks/useSkills';
import type { Skill } from '../../services/skillService';

const Skills: React.FC = () => {
  const { t } = useTranslation();
  const { user } = useAuth();
  // The route is gated on `employee.read` so a picker can list the catalogue,
  // but editing it takes `employee.manage`. Without this, everyone saw Add,
  // Retire and Delete and every click came back 403 — controls that exist only
  // to fail teach the reader that the app is broken, not that they lack the
  // permission.
  const canManage = can(user, 'employee.manage');
  const skills = useSkillsQuery();
  const { create, update, remove } = useSkillMutations();

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [message, setMessage] = useState<string | null>(null);

  const failureOf = (error: unknown): string =>
    error instanceof Error ? error.message : t('admin.skills.requestFailed');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setMessage(null);
    try {
      await create.mutateAsync({ name, description: description || null });
      setName('');
      setDescription('');
    } catch (error) {
      setMessage(failureOf(error));
    }
  };

  const retire = async (skill: Skill) => {
    setMessage(null);
    try {
      await update.mutateAsync({ id: skill.id, isActive: !skill.isActive });
    } catch (error) {
      setMessage(failureOf(error));
    }
  };

  const destroy = async (skill: Skill) => {
    setMessage(null);
    try {
      await remove.mutateAsync(skill.id);
    } catch (error) {
      // The server's refusal names the counts and points at deactivation;
      // relaying it verbatim is more use than a generic failure.
      setMessage(failureOf(error));
    }
  };

  return (
    <div className="container-fluid py-3">
      <h1 className="h4 mb-3">{t('admin.skills.title')}</h1>

      {message && (
        <div className="alert alert-warning" role="alert">
          {message}
        </div>
      )}

      {canManage && (
      <form className="row g-2 align-items-end mb-4" onSubmit={submit}>
        <div className="col-md-3">
          <label className="form-label" htmlFor="skill-name">{t('admin.skills.form.name')}</label>
          <input
            id="skill-name"
            className="form-control"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
          />
        </div>
        <div className="col-md-5">
          <label className="form-label" htmlFor="skill-description">{t('admin.skills.form.description')}</label>
          <input
            id="skill-description"
            className="form-control"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>
        <div className="col-auto">
          <button type="submit" className="btn btn-primary" disabled={create.isPending}>
            {t('admin.skills.form.addSkill')}
          </button>
        </div>
      </form>
      )}

      <QueryState
        isLoading={skills.isLoading}
        isError={skills.isError}
        error={skills.error}
        onRetry={skills.refetch}
        isEmpty={(skills.data?.length ?? 0) === 0}
        loadingMessage={t('admin.skills.loading')}
        empty={<p className="text-muted">{t('admin.skills.empty')}</p>}
      >
        <table className="table table-sm align-middle">
          <thead>
            <tr>
              <th>{t('admin.skills.form.name')}</th>
              <th>{t('admin.skills.form.description')}</th>
              <th className="text-end">{t('admin.skills.table.employees')}</th>
              <th className="text-end">{t('admin.skills.table.shiftRequirements')}</th>
              <th>{t('admin.skills.table.status')}</th>
              {canManage && <th />}
            </tr>
          </thead>
          <tbody>
            {(skills.data ?? []).map((skill) => (
              <tr key={skill.id}>
                <td>{skill.name}</td>
                <td className="text-muted">{skill.description ?? t('common.emptyValue')}</td>
                <td className="text-end">{skill.employeeCount}</td>
                <td className="text-end">{skill.shiftRequirementCount}</td>
                <td>
                  <span className={`badge ${skill.isActive ? 'bg-success' : 'bg-secondary'}`}>
                    {skill.isActive ? t('admin.skills.status.active') : t('admin.skills.status.retired')}
                  </span>
                </td>
                <td className="text-end">
                  {canManage && (
                    <>
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-secondary me-2"
                        onClick={() => retire(skill)}
                        disabled={update.isPending}
                      >
                        {skill.isActive ? t('admin.skills.retire') : t('admin.skills.reactivate')}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-danger"
                        onClick={() => destroy(skill)}
                        disabled={remove.isPending}
                      >
                        {t('common.delete')}
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </QueryState>
    </div>
  );
};

export default Skills;
