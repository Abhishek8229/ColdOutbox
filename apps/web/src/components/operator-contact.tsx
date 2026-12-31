/** How to reach the people who run this server (OPERATOR_CONTACT). */
import { useQuery } from '@tanstack/react-query';
import { getAuthConfig } from '../api.ts';

const EMAIL = /^[^\s@<>"?&]+@[^\s@<>"?&]+\.[A-Za-z]{2,}$/;

/** The published contact, or null when the operator set none or it has not loaded. */
export function useOperatorContact(): string | null {
  const config = useQuery({ queryKey: ['auth-config'], queryFn: getAuthConfig, staleTime: 60_000 });
  return config.data?.operatorContact ?? null;
}

/** A mail link when the contact is one email address; otherwise the text as the operator wrote it. */
export function OperatorContact({ contact }: { contact: string }) {
  return EMAIL.test(contact) ? <a href={`mailto:${contact}`}>{contact}</a> : <strong>{contact}</strong>;
}
