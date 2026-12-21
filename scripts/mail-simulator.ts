/**
 * `pnpm mail:simulator`: run the local mailbox provider double for manual
 * testing in development. No real Google or Microsoft account is involved.
 *
 * It listens on 127.0.0.1:4399 (MAIL_SIMULATOR_PORT to change it), creates
 * nine synthetic mailboxes on three reserved domains, and fills them with a
 * few conversations with synthetic leads plus unrelated mail that ColdOutbox
 * must ignore. It writes the matching leads to test-results/s03-demo-leads.csv
 * so they can be imported first. Point the API and worker at it with
 * MAILBOX_PROVIDERS=simulated and MAILBOX_SIMULATOR_URL=http://127.0.0.1:4399
 * (see docs/mailboxes.md). Stop it with Ctrl+C.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MailSimulator, NINE_MAILBOXES } from '../tests/support/mail-simulator.ts';

const port = Number(process.env.MAIL_SIMULATOR_PORT ?? '4399');
const sim = new MailSimulator();
await sim.start(port);
for (const m of NINE_MAILBOXES) sim.addMailbox(m.provider, m.email, { displayName: m.email.split('@')[0] ?? '' });
sim.addMailbox('google', 'person@gmail.com');

const leads = [
  { email: 'lena.lead@client-one.test', name: 'Lena Lead', company: 'Client One' },
  { email: 'omar.lead@client-two.test', name: 'Omar Lead', company: 'Client Two' },
  { email: 'pia.lead@client-three.test', name: 'Pia Lead', company: 'Client Three' },
];
for (const [i, m] of NINE_MAILBOXES.entries()) {
  const lead = leads[i % leads.length];
  if (!lead) continue;
  const intro = sim.deliver(m.email, {
    from: { address: m.email },
    to: [{ address: lead.email, name: lead.name }],
    subject: `Introduction from ${m.email.split('@')[0] ?? ''}`,
    text: `Hello ${lead.name.split(' ')[0] ?? ''},\n\nA short synthetic introduction.\n\nBest`,
  });
  sim.reply(m.email, intro, {
    from: { address: lead.email, name: lead.name },
    text: 'Thanks for reaching out. Could you send more details?\n\n> A short synthetic introduction.',
  });
  sim.deliver(m.email, { from: { address: 'friend@personal.test' }, subject: 'Weekend plans', text: 'Private mail.' });
  sim.deliver(m.email, {
    from: { address: 'news@shop.test' },
    subject: 'Sale',
    html: '<p>Sale!</p><img src="https://tracker.example/p.gif">',
  });
}
const htmlBox = NINE_MAILBOXES[0]?.email ?? '';
sim.deliver(htmlBox, {
  from: { address: 'omar.lead@client-two.test', name: 'Omar Lead' },
  subject: 'Formatted reply',
  html: '<p>Hi,</p><p>See <a href="https://example.com/brochure">our brochure</a>.</p><script>alert(1)</script><img src="https://tracker.example/open.gif">',
});

const dir = resolve(import.meta.dirname, '..', 'test-results');
mkdirSync(dir, { recursive: true });
const csv = resolve(dir, 's03-demo-leads.csv');
writeFileSync(csv, ['Email,Name,Company', ...leads.map((l) => `${l.email},${l.name},${l.company}`)].join('\n'));

console.log(`Mail simulator listening on ${sim.url}`);
console.log(`Mailboxes: ${NINE_MAILBOXES.map((m) => m.email).join(', ')}`);
console.log(`Synthetic leads to import first: ${csv}`);
console.log('Press Ctrl+C to stop.');
const stop = () => {
  void sim.stop().then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
