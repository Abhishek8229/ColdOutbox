import { describe, expect, it } from 'vitest';
import { asksToStop } from './opt-out-body.ts';

const URLENCODED = 'application/x-www-form-urlencoded';
const part = (name: string, value: string, boundary = 'XyZ') =>
  `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
const form = (name: string, value: string, boundary = 'XyZ') => `${part(name, value, boundary)}--${boundary}--\r\n`;
const multipart = (body: string, boundary = 'boundary=XyZ') => asksToStop(`multipart/form-data; ${boundary}`, body);

describe('the opt-out request body', () => {
  it('accepts the URL-encoded one-click field and the confirmation page', () => {
    expect(asksToStop(URLENCODED, 'List-Unsubscribe=One-Click')).toBe(true);
    expect(asksToStop(`${URLENCODED}; charset=UTF-8`, 'List-Unsubscribe=One-Click\r\n')).toBe(true);
    expect(asksToStop(URLENCODED, 'confirm=1')).toBe(true);
  });

  it('accepts the multipart one-click field of RFC 8058', () => {
    expect(multipart(form('List-Unsubscribe', 'One-Click'))).toBe(true);
    expect(multipart(form('List-Unsubscribe', 'One-Click', 'a b:c'), 'charset=utf-8; boundary="a b:c"')).toBe(true);
    expect(multipart(`preamble\r\n${part('other', 'x')}${form('List-Unsubscribe', 'One-Click')}`)).toBe(true);
    expect(
      multipart(
        '--XyZ\r\ncontent-type: text/plain\r\ncontent-disposition: form-data; name=List-Unsubscribe\r\n\r\nOne-Click\r\n--XyZ--',
      ),
    ).toBe(true);
  });

  it.each([
    ['another field name', URLENCODED, 'xList-Unsubscribe=One-Click'],
    ['another value', URLENCODED, 'List-Unsubscribe=One-Clicks'],
    ['the pair inside a value', URLENCODED, 'note=List-Unsubscribe%3DOne-Click'],
    ['another content type', 'text/plain', 'List-Unsubscribe=One-Click'],
    ['no content type', undefined, 'List-Unsubscribe=One-Click'],
    ['an empty body', URLENCODED, ''],
  ])('refuses %s', (_case, type, body) => {
    expect(asksToStop(type, body)).toBe(false);
  });

  it.each([
    ['another field name', form('List-Unsubscribe-Post', 'One-Click')],
    ['another value', form('List-Unsubscribe', 'no')],
    ['a value with more lines', form('List-Unsubscribe', 'One-Click\r\nmore')],
    ['a URL-encoded string', 'List-Unsubscribe=One-Click'],
    ['no closing delimiter', part('List-Unsubscribe', 'One-Click')],
    ['bare line feeds', form('List-Unsubscribe', 'One-Click').replaceAll('\r\n', '\n')],
    ['another boundary', form('List-Unsubscribe', 'One-Click', 'other')],
    ['a longer boundary', form('List-Unsubscribe', 'One-Click', 'XyZ2')],
    [
      'the name in a file name',
      '--XyZ\r\nContent-Disposition: form-data; filename="a; name=List-Unsubscribe"\r\n\r\nOne-Click\r\n--XyZ--',
    ],
    [
      'a part without a blank line',
      '--XyZ\r\nContent-Disposition: form-data; name="List-Unsubscribe"\r\nOne-Click\r\n--XyZ--',
    ],
  ])('refuses a multipart body with %s', (_case, body) => {
    expect(multipart(body)).toBe(false);
  });

  it('refuses a multipart body without a usable boundary parameter', () => {
    expect(asksToStop('multipart/form-data', form('List-Unsubscribe', 'One-Click'))).toBe(false);
    expect(multipart(form('List-Unsubscribe', 'One-Click', ''), 'boundary=""')).toBe(false);
  });
});
