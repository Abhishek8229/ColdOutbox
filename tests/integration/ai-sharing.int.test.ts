/**
 * What leaves for an AI writer: only the selected details of each person, including when an earlier email is
 * quoted for a follow-up. Synthetic .test addresses only; no model is called.
 */
// Response bodies are untyped JSON here; each test asserts the values it reads.
/* eslint-disable @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { OutreachWorld } from '../support/outreach-world.ts';

const world = new OutreachWorld(inject('testCluster'), ['one@alpha.test']);
const secret = {
  phone: '+91 90000 17777',
  city: 'Zzqcity',
  company: 'Zzqcorp Holdings',
  address: '77 Zzqstreet Lane',
  email: 'privacy.person@zzqmail.test',
};
let lead = '';

beforeAll(async () => {
  await world.start('sharing');
  lead = await world.addLead(secret.email, {
    firstName: 'Jordan',
    company: secret.company,
    city: secret.city,
    phone: secret.phone,
  });
  await world.arrange(
    `update coldoutbox.leads set custom_fields = '{"Street Address": "${secret.address}"}' where id = '${lead}'`,
  );
}, 180_000);

afterAll(async () => {
  await world.stop();
});

const exposed = (text: string) => Object.values(secret).filter((v) => text.includes(v));

async function writingCampaign(name: string) {
  const created = await world.ok('POST', '/campaigns', {
    name,
    approvalMode: 'individual',
    writingMethod: 'external_ai',
  });
  const base = `/campaigns/${String(created.id)}`;
  let d = await world.ok('GET', base);
  await world.ok('POST', `${base}/audience`, { expectedRevision: d.revision, addLeadIds: [lead] });
  d = await world.ok('GET', base);
  await world.ok('PUT', base, {
    expectedRevision: d.revision,
    name: d.name,
    settings: {
      ...d.settings,
      sequence: { ...d.settings.sequence, followUps: 1 },
      writing: { ...d.settings.writing, background: 'I am a new graduate.', fields: ['first_name'], extraFields: [] },
    },
  });
  const initial = (await world.ok('GET', `${base}/drafts/${lead}`)).steps[0];
  await world.ok('POST', `${base}/drafts/${lead}/initial/edit`, {
    fingerprint: initial.fingerprint,
    subject: `Hello from ${secret.city}`,
    body: `Hi Jordan,\n\nCan I call you on ${secret.phone}? I saw ${secret.company} in ${secret.city}, at ${secret.address}. I will also write to ${secret.email}.`,
  });
  return base;
}

async function followUpBatch(base: string, includeEarlierEmail?: boolean) {
  const d = await world.ok('GET', base);
  return world.ok('POST', `${base}/external/batches`, {
    batchSize: 1,
    include: 'follow_ups',
    expectedRevision: d.revision,
    ...(includeEarlierEmail === undefined ? {} : { includeEarlierEmail }),
  });
}

describe('a follow-up export', () => {
  it('leaves the first email out unless it was chosen', async () => {
    const base = await writingCampaign('Default');
    const batch = await followUpBatch(base);
    expect(exposed(batch.prompt)).toEqual([]);
    expect(batch.prompt).not.toContain('initial_email');
    expect(batch.sample).toEqual({ ref: batch.recipients[0].ref, first_name: 'Jordan' });
  });

  it('removes every detail that was not selected when the first email is included', async () => {
    const base = await writingCampaign('Chosen');
    const batch = await followUpBatch(base, true);
    expect(exposed(batch.prompt)).toEqual([]);
    expect(exposed(JSON.stringify(batch.sample))).toEqual([]);
    expect(batch.sample.initial_email.body).toContain('Hi Jordan,');
    expect(batch.sample.initial_email.body).toContain('[not shared]');
    expect(batch.sample.initial_email.subject).toContain('[not shared]');
    expect(batch.snapshot.redacted).toBeGreaterThan(0);
    // Opened again later, the same text is shown and exported.
    const again = await world.ok('GET', `${base}/external/batches/${String(batch.batch.id)}`);
    expect(again.export.sha256).toBe(batch.export.sha256);
  });
});
