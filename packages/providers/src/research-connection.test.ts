import { createServer, request, type RequestOptions } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isPublicAddress, livePageReader, pinnedLookup } from './research.ts';

const server = createServer((req, res) => res.end(`ok ${req.headers.host ?? ''}`));
let port = 0;

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => {
  server.close();
});

/** A real Node request: the name does not exist, so only the pinned lookup can reach the loopback server. */
function get(autoSelectFamily: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    // autoSelectFamily is a socket option Node accepts on requests; the typings leave it out.
    const options: RequestOptions & { autoSelectFamily: boolean } = {
      host: 'research.invalid',
      port,
      path: '/',
      agent: false,
      autoSelectFamily,
      lookup: pinnedLookup({ address: '127.0.0.1', family: 4 }),
    };
    const req = request(options, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => {
        body += chunk.toString('utf8');
      });
      res.on('end', () => {
        resolve(body);
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('live company research connection', () => {
  it('reaches the pinned address whether Node asks for one address or a list', async () => {
    for (const autoSelectFamily of [true, false])
      await expect(get(autoSelectFamily)).resolves.toBe(`ok research.invalid:${String(port)}`);
  });

  it('times out a name lookup that never answers', async () => {
    const reader = livePageReader({ resolve: () => new Promise(() => undefined), timeoutMs: 50 });
    await expect(reader.read('https://slow.example.com/')).rejects.toMatchObject({ code: 'timeout' });
  });

  it('refuses IPv6 forms that reach internal or special addresses', () => {
    for (const address of [
      '::7f00:1',
      '::a9fe:a9fe',
      '::127.0.0.1',
      '::ffff:0:a9fe:a9fe',
      '::ffff:169.254.169.254',
      '3fff::1',
      '5f00::1',
      '64:ff9b::5db8:d70e',
      '2001:db8::1',
      '2002:7f00:1::',
      '4000::1',
    ])
      expect(isPublicAddress(address), address).toBe(false);
    for (const address of ['2606:2800:21f:cb07:6820:80da:af6b:8b2c', '2a00:1450:4001::64', '::ffff:93.184.215.14'])
      expect(isPublicAddress(address), address).toBe(true);
  });
});
