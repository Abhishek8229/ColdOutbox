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

// S04 demonstration: delivery reports, automatic replies and a possible stop request, all synthetic.
// Two extra mailboxes on domains whose names steer the fixture DNS and simulated blocklist answers:
// nodmarc-demo.test publishes no DMARC record, listed-demo.test is reported on a blocklist.
const S04_BOX = NINE_MAILBOXES[1]?.email ?? ''; // ben@alpha.test
sim.addMailbox('google', 'outreach@nodmarc-demo.test', { displayName: 'outreach' });
sim.addMailbox('google', 'team@listed-demo.test', { displayName: 'team' });
leads.push(
  { email: 'gone.lead@client-one.test', name: 'Gone Lead', company: 'Client One' },
  { email: 'slow.lead@client-three.test', name: 'Slow Lead', company: 'Client Three' },
  { email: 'away.lead@client-two.test', name: 'Away Lead', company: 'Client Two' },
  { email: 'stop.lead@client-two.test', name: 'Stop Lead', company: 'Client Two' },
);
const back = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
sim.deliver(S04_BOX, {
  from: { address: 'mailer-daemon@googlemail.com', name: 'Mail Delivery Subsystem' },
  subject: 'Delivery Status Notification (Failure)',
  text: "Address not found\nYour message wasn't delivered to gone.lead@client-one.test because the address couldn't be found.\n550 5.1.1 The email account that you tried to reach does not exist.",
  headers: [{ name: 'X-Failed-Recipients', value: 'gone.lead@client-one.test' }],
  date: new Date(),
});
sim.deliver(S04_BOX, {
  from: { address: 'postmaster@client-three.test' },
  subject: 'Delivery delayed: Introduction',
  text: 'Delivery to slow.lead@client-three.test has been delayed. 4.4.1 The server will keep trying for 2 more days.',
  date: new Date(),
});
sim.deliver(S04_BOX, {
  from: { address: 'away.lead@client-two.test', name: 'Away Lead' },
  subject: 'Automatic reply: Introduction',
  text: `I am out of the office and will be back on ${back}. I have limited access to email.`,
  headers: [{ name: 'Auto-Submitted', value: 'auto-replied' }],
  date: new Date(),
});
sim.deliver(S04_BOX, {
  from: { address: 'stop.lead@client-two.test', name: 'Stop Lead' },
  subject: 'Re: Introduction',
  text: 'Please remove me from your list and do not contact me again.',
  date: new Date(),
});
sim.deliver('outreach@nodmarc-demo.test', {
  from: { address: 'mailer-daemon@googlemail.com' },
  subject: 'Message not delivered',
  text: 'You have reached a limit for sending mail. Your message was not sent. 550 5.4.5 Daily user sending limit exceeded.',
  date: new Date(),
});

const dir = resolve(import.meta.dirname, '..', 'test-results');
mkdirSync(dir, { recursive: true });
const csv = resolve(dir, 's03-demo-leads.csv');
writeFileSync(csv, ['Email,Name,Company', ...leads.map((l) => `${l.email},${l.name},${l.company}`)].join('\n'));

// S06 demonstration: fresh synthetic prospects with no conversation yet (so they can be launched after
// permission evidence and approval), and a mailbox that serves as an authorized placement test address.
const prospects = [
  { email: 'nina.prospect@prospect-one.test', name: 'Nina Prospect', company: 'Prospect One' },
  { email: 'owen.prospect@prospect-two.test', name: 'Owen Prospect', company: 'Prospect Two' },
  { email: 'pam.prospect@prospect-three.test', name: 'Pam Prospect', company: 'Prospect Three' },
  { email: 'quinn.prospect@prospect-three.test', name: 'Quinn Prospect', company: 'Prospect Three' },
];
sim.addMailbox('google', 'inbox-check@placement-demo.test', { displayName: 'placement check' });
const s06csv = resolve(dir, 's06-demo-prospects.csv');
writeFileSync(
  s06csv,
  [
    'Email,First Name,Name,Company',
    ...prospects.map((p) => `${p.email},${p.name.split(' ')[0] ?? ''},${p.name},${p.company}`),
  ].join('\n'),
);

console.log(`Mail simulator listening on ${sim.url}`);
console.log(
  `Mailboxes: ${NINE_MAILBOXES.map((m) => m.email).join(', ')}, outreach@nodmarc-demo.test, team@listed-demo.test`,
);
console.log(`Synthetic leads to import first: ${csv}`);
console.log(`S06 synthetic prospects (no conversations yet): ${s06csv}`);
console.log('S06 placement test address (a simulated mailbox): inbox-check@placement-demo.test');
console.log(`  See what it received: ${sim.url}/mailbox?email=inbox-check@placement-demo.test`);
console.log('S06 controls (PowerShell), for example:');
console.log(
  `  Invoke-RestMethod -Method Post ${sim.url}/__control/lead-reply -ContentType application/json -Body '{"email":"ana@alpha.test","lead":"nina.prospect@prospect-one.test","text":"Thanks, interested."}'`,
);
console.log(
  `  Invoke-RestMethod -Method Post ${sim.url}/__control/bounce -ContentType application/json -Body '{"email":"ana@alpha.test","recipient":"owen.prospect@prospect-two.test"}'`,
);
console.log(
  `  Invoke-RestMethod -Method Post ${sim.url}/__control/lose-sends -ContentType application/json -Body '{"count":1}'`,
);
console.log('Press Ctrl+C to stop.');
const stop = () => {
  void sim.stop().then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
