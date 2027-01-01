import { z } from 'zod';
import {
  API_PREFIX,
  aiOverview,
  aiSettingsRequest,
  aiTaskView,
  conversationLabels,
  draftAiPreview,
  errorBody,
  factDecisionRequest,
  factView,
  generateRequest,
  labelRequest,
  leadTimelineView,
  outcomeList,
  outcomeRequest,
  researchOverview,
  researchRequest,
  sampleList,
  sampleRequest,
  saveCredentialRequest,
  suggestRequest,
  type AiOverview,
  type AiTaskView,
  type InputSummaryView,
  type TimelineEventView,
} from '@coldoutbox/contracts';
import {
  AI_FAILURE_TEXT,
  AI_PAYER_TEXT,
  AI_TASK_STATE_TEXT,
  EMPTY_BALANCE,
  OUTCOME_TEXT,
  REPLY_LABEL_TEXT,
  RESEARCH_FAILURE_TEXT,
  SAMPLE_LIMITS,
  STEP_LABELS,
  activityReason,
  can,
  cleanLine,
  cleanNote,
  researchUrl,
  sealingContext,
  type AiFailure,
  type ResearchFailure,
  type SequenceStep,
} from '@coldoutbox/core';
import {
  buildDraftInput,
  campaignRecipients,
  conversationLabels as loadConversationLabels,
  countMailboxes,
  decideFact,
  deleteAiCredential,
  enqueueAiTask,
  enqueueResearch,
  factsForResearch,
  getAiCredential,
  getAiSettings,
  getAiTask,
  getCampaign,
  conversationMailbox,
  insertAiTask,
  insertOutcome,
  insertReplyLabel,
  insertResearch,
  insertSample,
  labelInputDigest,
  labelTarget,
  latestDraftTasks,
  latestResearch,
  leadCampaigns,
  leadInWorkspace,
  leadTimeline,
  listSamples,
  outcomesForLead,
  readableMailboxIds,
  recordActivity,
  removeSample,
  saveAiCredential,
  setAiSettings,
  updateAiTask,
  withdrawOutcome,
  type AiTaskRow,
  type FactRow,
  type PgBoss,
  type TimelineEvent,
  type Transaction,
} from '@coldoutbox/db';
import { parseWiroCredential } from '@coldoutbox/providers';
import { AppError, type AiSettings } from '@coldoutbox/runtime';
import type { FastifyRequest } from 'fastify';
import type { ApiApp } from './app.ts';
import { payerContext, payerOptions, requiresUnits, reserveHosted } from './payers.ts';
import type { SessionTools, WorkspaceAccess } from './session.ts';
import { workspaceParams } from './workspace-routes.ts';

/**
 * S07 routes for optional AI writing (1.43, KEY), writing samples (1.44),
 * company research (2.10), reply labels (2.11), recorded outcomes and the
 * contact timeline (1.32). Every route checks the role on the server and
 * runs in one row security transaction. AI requests are queued for the
 * worker with the payer the person chose; nothing here calls a provider,
 * approves a draft or sends a message.
 */

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);
const errors = { 401: errorSchema, 403: errorSchema, 404: errorSchema, 409: errorSchema, 422: errorSchema };

const uuid = { type: 'string', format: 'uuid' } as const;
const params = (...names: string[]) =>
  ({
    type: 'object',
    properties: Object.fromEntries(names.map((n) => [n, uuid])),
    required: names,
  }) as const;
const stepParams = {
  type: 'object',
  properties: {
    workspaceId: uuid,
    campaignId: uuid,
    leadId: uuid,
    step: { type: 'string', enum: ['initial', 'follow_up_1', 'follow_up_2'] },
  },
  required: ['workspaceId', 'campaignId', 'leadId', 'step'],
} as const;

const EMPTY_BALANCES = { trial: { ...EMPTY_BALANCE }, purchased: { ...EMPTY_BALANCE } };

const actor = (request: FastifyRequest) => request.auth?.session.displayName ?? 'Member';

export interface AiRouteDeps {
  tools: SessionTools;
  boss: PgBoss;
  ai: AiSettings;
}

export function aiExplanation(ai: AiSettings): string {
  if (ai.hosted.emergencyStop)
    return 'AI requests are stopped on this server (AI_EMERGENCY_STOP). Write drafts yourself or paste text from another tool; nothing is lost.';
  if (ai.mode === 'off' && ai.hosted.mode !== 'off')
    return 'Your own key is off on this server, but hosted drafts (free trial or purchased units) may be available. Manual writing always works.';
  if (ai.mode === 'off')
    return 'AI writing is turned off on this server (AI_DRAFTS=off, the default). Write drafts yourself or paste text from another tool; everything else works the same.';
  if (ai.mode === 'simulated')
    return 'AI writing uses the local simulation on this server (AI_DRAFTS=simulated). Nothing leaves this machine and nothing is charged.';
  return 'AI writing can use your workspace’s own Wiro key (AI_DRAFTS=live).';
}

