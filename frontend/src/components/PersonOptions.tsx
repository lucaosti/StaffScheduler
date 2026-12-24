/**
 * PersonOptions — the `<option>`s of a select that picks a person.
 *
 * The person already set is offered even when inactive or outside what the
 * caller can list, so opening and saving a form never drops them.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import type { Employee } from '../types';
import { personName } from '../utils/personName';

interface Props {
  people: Employee[];
  current?: number | null;
}

const PersonOptions: React.FC<Props> = ({ people, current }) => {
  const active = people.filter((p) => p.isActive);
  return (
    <>
      {current != null && !active.some((p) => Number(p.id) === current) && (
        <option value={current}>{personName(people, current)}</option>
      )}
      {active.map((p) => (
        <option key={p.id} value={p.id}>
          {p.firstName} {p.lastName}
        </option>
      ))}
    </>
  );
};

export default PersonOptions;
