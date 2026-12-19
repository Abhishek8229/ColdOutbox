import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import {
  LEAD_TEXT_FIELDS,
  PRIOR_STATES as CORE_PRIOR_STATES,
  SUPPLIER_CLASSES as CORE_SUPPLIER_CLASSES,
} from '@coldoutbox/core';
import { ATTENTION_FILTERS, leadOrder, leadWhere, LEAD_SORTS } from './lead-queries.ts';
import { COLUMN, emailHash } from './leads.ts';
import { PRIOR_STATES, SUPPLIER_CLASSES, leads } from './schema.ts';

const dialect = new PgDialect();
const WS = '00000000-0000-4000-8000-000000000001';

describe('lead storage rules', () => {
  it('keeps the schema’s allowed values in step with the business rules', () => {
    expect([...PRIOR_STATES]).toEqual([...CORE_PRIOR_STATES]);
    expect([...SUPPLIER_CLASSES]).toEqual([...CORE_SUPPLIER_CLASSES]);
  });

  it('stores every lead field in a column', () => {
    const columns = new Set(
      Object.values(leads).flatMap((c: unknown) =>
        c && typeof c === 'object' && 'name' in c && typeof c.name === 'string' ? [c.name] : [],
      ),
    );
    for (const field of LEAD_TEXT_FIELDS) expect(columns.has(COLUMN[field])).toBe(true);
  });

  it('hashes addresses per workspace, so the same address hashes differently elsewhere', () => {
    const a = emailHash(WS, 'ada@acme.example');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(emailHash(WS, 'ada@acme.example')).toBe(a);
    expect(emailHash('00000000-0000-4000-8000-000000000002', 'ada@acme.example')).not.toBe(a);
  });

  it('always limits a filter to one workspace and passes values as parameters', () => {
    const query = dialect.sqlToQuery(
      leadWhere(WS, { search: "o'brien %_", title: 'x', attention: [...ATTENTION_FILTERS], countries: ['India'] }),
    );
    expect(query.sql.startsWith('l.workspace_id = $1')).toBe(true);
    expect(query.params[0]).toBe(WS);
    expect(query.sql).not.toContain("o'brien");
    expect(query.params).toContain("%o'brien%");
    expect(query.params).toContain('%\\%\\_%');
  });

  it('sorts by every documented key with a stable tie-break', () => {
    for (const sort of LEAD_SORTS) {
      const sql = dialect.sqlToQuery(leadOrder(sort, 'asc')).sql;
      expect(sql.endsWith('l.id asc')).toBe(true);
    }
  });
});