function summaryOf(raw: Record<string, unknown> | null): InputSummaryView | null {
  // A queued request keeps only the digest of what was confirmed until the worker submits it.
  if (!raw || typeof raw !== 'object' || Object.keys(raw).every((k) => k === 'inputDigest')) return null;
  const arr = (v: unknown): unknown[] => (Array.isArray(v) ? (v as unknown[]) : []);
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  const text = (v: unknown, fallback = '') => (typeof v === 'string' ? v : fallback);
  return {
    step: (['initial', 'follow_up_1', 'follow_up_2'] as const).find((s) => s === raw.step) ?? null,
    purpose: str(raw.purpose),
    brief: raw.brief === true,
    recipient: arr(raw.recipient)
      .map((f) => f as Record<string, unknown>)
      .filter((f) => typeof f.key === 'string' && typeof f.value === 'string')
      .map((f) => ({ key: text(f.key), label: text(f.label, text(f.key)), value: text(f.value) })),
    facts: arr(raw.facts)
      .map((f) => f as Record<string, unknown>)
      .filter((f) => typeof f.id === 'string' && typeof f.text === 'string')
      .map((f) => ({
        id: text(f.id),
        text: text(f.text),
        sourceUrl: text(f.sourceUrl),
        retrievedAt: new Date(text(f.retrievedAt, '1970-01-01T00:00:00Z')).toISOString(),
      })),
    samples: arr(raw.samples)
      .map((f) => f as Record<string, unknown>)
      .filter((f) => typeof f.id === 'string')
      .map((f) => ({ id: text(f.id), title: text(f.title) })),
    provider: str(raw.provider),
    model: str(raw.model),
  };
}

export function taskToView(t: AiTaskRow): AiTaskView {
  const error = t.errorCode && t.errorCode in AI_FAILURE_TEXT ? AI_FAILURE_TEXT[t.errorCode as AiFailure] : null;
  return {
    id: t.id,
    kind: t.kind,
    payer: t.payer,
    provider: t.provider,
    model: t.model,
    status: t.status,
    statusText: AI_TASK_STATE_TEXT[t.status],
    errorCode: t.errorCode,
    errorText: error,
    step: t.step,
    createdAt: t.createdAt,
    finishedAt: t.finishedAt,
    requestedBy: t.requestedByName,
    // The operator's provider cost of a hosted request is accounted for separately and not shown.
    costUsd: t.units > 0 ? null : t.costUsd,
    units: t.units,
    regenerate: t.regenerate,
    resolvable: t.units > 0 && t.status === 'unknown',
    checkable: t.providerTaskId !== null && (t.status === 'submitted' || t.status === 'unknown'),
    inputs: summaryOf(t.inputSummary),
  };
}

const labelText = (code: string) =>
  (REPLY_LABEL_TEXT as Record<string, { label: string } | undefined>)[code]?.label ?? code;
const outcomeText = (code: string) => (OUTCOME_TEXT as Record<string, string | undefined>)[code] ?? code;

const TIMELINE_TEXT: Record<string, (e: TimelineEvent) => string> = {
  imported: (e) => `Imported${e.detail ? ` from ${e.detail}` : ''}`,
  enrolled: (e) => (e.code === 'removed_later' ? 'Added to the campaign (later removed)' : 'Added to the campaign'),
  draft_version: (e) =>
    e.code === 'ai'
      ? 'Draft written by AI, waiting for review'
      : e.code === 'pasted'
        ? 'Draft pasted from another tool'
        : e.code === 'reverted'
          ? 'Draft returned to the template'
          : 'Draft edited by hand',
  decision: (e) => (e.code === 'approved' ? 'Draft approved' : 'Draft rejected'),
  send: (e) =>
    ({
      submitted: 'Handed to the provider',
      accepted: 'Accepted by the provider (not proof of delivery)',
      sent: 'Accepted and seen in the Sent folder (not proof of delivery)',
      unknown: 'Outcome uncertain, held and never resent',
      failed: 'Refused by the provider',
      cancelled: 'Cancelled before sending',
      held: 'On hold',
    })[e.code] ?? `Message ${e.code}`,
  reply: () => 'Human reply received',
  automatic_reply: (e) => (e.code === 'out_of_office' ? 'Automatic absence reply' : 'Automatic reply'),
  delivery_report: (e) =>
    e.code === 'permanent'
      ? 'Permanent delivery failure reported'
      : e.code === 'temporary'
        ? 'Temporary delivery problem reported'
        : 'Delivery report received',
  do_not_contact: (e) =>
    e.detail === 'withdrawn' ? 'Do-not-contact entry (later withdrawn)' : 'Added to do not contact',
  label: (e) => `${e.detail === 'suggestion' ? 'AI suggested the label' : 'Reply labelled'} “${labelText(e.code)}”`,
  handoff: () => 'Marked interested and handed off',
  outcome: (e) => `Outcome recorded: ${outcomeText(e.code)}${e.detail === 'withdrawn' ? ' (withdrawn)' : ''}`,
};

const factToView = (f: FactRow) => ({
  id: f.id,
  text: f.text,
  sourceUrl: f.sourceUrl,
  retrievedAt: f.retrievedAt,
  status: f.status,
  decidedAt: f.decidedAt,
  decidedBy: f.decidedByName,
});

