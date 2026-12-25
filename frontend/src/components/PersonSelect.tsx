/**
 * PersonSelect — a native select that picks a person.
 *
 * It reads one page of people, and offers a search on the server only when the
 * organization has more of them than the page holds.
 *
 * The person already set and the person picked stay offered whatever the search
 * finds, so neither a search nor an inactive account drops them from a form.
 *
 * @author Luca Ostinelli
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDebouncedValue } from '../hooks/useDebouncedValue';
import { useEmployeesPage } from '../hooks/useEmployees';
import ErrorAlert from './ErrorAlert';

/** The most the server puts on one page. */
const PEOPLE_LISTED = 200;

interface Person {
  id: number;
  name?: string | null;
}

interface Props extends Omit<React.ComponentPropsWithoutRef<'select'>, 'children'> {
  /** Text of the empty choice; without it a person is always chosen. */
  placeholder?: string;
  current?: Person;
  exclude?: Array<number | undefined>;
  includeInactive?: boolean;
}

const PersonSelect = React.forwardRef<HTMLSelectElement, Props>(
  ({ placeholder, current, exclude = [], includeInactive, onChange, className = 'form-select', ...select }, ref) => {
    const { t } = useTranslation();
    const [search, setSearch] = useState('');
    const [picked, setPicked] = useState<Person>();
    const query = useEmployeesPage({
      search: useDebouncedValue(search.trim()) || undefined,
      isActive: includeInactive ? undefined : 'true',
      page: 1,
      pageSize: PEOPLE_LISTED,
    });
    const { employees = [], total = 0 } = query.data ?? {};
    const listed: Person[] = employees.map((e) => ({
      id: Number(e.id),
      name: [e.firstName, e.lastName].filter(Boolean).join(' ') || e.email,
    }));
    const kept = [picked, current].filter(
      (person, i, all): person is Person =>
        person !== undefined &&
        all.findIndex((other) => other?.id === person.id) === i &&
        !listed.some(({ id }) => id === person.id)
    );

    return (
      <>
        {(total > PEOPLE_LISTED || search !== '') && (
          <input
            type="search"
            className="form-control form-control-sm mb-1"
            aria-label={t('personSelect.search')}
            placeholder={t('personSelect.search')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            // Enter would send the form this select is in.
            onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }}
          />
        )}
        <select
          {...select}
          ref={ref}
          className={className}
          onChange={(e) => {
            const { value, selectedOptions } = e.target;
            setPicked(value ? { id: Number(value), name: selectedOptions[0].text } : undefined);
            onChange?.(e);
          }}
        >
          {placeholder !== undefined && <option value="">{placeholder}</option>}
          {[...kept, ...listed].filter(({ id }) => !exclude.includes(id)).map(({ id, name }) => (
            <option key={id} value={id}>{name ?? `#${id}`}</option>
          ))}
        </select>
        {query.isError && <ErrorAlert error={query.error} onRetry={query.refetch} />}
      </>
    );
  }
);
PersonSelect.displayName = 'PersonSelect';

export default PersonSelect;
