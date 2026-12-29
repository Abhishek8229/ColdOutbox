import {
  STEP_LABELS,
  activityReason,
  buildDraftPrompt,
  buildLabelPrompt,
  externalEffectsPaused,
  parseDraftOutput,
  parseLabelOutput,
  poolForPayer,
  sealingContext,
  usdToMicros,
  withSignature,
  type AiFailure,
  type DraftRequest,
  type LabelRequest,
} from '@coldoutbox/core';
import {
  applyCredit,
  budgetFinish,
  budgetStart,
  buildDraftInput,
  bumpChangeSeq,
  enqueueAiTask,
  getAiCredential,
  getAiSettings,
  getAiTask,
  getOperationState,
  getCampaign,
  insertEdit,
  insertReplyLabel,
  allWorkspaceIds,
  labelInputDigest,
  labelTarget,
  openAiTaskIds,
  recordActivity,
  setAiCredentialStatus,
  updateAiTask,
  withDbContext,
  type AiTaskJobData,
  type AiTaskRow,
  type Database,
  type Job,
  type PgBoss,
  type Transaction,
} from '@coldoutbox/db';
import {
  parseWiroCredential,
  simulatedAi,
  wiroAi,
  type AiPollResult,
  type AiSubmitResult,
  type AiTextProvider,
  type WiroCredential,
} from '@coldoutbox/providers';
import type { AiSettings, Keyring, Logger } from '@coldoutbox/runtime';
import { JobFailure } from './diagnostic-run.ts';

/**
 * One AI request (S07): a draft for one person and step, or a label
 * suggestion for one reply. The job carries IDs only; the prompt is built
 * here from the allowed fields. The payer and provider were fixed when the
 * task was made and are never changed: a refused key fails the task, it does
 * not fall back to another key, account or provider.
 *
 * Exactly-once thinking, as for mail: `running` is committed before the
 * provider is called. A job that finds a task already `running` (a crash or
 * a lost response) marks it `unknown` and never calls again. A Wiro task ID
 * is saved as soon as it is known, and later jobs only read its result.
 * A draft is saved as one more draft version, with a new change counter, so
 * every earlier approval of that draft stops counting. AI never approves,
 * schedules or sends.
 *
 * S08: a hosted request (free trial or purchased units) reserved one unit
 * and its maximum cost when it was accepted. It takes one of the
 * installation's concurrent slots just before the provider call. A saved,
 * usable draft consumes the unit in the same transaction that stores the
 * draft; a confirmed failure or an empty or invalid answer returns the unit;
 * an unknown outcome keeps it reserved (and the cost held) until the result
 * is read or an owner closes the request. The provider's actual cost is
 * recorded on the operator's budget, apart from the user's units.
 *
 * Nothing is submitted unless the input built now has the digest of the input
 * the person reviewed. A task already at the provider is read and settled
 * whatever happened to its person or campaign since; a result that may no
 * longer be used is withheld.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AiTaskDeps {
  db: Database;
  boss: PgBoss;
  ai: AiSettings;
  mailKeyring: Keyring | null;
  logger: Logger;
  /** Overridable for tests: the provider for a task's payer. */
  providerFor?: (payer: AiTaskRow['payer'], credential: WiroCredential | null) => AiTextProvider | null;
  /** How long one job keeps polling a provider task before leaving it for a later job. */
  pollBudgetMs?: number;
  /** A provider task still unfinished after this long is given up as unknown, never resubmitted. */
  giveUpAfterMs?: number;
}

type Ready = Extract<Prepared, { action: 'submit' | 'poll' }>;

type Prepared =
  | { action: 'none' }
  | { action: 'busy' }
  | {
      action: 'submit' | 'poll';
      task: AiTaskRow;
      provider: AiTextProvider;
      /** Empty when only reading a result: nothing is sent then. */
      prompt: string;
      draft: DraftRequest | null;
      label: LabelRequest | null;
      initialSubject: string;
      signature: string;
    };

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });

