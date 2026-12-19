import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from './logger.ts';

function capture() {
  const lines: Record<string, unknown>[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, done) {
      for (const line of chunk.toString('utf8').split('\n').filter(Boolean))
        lines.push(JSON.parse(line) as Record<string, unknown>);
      done();
    },
  });
  return { lines, destination };
}

describe('createLogger', () => {
  it('writes structured JSON with service, version, level and ISO time', () => {
    const { lines, destination } = capture();
    const logger = createLogger({ service: 'test', level: 'info', version: '1.2.3', destination });
    logger.info({ jobId: 'job-1' }, 'hello');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ service: 'test', version: '1.2.3', level: 'info', msg: 'hello', jobId: 'job-1' });
    expect(String(lines[0]?.time)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('redacts secret fields at the top level and one level deep', () => {
    const { lines, destination } = capture();
    const logger = createLogger({ service: 'test', level: 'info', version: 'x', destination });
    logger.info(
      {
        password: 'p1',
        token: 't1',
        config: { connectionString: 'postgres://u:p2@h/d', apiKey: 'k1' },
        req: { headers: { authorization: 'Bearer abc', cookie: 'sid=1', accept: 'text/html' } },
      },
      'sensitive',
    );
    const text = JSON.stringify(lines[0]);
    for (const secret of ['p1', 't1', 'p2', 'k1', 'Bearer abc', 'sid=1']) expect(text).not.toContain(secret);
    expect(text).toContain('text/html');
  });

  it('scrubs secrets from error messages, stacks and extra error fields', () => {
    const { lines, destination } = capture();
    const logger = createLogger({ service: 'test', level: 'info', version: 'x', destination });
    const err = Object.assign(new Error('cannot reach postgres://app:VerySecret99@db:5432/app'), {
      detail: 'Key (token)=(ExtraSecret42) already exists',
      hint: 'password=HintSecret7',
    });
    logger.error({ err }, 'failed');
    const text = JSON.stringify(lines[0]);
    for (const secret of ['VerySecret99', 'HintSecret7']) expect(text).not.toContain(secret);
    expect(text).toContain('[REDACTED]');
  });

  it('redacts nested credential fields', () => {
    const { lines, destination } = capture();
    const logger = createLogger({ service: 'test', level: 'info', version: 'x', destination });
    logger.info({ cluster: { owner: { password: 'NestedPw1' }, adminUrl: 'postgres://a:AdminPw2@h/d' } }, 'nested');
    const text = JSON.stringify(lines[0]);
    for (const secret of ['NestedPw1', 'AdminPw2']) expect(text).not.toContain(secret);
  });

  it('respects the configured level', () => {
    const { lines, destination } = capture();
    const logger = createLogger({ service: 'test', level: 'warn', version: 'x', destination });
    logger.info('hidden');
    logger.warn('shown');
    expect(lines.map((l) => l.msg)).toEqual(['shown']);
  });
});
