import { sql, type SQL } from 'drizzle-orm';

/**
 * The company group key of a lead row aliased `l`, the same as core's
 * companyGroupKey(): the registrable company domain when known, else the
 * address domain of a work address, else the company name. A public mail
 * service never groups strangers together.
 */
export const COMPANY_GROUP: SQL = sql`(case
  when l.company_key is not null then l.company_key
  when l.company_match <> 'personal' and not l.is_disposable then l.email_domain
  when nullif(trim(l.company), '') is not null
    then 'name:' || left(lower(regexp_replace(trim(l.company), '\\s+', ' ', 'g')), 120)
  else null end)`;