export function registerAiRoutes(app: ApiApp, deps: AiRouteDeps): void {
  const { tools, boss, ai } = deps;
  const ws = `${API_PREFIX}/workspaces/:workspaceId`;

  const activity = (
    tx: Transaction,
    request: FastifyRequest,
    access: WorkspaceAccess,
    action: Parameters<typeof recordActivity>[1]['action'],
    reason: string,
    subject: { type: Parameters<typeof recordActivity>[1]['subjectType']; id: string; label: string },
  ) =>
    recordActivity(tx, {
      workspaceId: access.workspaceId,
      actorUserId: access.userId,
      actorName: actor(request),
      action,
      reason,
      subjectType: subject.type,
      subjectId: subject.id,
      subjectLabel: subject.label.slice(0, 200),
      correlationId: request.id,
    });

  const overview = async (tx: Transaction, access: WorkspaceAccess): Promise<AiOverview> => {
    const credential = await getAiCredential(tx, access.workspaceId, 'wiro');
    const payers = payerOptions(await payerContext(tx, ai, access));
    const settings = await getAiSettings(tx, access.workspaceId);
    const samples = can(access.role, 'samples.manage') ? (await listSamples(tx, access.workspaceId)).length : 0;
    const suggestionReason =
      ai.mode === 'off'
        ? 'AI is turned off on this server. Label replies by hand.'
        : ai.mode === 'live' && !ai.externalMailboxContent
          ? 'Reply text may not be sent to an external model on this server (AI_EXTERNAL_MAILBOX_CONTENT=false). Label replies by hand.'
          : !settings.replySuggestions
            ? 'Off for this workspace. An owner can turn it on.'
            : null;
    return {
      mode: ai.mode,
      research: ai.research,
      explanation: aiExplanation(ai),
      payers,
      credential: credential
        ? {
            provider: 'wiro',
            hint: credential.hint,
            configuredAt: credential.configuredAt,
            configuredBy: credential.configuredByName,
            lastStatus: credential.lastStatus,
            lastUsedAt: credential.lastUsedAt,
          }
        : null,
      credentialAllowed: ai.mode === 'live' && ai.keyring !== null,
      replySuggestions: {
        enabled: settings.replySuggestions,
        available: suggestionReason === null,
        reason: suggestionReason,
      },
      samples,
      can: {
        manage: can(access.role, 'ai.manage'),
        generate: can(access.role, 'ai.generate'),
        samples: can(access.role, 'samples.manage'),
      },
    };
  };

  app.get<{ Params: { workspaceId: string } }>(
    `${ws}/ai`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(aiOverview), ...errors } },
    },
    async (request) => tools.inWorkspace(request, request.params.workspaceId, 'workspace.view', overview),
  );

  // The workspace's own Wiro key, sealed on the server. Never returned.
  app.put<{ Params: { workspaceId: string } }>(
    `${ws}/ai/credential`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 10, timeWindow: 60_000 } },
      schema: {
        params: workspaceParams,
        body: jsonInput(saveCredentialRequest),
        response: { 200: json(aiOverview), ...errors },
      },
    },
    async (request) => {
      const input = saveCredentialRequest.parse(request.body);
      if (ai.mode !== 'live' || !ai.keyring)
        throw new AppError(
          'ai_not_live',
          'Personal keys can be saved only when this server runs with AI_DRAFTS=live and its sealing keys set.',
          409,
        );
      const raw = input.apiSecret ? `${input.apiKey.trim()}:${input.apiSecret.trim()}` : input.apiKey.trim();
      if (!parseWiroCredential(raw))
        throw new AppError('invalid_key', 'That does not look like a Wiro API key (letters, digits, - and _).', 422);
      const keyring = ai.keyring;
      return tools.inWorkspace(request, request.params.workspaceId, 'ai.manage', async (tx, access) => {
        await saveAiCredential(tx, {
          workspaceId: access.workspaceId,
          provider: 'wiro',
          keyId: keyring.currentId,
          sealed: keyring.seal(raw, sealingContext.aiCredential(access.workspaceId, 'wiro')),
          hint: input.apiKey.trim().slice(-4),
          userId: access.userId,
        });
        await activity(tx, request, access, 'ai.key_saved', activityReason.aiKeySaved('Wiro'), {
          type: 'workspace',
          id: access.workspaceId,
          label: 'Wiro key',
        });
        return overview(tx, access);
      });
    },
  );

  app.delete<{ Params: { workspaceId: string } }>(
    `${ws}/ai/credential`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(aiOverview), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'ai.manage', async (tx, access) => {
        if (await deleteAiCredential(tx, access.workspaceId, 'wiro'))
          await activity(tx, request, access, 'ai.key_removed', activityReason.aiKeyRemoved('Wiro'), {
            type: 'workspace',
            id: access.workspaceId,
            label: 'Wiro key',
          });
        return overview(tx, access);
      }),
  );

  app.put<{ Params: { workspaceId: string } }>(
    `${ws}/ai/settings`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: workspaceParams,
        body: jsonInput(aiSettingsRequest),
        response: { 200: json(aiOverview), ...errors },
      },
    },
    async (request) => {
      const input = aiSettingsRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'ai.manage', async (tx, access) => {
        const before = await getAiSettings(tx, access.workspaceId);
        if (before.replySuggestions !== input.replySuggestions) {
          await setAiSettings(tx, {
            workspaceId: access.workspaceId,
            replySuggestions: input.replySuggestions,
            userId: access.userId,
          });
          await activity(
            tx,
            request,
            access,
            'ai.settings_changed',
            activityReason.aiSettingsChanged(input.replySuggestions),
            {
              type: 'workspace',
              id: access.workspaceId,
              label: 'AI settings',
            },
          );
        }
        return overview(tx, access);
      });
    },
  );

  // -------------------------------------------------------------------------
  // Writing samples (1.44): added by a person, never collected from an inbox
  // -------------------------------------------------------------------------

  const samplesView = async (tx: Transaction, workspaceId: string) => ({
    samples: (await listSamples(tx, workspaceId)).map((s) => ({
      id: s.id,
      title: s.title,
      body: s.body,
      createdAt: s.createdAt,
      createdBy: s.createdByName,
    })),
    limit: SAMPLE_LIMITS.perWorkspace,
  });

  app.get<{ Params: { workspaceId: string } }>(
    `${ws}/writing-samples`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, response: { 200: json(sampleList), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'samples.manage', (tx, access) =>
        samplesView(tx, access.workspaceId),
      ),
  );

  app.post<{ Params: { workspaceId: string } }>(
    `${ws}/writing-samples`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 32_768,
      schema: {
        params: workspaceParams,
        body: jsonInput(sampleRequest),
        response: { 201: json(sampleList), ...errors },
      },
    },
    async (request, reply) => {
      const input = sampleRequest.parse(request.body);
      const title = cleanLine(input.title).slice(0, SAMPLE_LIMITS.title);
      const body = input.body.replace(/\r\n?/g, '\n').trim().slice(0, SAMPLE_LIMITS.body);
      if (!title) throw new AppError('title_required', 'Give the sample a short title.', 422);
      if (body.length < 20) throw new AppError('sample_too_short', 'Paste at least a few sentences.', 422);
      const view = await tools.inWorkspace(
        request,
        request.params.workspaceId,
        'samples.manage',
        async (tx, access) => {
          if ((await listSamples(tx, access.workspaceId)).length >= SAMPLE_LIMITS.perWorkspace)
            throw new AppError(
              'too_many_samples',
              `A workspace keeps up to ${SAMPLE_LIMITS.perWorkspace} samples. Remove one first.`,
              422,
            );
          await insertSample(tx, { workspaceId: access.workspaceId, title, body, userId: access.userId });
          await activity(tx, request, access, 'sample.added', activityReason.sampleAdded(), {
            type: 'workspace',
            id: access.workspaceId,
            label: 'Writing sample',
          });
          return samplesView(tx, access.workspaceId);
        },
      );
      return reply.status(201).send(view);
    },
  );

  app.delete<{ Params: { workspaceId: string; sampleId: string } }>(
    `${ws}/writing-samples/:sampleId`,
    {
      preHandler: tools.requireSession,
      schema: { params: params('workspaceId', 'sampleId'), response: { 200: json(sampleList), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'samples.manage', async (tx, access) => {
        if (!(await removeSample(tx, access.workspaceId, request.params.sampleId, access.userId)))
          throw new AppError('sample_not_found', 'This sample does not exist in this workspace.', 404);
        await activity(tx, request, access, 'sample.removed', activityReason.sampleRemoved(), {
          type: 'workspace',
          id: access.workspaceId,
          label: 'Writing sample',
        });
        return samplesView(tx, access.workspaceId);
      }),
  );

  // -------------------------------------------------------------------------
  // AI drafts (1.43): preview of what would be used, then a queued request
  // -------------------------------------------------------------------------

  type StepRoute = { workspaceId: string; campaignId: string; leadId: string; step: SequenceStep };

  const PROBLEM_TEXT: Record<string, string> = {
    campaign_not_found: 'This campaign does not exist in this workspace.',
    campaign_archived: 'The campaign is archived.',
    ai_not_enabled: 'AI writing help is off for this campaign. Turn it on under “Writing help and research”.',
    not_in_campaign: 'This person is not in the campaign.',
    step_not_planned: 'This step is not part of the campaign’s plan.',
    blocked: 'This person is blocked. No draft is written for them.',
  };

  app.get<{ Params: StepRoute }>(
    `${ws}/campaigns/:campaignId/drafts/:leadId/:step/ai`,
    {
      preHandler: tools.requireSession,
      schema: { params: stepParams, response: { 200: json(draftAiPreview), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => {
        const { campaignId, leadId, step } = request.params;
        const payers = payerOptions(await payerContext(tx, ai, access));
        const built = await buildDraftInput(tx, { workspaceId: access.workspaceId, campaignId, leadId, step });
        if (!built.ok && (built.problem === 'campaign_not_found' || built.problem === 'not_in_campaign'))
          throw new AppError(built.problem, PROBLEM_TEXT[built.problem] ?? 'Not found.', 404);
        const latest = (await latestDraftTasks(tx, access.workspaceId, campaignId, leadId)).find(
          (t) => t.step === step,
        );
        const enabled = built.ok || built.problem !== 'ai_not_enabled';
        const reason = !built.ok
          ? (PROBLEM_TEXT[built.problem] ?? 'Not available.')
          : !can(access.role, 'ai.generate')
            ? 'Your role cannot ask for AI drafts.'
            : !payers.some((p) => p.available)
              ? (payers.find((p) => p.reason)?.reason ?? 'No AI provider is available.')
              : null;
        return {
          available: reason === null,
          reason,
          enabledForCampaign: enabled,
          payers,
          inputs: built.ok ? { ...built.value.summary, provider: null, model: null } : null,
          fingerprint: built.ok ? built.value.previewFingerprint : null,
          latest: latest ? taskToView(latest) : null,
          manualAlwaysAvailable: true as const,
        };
      }),
  );

  app.post<{ Params: StepRoute }>(
    `${ws}/campaigns/:campaignId/drafts/:leadId/:step/generate`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      schema: { params: stepParams, body: jsonInput(generateRequest), response: { 202: json(aiTaskView), ...errors } },
    },
    async (request, reply) => {
      const input = generateRequest.parse(request.body);
      const view = await tools.inWorkspace(request, request.params.workspaceId, 'ai.generate', async (tx, access) => {
        const { campaignId, leadId, step } = request.params;
        const campaign = await getCampaign(tx, access.workspaceId, campaignId, { lock: true });
        if (!campaign) throw new AppError('campaign_not_found', 'This campaign does not exist in this workspace.', 404);
        const payer = payerOptions(await payerContext(tx, ai, access)).find((p) => p.payer === input.payer);
        // The chosen payer only. A request never moves to another payer, key or provider.
        if (!payer?.available)
          throw new AppError('payer_unavailable', payer?.reason ?? 'That way to pay is not available.', 409);
        const built = await buildDraftInput(tx, { workspaceId: access.workspaceId, campaignId, leadId, step });
        if (!built.ok)
          throw new AppError(
            built.problem,
            PROBLEM_TEXT[built.problem] ?? 'Not available.',
            built.problem === 'not_in_campaign' ? 404 : 409,
          );
        if (built.value.previewFingerprint !== input.fingerprint)
          throw new AppError(
            'stale_draft',
            'This draft or the information to be sent changed after you reviewed it. Review it and ask again; nothing was requested.',
            409,
          );
        const open = (await latestDraftTasks(tx, access.workspaceId, campaignId, leadId)).find(
          (t) => t.step === step && (t.status === 'queued' || t.status === 'running' || t.status === 'submitted'),
        );
        if (open && open.operationKey !== input.operationKey)
          throw new AppError(
            'generation_running',
            'A draft for this step is already being written. Wait for it first.',
            409,
          );
        const made = await insertAiTask(tx, {
          workspaceId: access.workspaceId,
          kind: 'draft',
          payer: input.payer,
          provider: payer.provider,
          model: payer.model,
          operationKey: input.operationKey,
          campaignId,
          leadId,
          step,
          baseFingerprint: built.value.fingerprint,
          inputDigest: built.value.inputDigest,
          units: requiresUnits(input.payer) ? 1 : 0,
          regenerate: input.regenerate === true,
          requestedBy: access.userId,
        });
        if (made.created) {
          // A hosted payer: one unit and the budget are reserved now, or nothing is requested at all.
          if (requiresUnits(input.payer))
            await reserveHosted(tx, ai, {
              workspaceId: access.workspaceId,
              userId: access.userId,
              taskId: made.id,
              payer: input.payer,
            });
          await enqueueAiTask(tx, boss, { workspaceId: access.workspaceId, taskId: made.id });
          await activity(
            tx,
            request,
            access,
            'draft.generation_requested',
            activityReason.draftGenerationRequested(
              STEP_LABELS[step].toLowerCase(),
              AI_PAYER_TEXT[input.payer].label.toLowerCase(),
            ),
            { type: 'campaign', id: campaign.id, label: campaign.name },
          );
        }
        const task = await getAiTask(tx, access.workspaceId, made.id);
        if (!task) throw new Error('task missing');
        return taskToView(task);
      });
      return reply.status(202).send(view);
    },
  );

  app.get<{ Params: { workspaceId: string; taskId: string } }>(
    `${ws}/ai/tasks/:taskId`,
    {
      preHandler: tools.requireSession,
      schema: { params: params('workspaceId', 'taskId'), response: { 200: json(aiTaskView), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => {
        const task = await getAiTask(tx, access.workspaceId, request.params.taskId);
        if (!task) throw new AppError('task_not_found', 'This request does not exist in this workspace.', 404);
        return taskToView(task);
      }),
  );

  // Read an unfinished or unclear provider task's result again. Never asks the provider to write again.
  app.post<{ Params: { workspaceId: string; taskId: string } }>(
    `${ws}/ai/tasks/:taskId/check`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 20, timeWindow: 60_000 } },
      schema: { params: params('workspaceId', 'taskId'), response: { 200: json(aiTaskView), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'ai.generate', async (tx, access) => {
        const task = await getAiTask(tx, access.workspaceId, request.params.taskId, { lock: true });
        if (!task) throw new AppError('task_not_found', 'This request does not exist in this workspace.', 404);
        if (task.providerTaskId && (task.status === 'unknown' || task.status === 'submitted')) {
          if (task.status === 'unknown') await updateAiTask(tx, access.workspaceId, task.id, { status: 'submitted' });
          await enqueueAiTask(tx, boss, { workspaceId: access.workspaceId, taskId: task.id });
        }
        const fresh = await getAiTask(tx, access.workspaceId, task.id);
        return taskToView(fresh ?? task);
      }),
  );

  // -------------------------------------------------------------------------
  // Company research (2.10)
  // -------------------------------------------------------------------------

  const researchExplanation =
    ai.research === 'off'
      ? 'Company research is turned off on this server (COMPANY_RESEARCH=off). Drafts never claim company facts. The operator turns it on with COMPANY_RESEARCH=live; it works with AI off.'
      : ai.research === 'simulated'
        ? 'Research reads fixed pages for reserved example domains only (COMPANY_RESEARCH=simulated). Nothing is fetched from the internet.'
        : 'Research reads one public https page you name per company. Private and internal addresses are refused.';

  const failureText = (code: string | null) =>
    code && code in RESEARCH_FAILURE_TEXT ? RESEARCH_FAILURE_TEXT[code as ResearchFailure] : null;

  app.get<{ Params: { workspaceId: string; campaignId: string } }>(
    `${ws}/campaigns/:campaignId/research`,
    {
      preHandler: tools.requireSession,
      schema: { params: params('workspaceId', 'campaignId'), response: { 200: json(researchOverview), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'campaigns.view', async (tx, access) => {
        const campaign = await getCampaign(tx, access.workspaceId, request.params.campaignId);
        if (!campaign) throw new AppError('campaign_not_found', 'This campaign does not exist in this workspace.', 404);
        const recipients = await campaignRecipients(tx, access.workspaceId, campaign.id);
        const groups = new Map<string, { name: string; website: string | null; people: number }>();
        for (const r of recipients) {
          if (r.personal || !r.companyGroup) continue;
          const g = groups.get(r.companyGroup) ?? {
            name: r.company ?? r.companyDomain ?? r.companyGroup,
            website: null,
            people: 0,
          };
          g.people += 1;
          g.website ??= r.website ?? (r.companyDomain ? `https://${r.companyDomain}` : null);
          if (!g.name && r.company) g.name = r.company;
          groups.set(r.companyGroup, g);
        }
        const keys = [...groups.entries()].sort((a, b) => b[1].people - a[1].people).map(([k]) => k);
        const shown = keys.slice(0, 100);
        const research = await latestResearch(tx, access.workspaceId, shown);
        const facts = await factsForResearch(
          tx,
          access.workspaceId,
          research.map((r) => r.id),
        );
        const enabled = Boolean((campaign.settings as { research?: { enabled?: boolean } }).research?.enabled);
        return {
          mode: ai.research,
          explanation: researchExplanation,
          enabledForCampaign: enabled,
          canRun: can(access.role, 'research.run') && ai.research !== 'off' && enabled,
          companies: shown.map((k) => {
            const g = groups.get(k);
            const r = research.find((x) => x.companyKey === k) ?? null;
            return {
              companyKey: k,
              name: g?.name ?? k,
              website: g?.website ?? null,
              people: g?.people ?? 0,
              research: r
                ? {
                    id: r.id,
                    url: r.url,
                    status: r.status,
                    errorCode: r.errorCode,
                    errorText: failureText(r.errorCode),
                    pageTitle: r.pageTitle,
                    simulated: r.simulated,
                    retrievedAt: r.retrievedAt,
                    requestedAt: r.createdAt,
                    requestedBy: r.requestedByName,
                    facts: facts.filter((f) => f.researchId === r.id).map(factToView),
                  }
                : null,
            };
          }),
          truncated: keys.length > shown.length,
        };
      }),
  );

  app.post<{ Params: { workspaceId: string; campaignId: string } }>(
    `${ws}/campaigns/:campaignId/research`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      schema: {
        params: params('workspaceId', 'campaignId'),
        body: jsonInput(researchRequest),
        response: { 202: json(z.object({ id: z.uuid() })), ...errors },
      },
    },
    async (request, reply) => {
      const input = researchRequest.parse(request.body);
      if (ai.research === 'off') throw new AppError('research_off', RESEARCH_FAILURE_TEXT.disabled, 409);
      const url = researchUrl(input.url);
      if (!url) throw new AppError('not_https', RESEARCH_FAILURE_TEXT.not_https, 422);
      const out = await tools.inWorkspace(request, request.params.workspaceId, 'research.run', async (tx, access) => {
        const campaign = await getCampaign(tx, access.workspaceId, request.params.campaignId);
        if (!campaign) throw new AppError('campaign_not_found', 'This campaign does not exist in this workspace.', 404);
        if (!(campaign.settings as { research?: { enabled?: boolean } }).research?.enabled)
          throw new AppError('research_not_enabled', 'Turn research on for this campaign first.', 409);
        // Only a company of someone in this campaign: research never looks for new people or companies.
        const member = (await campaignRecipients(tx, access.workspaceId, campaign.id)).find(
          (r) => !r.personal && r.companyGroup === input.companyKey,
        );
        if (!member)
          throw new AppError('company_not_in_campaign', 'This company is not in the campaign’s audience.', 404);
        const id = await insertResearch(tx, {
          workspaceId: access.workspaceId,
          companyKey: input.companyKey,
          companyName: (member.company ?? member.companyDomain ?? input.companyKey).slice(0, 200),
          url,
          userId: access.userId,
        });
        await enqueueResearch(tx, boss, { workspaceId: access.workspaceId, researchId: id });
        await activity(tx, request, access, 'research.requested', activityReason.researchRequested(), {
          type: 'company',
          id,
          label: member.company ?? input.companyKey,
        });
        return { id };
      });
      return reply.status(202).send(out);
    },
  );

  app.post<{ Params: { workspaceId: string; factId: string } }>(
    `${ws}/research/facts/:factId/decision`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: params('workspaceId', 'factId'),
        body: jsonInput(factDecisionRequest),
        response: { 200: json(factView), ...errors },
      },
    },
    async (request) => {
      const input = factDecisionRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'research.run', async (tx, access) => {
        const fact = await decideFact(tx, {
          workspaceId: access.workspaceId,
          factId: request.params.factId,
          decision: input.decision,
          userId: access.userId,
        });
        if (!fact) throw new AppError('fact_not_found', 'This fact does not exist in this workspace.', 404);
        await activity(
          tx,
          request,
          access,
          'research.fact_decided',
          activityReason.researchFactDecided(input.decision === 'approved'),
          {
            type: 'company',
            id: fact.researchId,
            label: 'Research fact',
          },
        );
        return factToView(fact);
      });
    },
  );

  // -------------------------------------------------------------------------
  // Reply labels (2.11): a person's label counts; an AI suggestion waits for one
  // -------------------------------------------------------------------------

  const labelsView = async (tx: Transaction, access: WorkspaceAccess, conversationId: string) => {
    const mailboxId = await conversationMailbox(tx, access.workspaceId, conversationId);
    const readable = await readableMailboxIds(tx, access.workspaceId, access.userId);
    if (!mailboxId || !readable.includes(mailboxId))
      throw new AppError(
        'conversation_not_found',
        'This conversation does not exist, or you cannot read its mailbox.',
        404,
      );
    const settings = await getAiSettings(tx, access.workspaceId);
    const credential = await getAiCredential(tx, access.workspaceId, 'wiro');
    // Reply labels never spend drafting units: only the simulation or the workspace's own key.
    const payer =
      payerOptions(
        { ai, role: access.role, credential, balances: EMPTY_BALANCES, budget: null },
        { hosted: false },
      ).find((p) => p.available) ?? null;
    const reason =
      ai.mode === 'off'
        ? 'AI is turned off on this server. Label replies by hand.'
        : !settings.replySuggestions
          ? 'AI label suggestions are off for this workspace. Label replies by hand.'
          : !payer
            ? 'No AI provider is available. Label replies by hand.'
            : payer.external && !ai.externalMailboxContent
              ? 'Reply text may not be sent to an external model on this server. Label replies by hand.'
              : !can(access.role, 'ai.generate')
                ? 'Your role cannot ask for AI suggestions.'
                : null;
    const labels = await loadConversationLabels(tx, access.workspaceId, conversationId);
    return {
      messages: labels.map((l) => ({
        messageId: l.messageId,
        label: l.label,
        labelledAt: l.labelledAt,
        labelledBy: l.labelledByName,
        suggestion: l.suggestion,
        suggestedAt: l.suggestedAt,
        corrections: Math.max(0, l.history - 1),
        task: null,
      })),
      canLabel: can(access.role, 'outcomes.record'),
      suggestions: { available: reason === null, reason, payer: reason === null ? payer : null },
    };
  };

  app.get<{ Params: { workspaceId: string; conversationId: string } }>(
    `${ws}/inbox/conversations/:conversationId/labels`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: params('workspaceId', 'conversationId'),
        response: { 200: json(conversationLabels), ...errors },
      },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'inbox.read', (tx, access) =>
        labelsView(tx, access, request.params.conversationId),
      ),
  );

  const readableTarget = async (tx: Transaction, access: WorkspaceAccess, messageId: string) => {
    const target = await labelTarget(tx, access.workspaceId, messageId);
    const readable = await readableMailboxIds(tx, access.workspaceId, access.userId);
    if (!target || !target.conversationId || !readable.includes(target.mailboxId))
      throw new AppError('message_not_found', 'This message does not exist, or you cannot read its mailbox.', 404);
    // Delivery reports and automatic replies are handled by fixed rules and never labelled.
    if (target.direction !== 'inbound' || target.autoKind !== null)
      throw new AppError(
        'not_a_human_reply',
        'Only human replies get a label. Automatic messages are handled by rules.',
        422,
      );
    return { target, conversationId: target.conversationId };
  };

  app.post<{ Params: { workspaceId: string; messageId: string } }>(
    `${ws}/inbox/messages/:messageId/label`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: params('workspaceId', 'messageId'),
        body: jsonInput(labelRequest),
        response: { 200: json(conversationLabels), ...errors },
      },
    },
    async (request) => {
      const input = labelRequest.parse(request.body);
      return tools.inWorkspace(request, request.params.workspaceId, 'outcomes.record', async (tx, access) => {
        if (!can(access.role, 'inbox.read'))
          throw new AppError('permission_denied', 'Your role cannot read the inbox.', 403);
        const { target, conversationId } = await readableTarget(tx, access, request.params.messageId);
        // Recording a label sends nothing, schedules nothing and never restarts a stopped sequence.
        await insertReplyLabel(tx, {
          workspaceId: access.workspaceId,
          messageId: target.messageId,
          mailboxId: target.mailboxId,
          leadId: target.leadId,
          label: input.label,
          source: 'person',
          userId: access.userId,
        });
        await activity(
          tx,
          request,
          access,
          'reply.labelled',
          activityReason.replyLabelled(REPLY_LABEL_TEXT[input.label].label),
          {
            type: 'conversation',
            id: conversationId,
            label: 'Reply',
          },
        );
        return labelsView(tx, access, conversationId);
      });
    },
  );

  app.post<{ Params: { workspaceId: string; messageId: string } }>(
    `${ws}/inbox/messages/:messageId/suggest`,
    {
      preHandler: tools.requireSession,
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      schema: {
        params: params('workspaceId', 'messageId'),
        body: jsonInput(suggestRequest),
        response: { 202: json(aiTaskView), ...errors },
      },
    },
    async (request, reply) => {
      const input = suggestRequest.parse(request.body);
      const view = await tools.inWorkspace(request, request.params.workspaceId, 'ai.generate', async (tx, access) => {
        if (!can(access.role, 'inbox.read'))
          throw new AppError('permission_denied', 'Your role cannot read the inbox.', 403);
        const { target, conversationId } = await readableTarget(tx, access, request.params.messageId);
        const labels = await labelsView(tx, access, conversationId);
        if (!labels.suggestions.available || labels.suggestions.payer?.payer !== input.payer)
          throw new AppError(
            'suggestions_unavailable',
            labels.suggestions.reason ?? 'That way to pay is not available.',
            409,
          );
        const payer = labels.suggestions.payer;
        const made = await insertAiTask(tx, {
          workspaceId: access.workspaceId,
          kind: 'reply_label',
          payer: input.payer,
          provider: payer.provider,
          model: payer.model,
          operationKey: input.operationKey,
          messageId: target.messageId,
          requestedBy: access.userId,
          inputDigest: labelInputDigest(target),
        });
        if (made.created) await enqueueAiTask(tx, boss, { workspaceId: access.workspaceId, taskId: made.id });
        const task = await getAiTask(tx, access.workspaceId, made.id);
        if (!task) throw new Error('task missing');
        return taskToView(task);
      });
      return reply.status(202).send(view);
    },
  );

  // -------------------------------------------------------------------------
  // Outcomes and the contact timeline (1.32)
  // -------------------------------------------------------------------------

  const outcomesView = async (tx: Transaction, access: WorkspaceAccess, leadId: string) => ({
    outcomes: (await outcomesForLead(tx, access.workspaceId, leadId)).map((o) => ({
      id: o.id,
      outcome: o.outcome,
      campaignId: o.campaignId,
      campaignName: o.campaignName,
      note: o.note,
      recordedAt: o.recordedAt,
      recordedBy: o.recordedByName,
      withdrawnAt: o.withdrawnAt,
    })),
    campaigns: await leadCampaigns(tx, access.workspaceId, leadId),
    canRecord: can(access.role, 'outcomes.record'),
  });

  const leadExists = async (tx: Transaction, workspaceId: string, leadId: string) => {
    if (!(await leadInWorkspace(tx, workspaceId, leadId)))
      throw new AppError('lead_not_found', 'This lead does not exist in this workspace.', 404);
  };

  app.get<{ Params: { workspaceId: string; leadId: string } }>(
    `${ws}/leads/:leadId/outcomes`,
    {
      preHandler: tools.requireSession,
      schema: { params: params('workspaceId', 'leadId'), response: { 200: json(outcomeList), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'leads.view', async (tx, access) => {
        await leadExists(tx, access.workspaceId, request.params.leadId);
        return outcomesView(tx, access, request.params.leadId);
      }),
  );

  app.post<{ Params: { workspaceId: string; leadId: string } }>(
    `${ws}/leads/:leadId/outcomes`,
    {
      preHandler: tools.requireSession,
      schema: {
        params: params('workspaceId', 'leadId'),
        body: jsonInput(outcomeRequest),
        response: { 200: json(outcomeList), ...errors },
      },
    },
    async (request) => {
      const input = outcomeRequest.parse(request.body);
      const note = input.note ? cleanNote(input.note) || null : null;
      return tools.inWorkspace(request, request.params.workspaceId, 'outcomes.record', async (tx, access) => {
        await leadExists(tx, access.workspaceId, request.params.leadId);
        if (input.campaignId) {
          const own = await leadCampaigns(tx, access.workspaceId, request.params.leadId);
          if (!own.some((c) => c.id === input.campaignId))
            throw new AppError('campaign_not_found', 'This person is not in that campaign.', 422);
        }
        await insertOutcome(tx, {
          workspaceId: access.workspaceId,
          leadId: request.params.leadId,
          campaignId: input.campaignId,
          outcome: input.outcome,
          note,
          userId: access.userId,
        });
        await activity(
          tx,
          request,
          access,
          'outcome.recorded',
          activityReason.outcomeRecorded(OUTCOME_TEXT[input.outcome].toLowerCase()),
          {
            type: 'lead',
            id: request.params.leadId,
            label: 'Lead',
          },
        );
        return outcomesView(tx, access, request.params.leadId);
      });
    },
  );

  app.post<{ Params: { workspaceId: string; leadId: string; outcomeId: string } }>(
    `${ws}/leads/:leadId/outcomes/:outcomeId/withdraw`,
    {
      preHandler: tools.requireSession,
      schema: { params: params('workspaceId', 'leadId', 'outcomeId'), response: { 200: json(outcomeList), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'outcomes.record', async (tx, access) => {
        if (
          await withdrawOutcome(tx, {
            workspaceId: access.workspaceId,
            leadId: request.params.leadId,
            outcomeId: request.params.outcomeId,
            userId: access.userId,
          })
        )
          await activity(tx, request, access, 'outcome.withdrawn', activityReason.outcomeWithdrawn(), {
            type: 'lead',
            id: request.params.leadId,
            label: 'Lead',
          });
        return outcomesView(tx, access, request.params.leadId);
      }),
  );

  app.get<{ Params: { workspaceId: string; leadId: string } }>(
    `${ws}/leads/:leadId/timeline`,
    {
      preHandler: tools.requireSession,
      schema: { params: params('workspaceId', 'leadId'), response: { 200: json(leadTimelineView), ...errors } },
    },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'leads.view', async (tx, access) => {
        await leadExists(tx, access.workspaceId, request.params.leadId);
        const readable = can(access.role, 'inbox.read')
          ? await readableMailboxIds(tx, access.workspaceId, access.userId)
          : [];
        const mailboxCount = await countMailboxes(tx, access.workspaceId);
        const events = await leadTimeline(tx, {
          workspaceId: access.workspaceId,
          leadId: request.params.leadId,
          readableMailboxIds: readable,
        });
        return {
          events: events.map((e): TimelineEventView => ({
            at: e.at,
            kind: e.kind,
            code: e.code,
            text: (TIMELINE_TEXT[e.kind] ?? (() => e.kind))(e),
            step: (['initial', 'follow_up_1', 'follow_up_2'] as const).find((s) => s === e.step) ?? null,
            campaignId: e.campaignId,
            campaignName: e.campaignName,
            actor: e.actorName,
            detail: e.kind === 'send' || e.kind === 'reply' || e.kind === 'automatic_reply' ? e.detail : null,
          })),
          mailLimited: readable.length < mailboxCount,
        };
      }),
  );
}
