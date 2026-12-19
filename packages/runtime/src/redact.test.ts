import { describe, expect, it } from 'vitest';
import { REDACTED, scrubSecrets } from './redact.ts';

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

  it('leaves ordinary text alone', () => {
    const text = 'worker heartbeat recorded for instance 42 at https://example.com/status';
    expect(scrubSecrets(text)).toBe(text);
  });
});
