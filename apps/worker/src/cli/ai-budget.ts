/**
 * `pnpm ai:budget`: show the operator's hosted AI budget (S08: BUD) as
 * installation-wide sums: trial commitments, reserved and spent money, the
 * requests in progress, today's spending and whether hosted AI is paused.
 * No workspace, person or message appears. `--resume` clears a pause that a
 * provider cost above HOSTED_AI_MAX_COST_USD caused, after you checked the
 * provider account; it needs the migration (owner) role in
 * DATABASE_MIGRATION_URL, since the runtime role cannot resume.
 */
import { budgetStatus, createDatabase, createPool, withDbContext } from '@coldoutbox/db';
import { microsToUsd } from '@coldoutbox/core';
import { aiSettings, createLogger } from '@coldoutbox/runtime';
import { loadWorkerConfig } from '../config.ts';

const config = loadWorkerConfig(process.env);
const logger = createLogger({ service: 'worker', level: config.LOG_LEVEL, version: config.COLDOUTBOX_VERSION });
const hosted = aiSettings(config).hosted;

if (process.argv.includes('--resume')) {
  const url = process.env.DATABASE_MIGRATION_URL;
  if (!url) {
    console.error('DATABASE_MIGRATION_URL is needed to resume hosted AI (the runtime role cannot).');
    process.exit(1);
  }
  const owner = createPool({ connectionString: url, max: 1, applicationName: 'coldoutbox-ai-budget', logger });
  try {
    await owner.query('select coldoutbox.ai_budget_resume()');
    console.log('Hosted AI resumed.');
  } finally {
    await owner.end();
  }
}

const pool = createPool({
  connectionString: config.DATABASE_URL,
  max: 1,
  applicationName: 'coldoutbox-ai-budget',
  logger,
});
try {
  const s = await withDbContext(createDatabase(pool), {}, (tx) => budgetStatus(tx));
  const usd = (m: number) => microsToUsd(m);
  console.log(
    [
      `Hosted AI: ${hosted.mode}${hosted.emergencyStop ? ' (emergency stop on)' : ''}${s.paused ? ' (paused: a cost exceeded the maximum)' : ''}`,
      `Maximum per draft: ${hosted.maxCostMicros === null ? 'unknown (nothing hosted is offered)' : usd(hosted.maxCostMicros)}`,
      `Hosted limit: ${usd(hosted.totalLimitMicros)} · daily limit ${usd(hosted.dailyLimitMicros)} · concurrency ${String(hosted.concurrency)}`,
      `Trial allowance: ${usd(hosted.trial.allowanceMicros)} · grants ${String(s.trialGrants)} · committed ${usd(s.trialCommittedMicros)} · reserved ${usd(s.trialReservedMicros)} · spent ${usd(s.trialSpentMicros)}`,
      `Purchased units: reserved ${usd(s.paidReservedMicros)} · spent ${usd(s.paidSpentMicros)}`,
      `Today (UTC): reserved ${usd(s.todayReservedMicros)} · spent ${usd(s.todaySpentMicros)} · in progress ${String(s.inFlight)}`,
      `Costs above the maximum: ${String(s.overMaxEvents)}`,
    ].join('\n'),
  );
} finally {
  await pool.end();
}
