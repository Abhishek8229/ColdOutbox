import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** Database logs must never carry lead values: no bound parameters and no error detail (which quotes rows). */
describe('database logging in the Compose files', () => {
  it.each(['ops/selfhost/compose.yaml', 'ops/local/compose.yaml'])('keeps values out of logs in %s', (file) => {
    const settings = [...readFileSync(file, 'utf8').matchAll(/^\s*- (log_[a-z_]+)=(\S+)\s*$/gm)].map(
      (m) => `${m[1] ?? ''}=${m[2] ?? ''}`,
    );
    expect(settings).toContain('log_parameter_max_length=0');
    expect(settings).toContain('log_parameter_max_length_on_error=0');
    expect(settings).toContain('log_error_verbosity=terse');
    expect(settings.filter((s) => s.startsWith('log_statement='))).toEqual([]);
  });
});
