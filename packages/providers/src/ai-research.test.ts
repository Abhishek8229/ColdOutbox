import { describe, expect, it } from 'vitest';
import {
  ResearchFetchError,
  isPublicAddress,
  parseWiroCredential,
  simulatedPageReader,
  vettedAddress,
  wiroAi,
} from './index.ts';

describe('company research address checks (SSRF)', () => {
  it('accepts public unicast addresses only', () => {
    for (const a of ['93.184.215.14', '2606:2800:21f:cb07:6820:80da:af6b:8b2c']) expect(isPublicAddress(a)).toBe(true);
    for (const a of [
      '127.0.0.1',
      '10.1.2.3',
      '172.20.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '::ffff:7f00:1',
      'fd00::1',
      'fe80::1',
      '64:ff9b::a00:1',
      'not-an-ip',
    ])
      expect(isPublicAddress(a), a).toBe(false);
  });

  it('refuses a host when any answer is private, and internal names without asking DNS', async () => {
    const resolve = (answers: string[]) => () => Promise.resolve(answers.map((address) => ({ address, family: 4 })));
    await expect(vettedAddress('ok.test', resolve(['93.184.215.14']))).resolves.toEqual({
      address: '93.184.215.14',
      family: 4,
    });
    await expect(vettedAddress('mixed.test', resolve(['93.184.215.14', '10.0.0.5']))).rejects.toMatchObject({
      code: 'blocked_address',
    });
    await expect(vettedAddress('printer.local', resolve(['93.184.215.14']))).rejects.toBeInstanceOf(ResearchFetchError);
    await expect(vettedAddress('127.0.0.1', resolve([]))).rejects.toMatchObject({ code: 'blocked_address' });
  });

  it('reads only reserved example domains in simulated mode', async () => {
    const reader = simulatedPageReader();
    await expect(reader.read('https://alpha.example/about')).resolves.toMatchObject({ contentType: 'text/html' });
    await expect(reader.read('https://www.real-company.com')).rejects.toMatchObject({ code: 'not_simulated' });
    await expect(reader.read('http://alpha.example')).rejects.toMatchObject({ code: 'not_https' });
  });
});

describe('Wiro adapter with a fake endpoint', () => {
  const credential = { apiKey: 'key_12345678', apiSecret: 'secret_12345678' };
  const answer = (status: number, body: unknown) => () =>
    Promise.resolve(new Response(JSON.stringify(body), { status }));

  it('never treats a lost or server-side failure as safe to resend', async () => {
    const lost = wiroAi({ credential, model: 'owner/model', fetch: () => Promise.reject(new Error('socket hang up')) });
    await expect(lost.submit({ prompt: 'p' })).resolves.toEqual({ kind: 'unknown' });
    const server = wiroAi({ credential, model: 'owner/model', fetch: answer(502, {}) });
    await expect(server.submit({ prompt: 'p' })).resolves.toEqual({ kind: 'unknown' });
    const refused = wiroAi({ credential, model: 'owner/model', fetch: answer(401, { result: false }) });
    await expect(refused.submit({ prompt: 'p' })).resolves.toEqual({ kind: 'refused', code: 'auth_failed' });
  });

  it('signs the request, returns the task ID and reads the final answer only', async () => {
    const seen: Request[] = [];
    const fake = (input: string | URL | Request, init?: RequestInit) => {
      seen.push(new Request(input, init));
      const path = input instanceof Request ? input.url : input.toString();
      if (path.endsWith('/v1/Run/owner/model')) return answer(200, { result: true, taskid: '2221' })();
      return answer(200, {
        tasklist: [
          {
            status: 'task_postprocess_end',
            pexit: '0',
            totalcost: '0.0035',
            outputs: [{ content: { segments: [{ type: 'answer', text: '{"subject":"S","body":"B"}' }] } }],
          },
        ],
      })();
    };
    const wiro = wiroAi({
      credential,
      model: 'owner/model',
      baseUrl: 'https://wiro.invalid',
      fetch: fake,
    });
    await expect(wiro.submit({ prompt: 'p' })).resolves.toEqual({ kind: 'submitted', providerTaskId: '2221' });
    await expect(wiro.poll('2221')).resolves.toEqual({
      kind: 'completed',
      text: '{"subject":"S","body":"B"}',
      costUsd: '0.0035',
    });
    expect(seen[0]?.headers.get('x-api-key')).toBe('key_12345678');
    expect(seen[0]?.headers.get('x-signature')).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify([...(seen[0]?.headers.entries() ?? [])])).not.toContain('secret_12345678');
  });

  it('parses saved keys strictly', () => {
    expect(parseWiroCredential('key_12345678')).toEqual({ apiKey: 'key_12345678', apiSecret: null });
    expect(parseWiroCredential('key_12345678:secret_12345678')).toEqual(credential);
    expect(parseWiroCredential('short')).toBeNull();
  });
});
