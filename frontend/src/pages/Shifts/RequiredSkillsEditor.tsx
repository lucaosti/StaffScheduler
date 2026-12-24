/**
 * The skills a shift or a shift template asks for: which ones, the level
 * everyone needs, and how many people must reach a higher one.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import type { NamedRequiredSkill } from '@staff-scheduler/shared';
import ErrorAlert from '../../components/ErrorAlert';
import { useSkillsQuery } from '../../hooks/useSkills';

interface Props {
  value: NamedRequiredSkill[];
  onChange: (skills: NamedRequiredSkill[]) => void;
}

const LEVELS = [1, 2, 3, 4, 5].map((level) => (
  <option key={level} value={level}>{level}</option>
));

const RequiredSkillsEditor: React.FC<Props> = ({ value, onChange }) => {
  const { t } = useTranslation();
  const catalogue = useSkillsQuery({ activeOnly: 'true' });
  const offered = (catalogue.data ?? []).filter((skill) => !value.some((s) => s.skillId === skill.id));

  const change = (skillId: number, fields: Partial<NamedRequiredSkill>) =>
    onChange(value.map((skill) => (skill.skillId === skillId ? { ...skill, ...fields } : skill)));

  const add = (skillId: number) => {
    const skill = offered.find((s) => s.id === skillId);
    if (skill) onChange([...value, { skillId, skillName: skill.name }]);
  };

  return (
    <fieldset>
      <legend className="fs-6">{t('shifts.skills.title')}</legend>
      {catalogue.isError && <ErrorAlert message={t('shifts.skills.loadFailed')} />}

      {value.map((skill) => {
        const id = `required-skill-${skill.skillId}`;
        return (
          <div key={skill.skillId} role="group" aria-label={skill.skillName} className="row g-2 align-items-end mb-2">
            <strong className="col-12 col-md-3">{skill.skillName}</strong>
            <div className="col">
              <label className="form-label" htmlFor={`${id}-everyone`}>{t('shifts.skills.everyone')}</label>
              <select
                id={`${id}-everyone`}
                className="form-select"
                value={skill.minProficiency ?? ''}
                onChange={(e) => change(skill.skillId, { minProficiency: Number(e.target.value) || null })}
              >
                <option value="">{t('shifts.skills.anyLevel')}</option>
                {LEVELS}
              </select>
            </div>
            <div className="col">
              <label className="form-label" htmlFor={`${id}-some`}>{t('shifts.skills.some')}</label>
              <select
                id={`${id}-some`}
                className="form-select"
                value={skill.minQualifiedLevel ?? ''}
                onChange={(e) =>
                  change(
                    skill.skillId,
                    e.target.value
                      ? { minQualifiedLevel: Number(e.target.value), minQualifiedStaff: skill.minQualifiedStaff ?? 1 }
                      : { minQualifiedLevel: null, minQualifiedStaff: null }
                  )
                }
              >
                <option value="">{t('shifts.skills.nobody')}</option>
                {LEVELS}
              </select>
            </div>
            {skill.minQualifiedLevel && (
              <div className="col">
                <label className="form-label" htmlFor={`${id}-count`}>{t('shifts.skills.howMany')}</label>
                <input
                  id={`${id}-count`}
                  type="number"
                  min={1}
                  max={100}
                  required
                  className="form-control"
                  value={skill.minQualifiedStaff ?? ''}
                  onChange={(e) => change(skill.skillId, { minQualifiedStaff: Number(e.target.value) || null })}
                />
              </div>
            )}
            <div className="col-auto">
              <button
                type="button"
                className="btn btn-outline-danger"
                aria-label={t('shifts.skills.remove', { skill: skill.skillName })}
                onClick={() => onChange(value.filter((s) => s.skillId !== skill.skillId))}
              >
                <i className="bi bi-x-lg" aria-hidden="true"></i>
              </button>
            </div>
          </div>
        );
      })}

      <select
        className="form-select"
        aria-label={t('shifts.skills.add')}
        value=""
        disabled={offered.length === 0}
        onChange={(e) => add(Number(e.target.value))}
      >
        <option value="">{t('shifts.skills.add')}</option>
        {offered.map((skill) => (
          <option key={skill.id} value={skill.id}>{skill.name}</option>
        ))}
      </select>
      <div className="form-text">{t('shifts.skills.help')}</div>
    </fieldset>
  );
};

export default RequiredSkillsEditor;
