/**
 * EmployeeSkillsModal — the skills a person holds, the level of each and the
 * days it is valid. Every change is saved as it is made; a shift that requires a
 * skill is staffed only with people who hold it on that day at the required level.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Employee, EmployeeSkill } from '../../types';
import QueryState from '../../components/QueryState';
import { useActionFeedback } from '../../hooks/useActionFeedback';
import { todayIso } from '../../utils/format';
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
  const [validFrom, setValidFrom] = useState('');
  const [validUntil, setValidUntil] = useState('');

  const employeeId = Number(employee.id);
  const held = useEmployeeSkillsQuery(employeeId);
  const catalogue = useSkillsQuery({ activeOnly: 'true' });
  const { save, remove } = useEmployeeSkillMutations(employeeId);

  const heldSkills = held.data ?? [];
  const offered = (catalogue.data ?? []).filter((skill) => !heldSkills.some((h) => h.id === skill.id));
  const isSaving = save.isPending || remove.isPending;

  const addSkill = async (e: React.FormEvent) => {
    e.preventDefault();
    const saved = await act(
      save.mutateAsync({
        skillId: Number(skillId),
        proficiencyLevel: level,
        validFrom: validFrom || null,
        validUntil: validUntil || null,
      })
    );
    if (!saved) return;
    setSkillId('');
    setValidFrom('');
    setValidUntil('');
  };

  /** The server replaces the whole record, so what does not change is sent along. */
  const change = ({ id, proficiencyLevel, validFrom, validUntil }: EmployeeSkill, changed: Partial<EmployeeSkill>) =>
    act(save.mutateAsync({ skillId: id, proficiencyLevel, validFrom, validUntil, ...changed }));

  /** Saved on leaving the field: while a date is typed, each keystroke can be a valid but wrong one. */
  const dateInput = (skill: EmployeeSkill, field: 'validFrom' | 'validUntil', label: string) => (
    <input
      type="date"
      className="form-control form-control-sm w-auto"
      aria-label={label}
      title={label}
      defaultValue={skill[field] ?? ''}
      disabled={isSaving || !canManage}
      onBlur={(e) => {
        const value = e.target.value || null;
        if (value !== skill[field]) void change(skill, { [field]: value });
      }}
    />
  );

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
      <div className="modal-dialog modal-lg">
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
                  <li key={skill.id} className="list-group-item d-flex flex-wrap align-items-center gap-2">
                    <span className="me-auto">
                      {skill.name}
                      {skill.validUntil !== null && skill.validUntil < todayIso() && (
                        <span className="badge bg-danger ms-2">{t('employees.skills.expired')}</span>
                      )}
                    </span>
                    <select
                      className="form-select form-select-sm w-auto"
                      aria-label={t('employees.skills.levelOf', { skill: skill.name })}
                      value={skill.proficiencyLevel}
                      disabled={isSaving || !canManage}
                      onChange={(e) => change(skill, { proficiencyLevel: Number(e.target.value) })}
                    >
                      {levelOptions}
                    </select>
                    {dateInput(skill, 'validFrom', t('employees.skills.validFromOf', { skill: skill.name }))}
                    {dateInput(skill, 'validUntil', t('employees.skills.validUntilOf', { skill: skill.name }))}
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
                  <label className="form-label" htmlFor="new-skill-from">{t('employees.skills.validFrom')}</label>
                  <input
                    id="new-skill-from"
                    type="date"
                    className="form-control"
                    value={validFrom}
                    onChange={(e) => setValidFrom(e.target.value)}
                  />
                </div>
                <div className="col-auto">
                  <label className="form-label" htmlFor="new-skill-until">{t('employees.skills.validUntil')}</label>
                  <input
                    id="new-skill-until"
                    type="date"
                    className="form-control"
                    value={validUntil}
                    onChange={(e) => setValidUntil(e.target.value)}
                  />
                </div>
                <div className="col-auto">
                  <button type="submit" className="btn btn-primary" disabled={isSaving}>
                    {t('admin.skills.form.addSkill')}
                  </button>
                </div>
              </form>
            )}
            <div className="form-text">{t('employees.skills.levelHelp')} {t('employees.skills.validityHelp')}</div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default EmployeeSkillsModal;
