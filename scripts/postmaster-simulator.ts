/**
 * `pnpm postmaster:simulator`: run the local Google Postmaster Tools double
 * for manual testing in development. No real Google account is involved and
 * nothing leaves the machine.
 *
 * It listens on 127.0.0.1:4398 (POSTMASTER_SIMULATOR_PORT to change it) and
 * serves a consent screen, Google's token and revocation endpoints and the
 * Postmaster Tools API v2 domainStats.query. One synthetic Google account,
 * postmaster@alpha.test, has verified alpha.test (120 days of history with
 * low-volume gaps, a day of exact zeros and a partly published day) and
 * beta.test (only a few days: low volume); gamma.test is not verified, so
 * Google refuses it. These match the mail simulator's mailbox domains. Point
 * the API and worker at it with POSTMASTER_TOOLS=simulated and
 * POSTMASTER_SIMULATOR_URL=http://127.0.0.1:4398 (see docs/deliverability.md).
 * Stop it with Ctrl+C.
 */
import { addDays, utcDay } from '@coldoutbox/core';
import { PostmasterSimulator } from '../tests/support/postmaster-simulator.ts';

const port = Number(process.env.POSTMASTER_SIMULATOR_PORT ?? '4398');
const sim = new PostmasterSimulator();
await sim.start(port);
sim.addAccount('postmaster@alpha.test', ['alpha.test', 'beta.test']);
sim.addAccount('no-domains@alpha.test', []);
sim.demoStats('alpha.test', 120);
const yesterday = addDays(utcDay(new Date()), -1);
for (const n of [2, 9, 16]) {
  sim.setStats('beta.test', 'spam_rate', { [addDays(yesterday, -n)]: 0 });
  sim.setStats('beta.test', 'delivery_error_rate', { [addDays(yesterday, -n)]: 0 });
}

console.log(`Postmaster Tools simulator listening on ${sim.url}. No real Google account is used.`);
console.log('Accounts: postmaster@alpha.test (alpha.test, beta.test verified), no-domains@alpha.test (none).');
console.log('Controls (PowerShell), for example:');
console.log(
  `  Invoke-RestMethod -Method Post ${sim.url}/__control/fail -ContentType application/json -Body '{"status":429,"retryAfter":600}'`,
);
console.log(
  `  Invoke-RestMethod -Method Post ${sim.url}/__control/revoke -ContentType application/json -Body '{"email":"postmaster@alpha.test"}'`,
);
console.log(
  `  Invoke-RestMethod -Method Post ${sim.url}/__control/access -ContentType application/json -Body '{"email":"postmaster@alpha.test","domain":"gamma.test"}'`,
);
console.log('Press Ctrl+C to stop.');
const stop = () => {
  void sim.stop().then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
