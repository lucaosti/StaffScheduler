/**
 * A password input of a React Hook Form form, with its help or its error.
 *
 * @author Luca Ostinelli
 */

import React, { useId } from 'react';
import type { UseFormRegisterReturn } from 'react-hook-form';

interface Props {
  label: string;
  field: UseFormRegisterReturn;
  autoComplete: 'current-password' | 'new-password';
  /** Set when the value is refused. */
  error?: string;
  help?: string;
  autoFocus?: boolean;
}

const PasswordField: React.FC<Props> = ({ label, field, autoComplete, error, help, autoFocus }) => {
  const id = useId();
  return (
    <div className="mb-3">
      <label htmlFor={id} className="form-label">{label}</label>
      <input
        id={id}
        type="password"
        className={`form-control${error ? ' is-invalid' : ''}`}
        autoComplete={autoComplete}
        autoFocus={autoFocus}
        aria-invalid={Boolean(error)}
        aria-describedby={`${id}-help`}
        {...field}
      />
      <div id={`${id}-help`} className={error ? 'invalid-feedback' : 'form-text'}>{error || help}</div>
    </div>
  );
};

export default PasswordField;
