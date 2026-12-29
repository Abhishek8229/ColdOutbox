import { describe, expect, it } from 'vitest';
import { REDACTED, scrubDeep, scrubSecrets } from './redact.ts';

describe('scrubSecrets', () => {
  it('removes passwords from connection strings', () => {
    const text = 'connect ECONNREFUSED postgres://coldoutbox_app:s3cr3t-Pa55@127.0.0.1:54329/coldoutbox';
    const scrubbed = scrubSecrets(text);
    expect(scrubbed).not.toContain('s3cr3t-Pa55');
    expect(scrubbed).toContain(`postgres://coldoutbox_app:${REDACTED}@127.0.0.1:54329/coldoutbox`);
  });

  it('removes bearer tokens and key=value secrets', () => {
    const scrubbed = scrubSecrets('Authorization: Bearer abc.def-ghi token=xyz123 api_key: "k-999" password=hunter2;');
    for (const secret of ['abc.def-ghi', 'xyz123', 'k-999', 'hunter2']) expect(scrubbed).not.toContain(secret);
  });

  it('removes secrets behind prefixed variable names', () => {
    const scrubbed = scrubSecrets('POSTGRES_ADMIN_PASSWORD=abc123 PGPASSWORD: def456 DB_TOKEN=ghi789');
    for (const secret of ['abc123', 'def456', 'ghi789']) expect(scrubbed).not.toContain(secret);
    expect(scrubbed).toContain('POSTGRES_ADMIN_PASSWORD=[REDACTED]');
  });

  it('scrubs strings nested in objects and arrays', () => {
    const value = scrubDeep({ detail: 'password=one', nested: { list: ['postgres://u:two@h/d', 3] }, n: 1 });
    expect(JSON.stringify(value)).not.toMatch(/one|two/);
    expect(value).toMatchObject({ n: 1, nested: { list: [expect.any(String), 3] } });
  });

  it('removes the values of a failed statement and email addresses', () => {
    const message =
      'Failed query: insert into "coldoutbox"."users" ("email", "display_name") values ($1, $2)\nparams: ada@example.com,Ada Lovelace';
    const scrubbed = scrubSecrets(message);
    expect(scrubbed).not.toContain('ada@example.com');
    expect(scrubbed).not.toContain('Ada Lovelace');
    expect(scrubbed).toContain('Failed query: insert into');
    expect(scrubbed).toContain('params: [REDACTED]');
    expect(scrubSecrets('Key (email)=(grace.hopper+jobs@example.org) already exists.')).toBe(
      'Key (email)=([REDACTED-EMAIL]) already exists.',
    );
    const error = scrubDeep({
      message: 'duplicate key',
      params: ['ada@example.com', 'Ada Lovelace'],
      cause: { detail: 'Key (display_name)=(Ada Lovelace) already exists.', code: '23505', constraint: 'x' },
    });
    expect(JSON.stringify(error)).not.toMatch(/Ada|ada@/);
    expect(error).toMatchObject({ cause: { code: '23505', constraint: 'x' } });
    // Package paths in stack traces are not addresses.
    expect(scrubSecrets('at file:///repo/node_modules/.pnpm/vitest@5.1.2_x/dist/index.js:12')).toContain(
      'vitest@5.1.2_x',
    );
  });

  it('leaves ordinary text alone', () => {
    const text = 'worker heartbeat recorded for instance 42 at https://example.com/status';
    expect(scrubSecrets(text)).toBe(text);
  });
});