/** The record column holds 32 KB: long values are shortened in the record only, never in what is sent. */
function storedSummary(summary: Record<string, unknown>): Record<string, unknown> {
  let out = summary;
  for (let max = 2_048; max >= 8 && Buffer.byteLength(JSON.stringify(out, null, 1)) > 30_000; max /= 2)
    out = JSON.parse(
      JSON.stringify(summary, (key, value: unknown) =>
        typeof value === 'string' && key !== 'inputDigest' && value.length > max
          ? `${Array.from(value).slice(0, max).join('')}…`
          : value,
      ),
    ) as Record<string, unknown>;
  return out;
}

/**
 * Queue again the tasks whose job is gone (stuck by an earlier release, or a job that ran out of retries), so
 * each is read and settled, or held as unknown. Nothing is resubmitted: the handler only ever reads a
 * submitted task and marks an interrupted one unknown.
 */
export async function requeueOpenAiTasks(
  deps: { db: Database; boss: PgBoss },
  olderThanSeconds: number,
): Promise<number> {
  const workspaces = await withDbContext(deps.db, { scheduler: 'on' }, (tx) => allWorkspaceIds(tx));
  let queued = 0;
  for (const workspaceId of workspaces)
    queued += await withDbContext(deps.db, { workspaceId }, async (tx) => {
      const ids = await openAiTaskIds(tx, workspaceId, olderThanSeconds);
      for (const taskId of ids) await enqueueAiTask(tx, deps.boss, { workspaceId, taskId });
      return ids.length;
    });
  return queued;
}

