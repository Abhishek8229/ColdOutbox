import { describe, expect, it } from 'vitest';
import { capabilityFindings } from './doctor.ts';

const messages = (env: Record<string, string>) =>
  capabilityFindings(env)
    .map((f) => `${f.level} ${f.area} ${f.message}`)
    .join('\n');

describe('ops doctor capability report', () => {
  it('says how to turn on sending, research and Postmaster Tools when they are off', () => {
    const text = messages({});
    expect(text).toMatch(/info sending Sending: off\. .*OUTBOUND_SENDING=live/);
    expect(text).toMatch(/info research Company research: off\. .*COMPANY_RESEARCH=live/);
    expect(text).toMatch(/info postmaster Postmaster Tools: off\. .*POSTMASTER_TOOLS=live/);
  });

  it('reports the production settings as on, and names what Postmaster Tools still needs', () => {
    const text = messages({
      OUTBOUND_SENDING: 'live',
      COMPANY_RESEARCH: 'live',
      POSTMASTER_TOOLS: 'live',
      PUBLIC_ORIGIN: 'https://coldoutbox.example.com',
    });
    expect(text).toMatch(/pass sending Sending: live/);
    expect(text).toMatch(/pass research Company research: live/);
    expect(text).toMatch(/warn postmaster Postmaster Tools is live but idle: POSTMASTER_GOOGLE_CLIENT_ID/);
    expect(text).not.toMatch(/pass postmaster/);
  });
});
