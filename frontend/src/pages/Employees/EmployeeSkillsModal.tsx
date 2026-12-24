/**
 * EmployeeSkillsModal — the skills a person holds and the level of each. Every
 * change is saved as it is made; the scheduler staffs a shift that requires a
 * skill only with people who hold it at the required level.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Employee } from '../../types';
import QueryState from '../../components/QueryState';
import { useActionFeedback } from '../../hooks/useActionFeedback';
import { useEmployeeSkillMutations, useEmployeeSkillsQuery, useSkillsQuery } from '../../hooks/useSkills';

interface Props {
  employee: Employee;
  /** Without it the dialog only shows the skills. */
  canManage: boolean;
  onClose: () => void;
}

const LEVELS = [1, 2, 3, 4, 5];

const EmployeeSkillsModal: React.FC<Props> = ({ employee, canManage, onClose }) => {
  const { t } = useTranslation();
  const { message, run: act } = useActionFeedback();
  const [skillId, setSkillId] = useState('');
  const [level, setLevel] = useState(1);

  const employeeId = Number(employee.id);
  const held = useEmployeeSkillsQuery(employeeId);
  const catalogue = useSkillsQuery({ activeOnly: 'true' });
  const { save, remove } = useEmployeeSkillMutations(employeeId);

  const heldSkills = held.data ?? [];
  const offered = (catalogue.data ?? []).filter((skill) => !heldSkills.some((h) => h.id === skill.id));
  const isSaving = save.isPending || remove.isPending;

  const addSkill = async (e: React.FormEvent) => {
    e.preventDefault();
    if (await act(save.mutateAsync({ skillId: Number(skillId), level }))) setSkillId('');
  };

  const levelOptions = LEVELS.map((value) => (
    <option key={value} value={value}>{value}</option>
  ));

  return (
    <div
      className="modal d-block"
      role="dialog"
      aria-modal="true"
      aria-labelledby="employee-skills-title"
      tabIndex={-1}
      style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}
    >
      <div className="modal-dialog">
        <div className="modal-content">
          <div className="modal-header">
            <h2 className="modal-title h5" id="employee-skills-title">
              {t('employees.skills.title', { name: `${employee.firstName} ${employee.lastName}` })}
            </h2>
            <button type="button" className="btn-close" aria-label={t('common.close')} onClick={onClose}></button>
          </div>
          <div className="modal-body">
            {message && (
              <div className="alert alert-warning" role="alert">
                {message}
              </div>
            )}

            <QueryState
              isLoading={held.isLoading}
              isError={held.isError}
              error={held.error}
              onRetry={held.refetch}
              isEmpty={heldSkills.length === 0}
              loadingMessage={t('admin.skills.loading')}
              empty={<p className="text-muted">{t('employees.skills.empty')}</p>}
            >
              <ul className="list-group mb-3">
                {heldSkills.map((skill) => (
                  <li key={skill.id} className="list-group-item d-flex align-items-center gap-2">
                    <span className="me-auto">{skill.name}</span>
                    <select
                      className="form-select form-select-sm w-auto"
                      aria-label={t('employees.skills.levelOf', { skill: skill.name })}
                      value={skill.proficiencyLevel}
                      disabled={isSaving || !canManage}
                      onChange={(e) => act(save.mutateAsync({ skillId: skill.id, level: Number(e.target.value) }))}
                    >
                      {levelOptions}
                    </select>
                    {canManage && (
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-danger"
                        aria-label={t('employees.skills.remove', { skill: skill.name })}
                        disabled={isSaving}
                        onClick={() => act(remove.mutateAsync(skill.id))}
                      >
                        <i className="bi bi-trash" aria-hidden="true"></i>
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </QueryState>

            {canManage && (
              <form className="row g-2 align-items-end" onSubmit={addSkill}>
                <div className="col">
                  <label className="form-label" htmlFor="new-skill">{t('employees.skills.skill')}</label>
                  <select
                    id="new-skill"
                    className="form-select"
                    value={skillId}
                    onChange={(e) => setSkillId(e.target.value)}
                    disabled={!held.isSuccess}
                    required
                  >
                    <option value="">{t('employees.skills.choose')}</option>
                    {offered.map((skill) => (
                      <option key={skill.id} value={skill.id}>{skill.name}</option>
                    ))}
                  </select>
                </div>
                <div className="col-auto">
                  <label className="form-label" htmlFor="new-skill-level">{t('employees.skills.level')}</label>
                  <select
                    id="new-skill-level"
                    className="form-select"
                    value={level}
                    onChange={(e) => setLevel(Number(e.target.value))}
                  >
                    {levelOptions}
                  </select>
                </div>
                <div className="col-auto">
                  <button type="submit" className="btn btn-primary" disabled={isSaving}>
                    {t('admin.skills.form.addSkill')}
                  </button>
                </div>
              </form>
            )}
            <div className="form-text">{t('employees.skills.levelHelp')}</div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default EmployeeSkillsModal;
