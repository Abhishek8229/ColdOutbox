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

  it('scrubs secrets from error messages and stacks', () => {
    const { lines, destination } = capture();
    const logger = createLogger({ service: 'test', level: 'info', version: 'x', destination });
    logger.error({ err: new Error('cannot reach postgres://app:VerySecret99@db:5432/app') }, 'failed');
    const text = JSON.stringify(lines[0]);
    expect(text).not.toContain('VerySecret99');
    expect(text).toContain('[REDACTED]');
  });

  it('respects the configured level', () => {
    const { lines, destination } = capture();
    const logger = createLogger({ service: 'test', level: 'warn', version: 'x', destination });
    logger.info('hidden');
    logger.warn('shown');
    expect(lines.map((l) => l.msg)).toEqual(['shown']);
  });
});
