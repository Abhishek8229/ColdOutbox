import type { ReactNode } from 'react';
import { cleanLine } from '@coldoutbox/core';

/**
 * Required fields across the lead screens follow one pattern:
 * - the label ends with "(Required)";
 * - the submit button stays disabled until the value is filled in;
 * - an empty value (spaces and invisible characters count as empty, exactly as
 *   on the server) shows an error box under the field, linked to it with
 *   aria-describedby and marked with aria-invalid, which clears by itself as
 *   soon as the value is valid.
 * The server refuses the same empty values, so nothing depends on this check.
 */
export const isFilled = (value: string): boolean => cleanLine(value) !== '';

export function RequiredLabel({ htmlFor, children }: { htmlFor: string; children: ReactNode }) {
  return (
    <label htmlFor={htmlFor}>
      {children} <span className="field__required">(Required)</span>
    </label>
  );
}

/**
 * The error box under a field. Renders nothing when there is no message.
 * announce: read out by screen readers when it appears (after the person has been in the field);
 * otherwise it is shown and linked to the field, without interrupting on page load.
 */
export function FieldError({
  id,
  message,
  announce = true,
}: {
  id: string;
  message: string | null;
  announce?: boolean;
}) {
  if (!message) return null;
  return (
    <p id={id} className="field-error-box" role={announce ? 'alert' : undefined}>
      {message}
    </p>
  );
}

/** Props for the input of a required field: invalid state and the IDs it is described by. */
export function requiredInputProps(options: { invalid: boolean; errorId: string; hintId?: string }) {
  const describedBy = [options.hintId, options.invalid ? options.errorId : undefined].filter(Boolean).join(' ');
  return {
    required: true,
    'aria-required': true,
    'aria-invalid': options.invalid || undefined,
    'aria-describedby': describedBy || undefined,
  } as const;
}