export function createAiTaskHandler(deps: AiTaskDeps) {
  const { db, ai, logger } = deps;
  const providerFor =
    deps.providerFor ??
    ((payer: AiTaskRow['payer'], credential: WiroCredential | null): AiTextProvider | null => {
      if (payer === 'simulated') return ai.mode === 'simulated' ? simulatedAi() : null;
      if (payer === 'hosted_trial' || payer === 'purchased') {
        const h = ai.hosted;
        if (h.mode === 'simulated')
          // A simulated provider cost of half the maximum, so budgets move as they would live.
          return simulatedAi({ costUsd: ((h.maxCostMicros ?? 0) / 2_000_000).toFixed(6) });
        const operator = h.mode === 'live' && h.operatorKey ? parseWiroCredential(h.operatorKey) : null;
        return operator && h.model ? wiroAi({ credential: operator, model: h.model, baseUrl: ai.apiBase }) : null;
      }
      if (ai.mode === 'live' && ai.model && credential)
        return wiroAi({ credential, model: ai.model, baseUrl: ai.apiBase });
      return null;
    });

  /** Return a hosted request's unit and settle its budget at the known provider cost (zero when none). */
  const releaseUnit = async (tx: Transaction, task: AiTaskRow, costMicros: number | null) => {
    const pool = poolForPayer(task.payer);
    if (task.units === 0 || !pool) return;
    await applyCredit(tx, {
      workspaceId: task.workspaceId,
      pool,
      kind: 'release',
      units: task.units,
      key: `release:${task.id}`,
      aiTaskId: task.id,
    });
    await budgetFinish(tx, {
      taskId: task.id,
      workspaceId: task.workspaceId,
      outcome: 'released',
      actualMicros: costMicros,
    });
  };

  /** An unknown outcome: the unit stays reserved and the budget held, never resubmitted. */
  const holdUnit = async (tx: Transaction, task: AiTaskRow) => {
    if (task.units > 0)
      await budgetFinish(tx, { taskId: task.id, workspaceId: task.workspaceId, outcome: 'held', actualMicros: null });
  };

  const fail = async (tx: Transaction, task: AiTaskRow, code: AiFailure, costMicros: number | null = null) => {
    await updateAiTask(tx, task.workspaceId, task.id, { status: 'failed', errorCode: code, finished: true });
    await releaseUnit(tx, task, costMicros);
    if (task.kind === 'draft' && task.step)
      await recordActivity(tx, {
        workspaceId: task.workspaceId,
        actorUserId: null,
        actorName: 'ColdOutbox',
        action: 'draft.generation_failed',
        reason: activityReason.draftGenerationFailed(STEP_LABELS[task.step].toLowerCase()),
        subjectType: 'campaign',
        subjectId: task.campaignId ?? task.workspaceId,
        subjectLabel: 'AI draft',
        correlationId: `ai-${task.id.slice(0, 8)}`,
      });
  };

  /** A provider task that can no longer be read here: held as unknown, so an owner can close it. */
  const strand = async (tx: Transaction, task: AiTaskRow, code: AiFailure) => {
    if (task.status !== 'submitted') return;
    await updateAiTask(tx, task.workspaceId, task.id, { status: 'unknown', errorCode: code, finished: true });
    await holdUnit(tx, task);
  };

  /** Everything needed to call or poll the provider, read inside the workspace. */
  const prepare = (workspaceId: string, taskId: string): Promise<Prepared> =>
    withDbContext(db, { workspaceId }, async (tx): Promise<Prepared> => {
      const task = await getAiTask(tx, workspaceId, taskId, { lock: true });
      if (!task || task.status === 'succeeded' || task.status === 'failed') return { action: 'none' };
      if (task.status === 'running') {
        // Committed as running, then interrupted: the provider may have been called. Never call again.
        await updateAiTask(tx, workspaceId, task.id, { status: 'unknown', errorCode: 'interrupted', finished: true });
        await holdUnit(tx, task);
        return { action: 'none' };
      }
      if (task.status === 'unknown' && !task.providerTaskId) return { action: 'none' };
      const poll = task.status === 'submitted' || task.status === 'unknown';
      const hosted = task.units > 0;
      // S09: an installation hold or a quarantine refuses new requests before any provider call
      // (the unit goes back); during a recovery hold not even a result is read.
      const operations = await getOperationState(tx, workspaceId);
      if (!poll && externalEffectsPaused(operations)) {
        await fail(tx, task, 'ai_stopped');
        return { action: 'none' };
      }
      if (poll && operations.hold === 'recovery') return { action: 'none' };
      // The emergency switch stops new requests; results already requested are still read.
      if (!poll && ai.hosted.emergencyStop) {
        await fail(tx, task, 'ai_stopped');
        return { action: 'none' };
      }
      if (hosted ? ai.hosted.mode === 'off' : ai.mode === 'off') {
        if (!poll) await fail(tx, task, 'ai_off');
        else await strand(tx, task, 'ai_off');
        return { action: 'none' };
      }
      // Reply labels never spend drafting units.
      if (hosted && task.kind !== 'draft') {
        if (!poll) await fail(tx, task, 'payer_unavailable');
        return { action: 'none' };
      }
      // The payer's credential, opened only here, never logged or returned.
      let credential: WiroCredential | null = null;
      if (task.payer === 'personal_key') {
        const row = await getAiCredential(tx, workspaceId, 'wiro');
        if (!row || !ai.keyring) {
          if (!poll) await fail(tx, task, 'credential_missing');
          // The key was removed while the provider was writing: its result cannot be read. Never another key.
          else await strand(tx, task, 'credential_revoked');
          return { action: 'none' };
        }
        try {
          credential = parseWiroCredential(
            ai.keyring.openText(row.sealed, sealingContext.aiCredential(workspaceId, 'wiro')),
          );
        } catch {
          credential = null;
        }
        if (!credential) {
          await setAiCredentialStatus(tx, workspaceId, 'wiro', 'key_unreadable');
          if (!poll) await fail(tx, task, 'credential_unreadable');
          else await strand(tx, task, 'credential_unreadable');
          return { action: 'none' };
        }
      }
      const provider = providerFor(task.payer, credential);
      if (!provider || provider.name !== task.provider) {
        if (!poll) await fail(tx, task, 'payer_unavailable');
        else await strand(tx, task, 'interrupted');
        return { action: 'none' };
      }
      // The model is part of what was confirmed: a server model changed since then is never sent to.
      if (!poll && provider.external && task.model !== (hosted ? ai.hosted.model : ai.model)) {
        await fail(tx, task, 'input_changed');
        return { action: 'none' };
      }
      let draft: DraftRequest | null = null;
      let label: LabelRequest | null = null;
      let prompt: string;
      let initialSubject = '';
      let signature = '';
      // A submitted task is only read: whether its person can still get a draft is decided with the result.
      if (poll) return { action: 'poll', task, provider, prompt: '', draft, label, initialSubject, signature };
      // What the person reviewed. A task queued before digests were kept has none and is never sent.
      const confirmed = task.inputSummary?.inputDigest;
      if (task.kind === 'draft') {
        if (!task.campaignId || !task.leadId || !task.step) {
          await fail(tx, task, 'not_eligible');
          return { action: 'none' };
        }
        const built = await buildDraftInput(tx, {
          workspaceId,
          campaignId: task.campaignId,
          leadId: task.leadId,
          step: task.step,
        });
        if (!built.ok) {
          await fail(tx, task, 'not_eligible');
          return { action: 'none' };
        }
        if (confirmed !== built.value.inputDigest || task.baseFingerprint !== built.value.fingerprint) {
          await fail(tx, task, 'input_changed');
          return { action: 'none' };
        }
        draft = built.value.request;
        prompt = buildDraftPrompt(draft);
        initialSubject = built.value.initialSubject;
        signature = built.value.ctx.settings.sequence.signature;
        await updateAiTask(tx, workspaceId, task.id, {
          inputSummary: storedSummary({
            ...built.value.summary,
            provider: provider.name,
            model: task.model,
            inputDigest: confirmed,
          }),
        });
      } else {
        const target = task.messageId ? await labelTarget(tx, workspaceId, task.messageId) : null;
        const settings = await getAiSettings(tx, workspaceId);
        if (!target || target.direction !== 'inbound' || target.autoKind !== null || !settings.replySuggestions) {
          await fail(tx, task, 'not_eligible');
          return { action: 'none' };
        }
        if (provider.external && !ai.externalMailboxContent) {
          await fail(tx, task, 'content_not_cleared');
          return { action: 'none' };
        }
        if (confirmed !== labelInputDigest(target)) {
          await fail(tx, task, 'input_changed');
          return { action: 'none' };
        }
        let text = '';
        let unreadable = Boolean(target.bodySealed);
        if (target.bodySealed && target.bodyKeyId && deps.mailKeyring) {
          try {
            text = deps.mailKeyring.openText(
              target.bodySealed,
              sealingContext.body(workspaceId, target.mailboxId, target.providerMessageId),
            );
            unreadable = false;
          } catch {
            text = '';
          }
        }
        // A body that cannot be opened is not the reply the person reviewed.
        if (unreadable) {
          await fail(tx, task, 'input_changed');
          return { action: 'none' };
        }
        label = { subject: target.subject, text };
        prompt = buildLabelPrompt(label);
        await updateAiTask(tx, workspaceId, task.id, {
          inputSummary: {
            reply: 'subject and text of one reply',
            provider: provider.name,
            model: task.model,
            inputDigest: confirmed,
          },
        });
      }
      if (hosted) {
        const slot = await budgetStart(tx, { taskId: task.id, workspaceId, concurrency: ai.hosted.concurrency });
        if (slot === 'busy') return { action: 'busy' };
        if (slot !== 'ok') {
          await fail(tx, task, 'budget_unavailable');
          return { action: 'none' };
        }
      }
      await updateAiTask(tx, workspaceId, task.id, { status: 'running', started: true, attempt: true });
      return {
        action: 'submit',
        task,
        provider,
        prompt,
        draft,
        label,
        initialSubject,
        signature,
      };
    });

  /** Save what came back. Runs in its own transaction after the provider answered. */
  const complete = (p: Ready, text: string, costUsd: string | null) =>
    withDbContext(db, { workspaceId: p.task.workspaceId }, async (tx) => {
      const ws = p.task.workspaceId;
      const costMicros = usdToMicros(costUsd);
      const task = await getAiTask(tx, ws, p.task.id, { lock: true });
      if (!task || (task.status !== 'running' && task.status !== 'submitted' && task.status !== 'unknown')) return;
      if (task.kind === 'reply_label') {
        const label = parseLabelOutput(text);
        const target = task.messageId ? await labelTarget(tx, ws, task.messageId) : null;
        if (!label) {
          await fail(tx, task, 'invalid_output', costMicros);
          return;
        }
        // Read after the reply was removed or suggestions were turned off: the suggestion is withheld.
        if (!target || !(await getAiSettings(tx, ws)).replySuggestions) {
          await fail(tx, task, 'not_eligible', costMicros);
          return;
        }
        await insertReplyLabel(tx, {
          workspaceId: ws,
          messageId: target.messageId,
          mailboxId: target.mailboxId,
          leadId: target.leadId,
          label,
          source: 'suggestion',
          aiTaskId: task.id,
        });
        await updateAiTask(tx, ws, task.id, { status: 'succeeded', resultLabel: label, costUsd, finished: true });
        return;
      }
      if (!task.campaignId || !task.leadId || !task.step) {
        await fail(tx, task, 'not_eligible', costMicros);
        return;
      }
      // Lock the campaign, then check the draft may still be used and nothing the person reviewed changed.
      const campaign = await getCampaign(tx, ws, task.campaignId, { lock: true });
      const built = campaign
        ? await buildDraftInput(tx, {
            workspaceId: ws,
            campaignId: task.campaignId,
            leadId: task.leadId,
            step: task.step,
          })
        : null;
      // The provider did the work: a result that cannot be used records its cost and returns the unit.
      if (!campaign || !built?.ok) {
        await updateAiTask(tx, ws, task.id, { costUsd });
        await fail(tx, task, 'not_eligible', costMicros);
        return;
      }
      // An empty or invalid answer is not a usable draft: the person's unit is returned.
      const parsed = parseDraftOutput(text, p.draft ?? built.value.request);
      if (!parsed.ok) {
        await updateAiTask(tx, ws, task.id, { costUsd });
        await fail(tx, task, 'invalid_output', costMicros);
        return;
      }
      if (task.baseFingerprint && built.value.fingerprint !== task.baseFingerprint) {
        await updateAiTask(tx, ws, task.id, { costUsd });
        await fail(tx, task, 'campaign_changed', costMicros);
        return;
      }
      const subject =
        parsed.subject ||
        (task.step === 'initial' ? '' : built.value.initialSubject ? `Re: ${built.value.initialSubject}` : '');
      const seq = await bumpChangeSeq(tx, campaign, task.requestedBy);
      await insertEdit(tx, {
        workspaceId: ws,
        campaignId: campaign.id,
        leadId: task.leadId,
        step: task.step,
        subject: subject.slice(0, 200),
        // With a writing method the signature is added when the message is rendered, so it is not stored twice.
        body: (built.value.ctx.settings.writing
          ? parsed.body
          : withSignature(parsed.body, built.value.ctx.settings.sequence.signature)
        ).slice(0, 12_000),
        reverted: false,
        seq,
        userId: task.requestedBy,
        origin: 'ai',
        aiTaskId: task.id,
      });
      await updateAiTask(tx, ws, task.id, {
        status: 'succeeded',
        resultSubject: subject.slice(0, 200),
        resultBody: parsed.body.slice(0, 12_000),
        costUsd,
        finished: true,
      });
      // One usable new draft uses its one reserved unit, in the same transaction as the draft.
      const pool = poolForPayer(task.payer);
      if (task.units > 0 && pool) {
        await applyCredit(tx, {
          workspaceId: ws,
          pool,
          kind: 'consume',
          units: task.units,
          key: `consume:${task.id}`,
          aiTaskId: task.id,
        });
        const settled = await budgetFinish(tx, {
          taskId: task.id,
          workspaceId: ws,
          outcome: 'consumed',
          actualMicros: costMicros,
        });
        if (settled === 'over_max')
          logger.warn({ taskId: task.id }, 'a hosted AI cost exceeded the configured maximum; hosted AI is paused');
      }
      await recordActivity(tx, {
        workspaceId: ws,
        actorUserId: null,
        actorName: 'ColdOutbox',
        action: 'draft.generated',
        reason: activityReason.draftGenerated(STEP_LABELS[task.step].toLowerCase()),
        subjectType: 'campaign',
        subjectId: campaign.id,
        subjectLabel: campaign.name.slice(0, 200),
        correlationId: `ai-${task.id.slice(0, 8)}`,
      });
    });

  const record = (p: Ready, result: AiSubmitResult | AiPollResult) =>
    withDbContext(db, { workspaceId: p.task.workspaceId }, async (tx) => {
      const ws = p.task.workspaceId;
      const task = await getAiTask(tx, ws, p.task.id, { lock: true });
      if (!task || task.status === 'succeeded' || task.status === 'failed') return;
      if (result.kind === 'submitted') {
        await updateAiTask(tx, ws, task.id, { status: 'submitted', providerTaskId: result.providerTaskId });
      } else if (result.kind === 'refused' || result.kind === 'failed') {
        if (result.code === 'auth_failed' && task.payer === 'personal_key')
          await setAiCredentialStatus(tx, ws, 'wiro', 'auth_failed');
        await fail(tx, task, result.code);
      } else if (result.kind === 'unknown' && task.status === 'running') {
        // The request may have reached the provider. Held, never resubmitted.
        await updateAiTask(tx, ws, task.id, { status: 'unknown', errorCode: 'interrupted', finished: true });
        await holdUnit(tx, task);
      }
    });

  return async (jobs: Job<AiTaskJobData>[]): Promise<{ status: string }> => {
    const [job] = jobs;
    const workspaceId = job?.data.workspaceId;
    const taskId = job?.data.taskId;
    if (
      !job ||
      typeof workspaceId !== 'string' ||
      !UUID.test(workspaceId) ||
      typeof taskId !== 'string' ||
      !UUID.test(taskId)
    )
      throw new JobFailure('The AI job has no valid workspace or task ID.');
    const p = await prepare(workspaceId, taskId);
    if (p.action === 'none') return { status: 'nothing to do' };
    if (p.action === 'busy') {
      // Every hosted slot is in use: try again shortly. Nothing was sent.
      await withDbContext(db, { workspaceId }, (tx) =>
        enqueueAiTask(tx, deps.boss, { workspaceId, taskId }, { startAfterSeconds: 15 }),
      );
      return { status: 'busy' };
    }
    let providerTaskId = p.task.providerTaskId;
    if (p.action === 'submit') {
      const result = await p.provider.submit(
        { prompt: p.prompt, draft: p.draft ?? undefined, label: p.label ?? undefined },
        job.signal,
      );
      if (result.kind === 'completed') {
        await complete(p, result.text, result.costUsd);
        logger.info({ jobId: job.id, taskId, provider: p.provider.name }, 'AI task completed');
        return { status: 'completed' };
      }
      await record(p, result);
      if (result.kind !== 'submitted') return { status: result.kind };
      providerTaskId = result.providerTaskId;
    }
    if (!providerTaskId) return { status: 'nothing to poll' };
    // Read the provider task's result with backoff; never submit again.
    const budget = deps.pollBudgetMs ?? 60_000;
    const started = Date.now();
    let delay = 2_000;
    while (Date.now() - started < budget && !job.signal.aborted) {
      const result = await p.provider.poll(providerTaskId, job.signal);
      if (result.kind === 'completed') {
        await complete(p, result.text, result.costUsd);
        return { status: 'completed' };
      }
      if (result.kind === 'failed') {
        await record(p, result);
        return { status: 'failed' };
      }
      await pause(delay, job.signal);
      delay = Math.min(delay * 2, 15_000);
    }
    // Still running: look again later, or give up as unknown after a long time.
    const giveUp = Date.now() - new Date(p.task.createdAt).getTime() > (deps.giveUpAfterMs ?? 60 * 60_000);
    await withDbContext(db, { workspaceId }, async (tx) => {
      const task = await getAiTask(tx, workspaceId, taskId, { lock: true });
      if (!task || task.status === 'succeeded' || task.status === 'failed') return;
      if (giveUp) {
        await updateAiTask(tx, workspaceId, taskId, { status: 'unknown', errorCode: 'timeout', finished: true });
        await holdUnit(tx, task);
        return;
      }
      await enqueueAiTask(tx, deps.boss, { workspaceId, taskId }, { startAfterSeconds: 60 });
    });
    return { status: giveUp ? 'unknown' : 'waiting' };
  };
}
