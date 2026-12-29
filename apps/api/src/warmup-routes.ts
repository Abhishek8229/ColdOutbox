import {
  API_PREFIX,
  errorBody,
  rampActionRequest,
  rampRequest,
  testRecipientRequest,
  testRecipientUpdate,
  testScheduleActivation,
  testScheduleRequest,
  warmupOverview,
  type WarmupOverview,
} from '@coldoutbox/contracts';
import {
  activityReason,
  addressKey,
  can,
  rampProblem,
  rampToday,
  scheduleProblem,
  type ActivityAction,
} from '@coldoutbox/core';
import {
  addTestRecipient,
  changeRamps,
  getSendingState,
  getWarmupSchedule,
  globalLimitsForMailboxes,
  inboxCounts,
  leadAddressExists,
  listMailboxOverview,
  listRamps,
  listTestRecipients,
  mailboxForSending,
  mailboxSentLast24h,
  readableMailboxIds,
  recordActivity,
  removeTestAddress,
  saveRamps,
  saveWarmupSchedule,
  setWarmupScheduleState,
  testSummary,
  updateTestRecipient,
  workspaceDailyLimit,
  type Transaction,
} from '@coldoutbox/db';
import { AppError } from '@coldoutbox/runtime';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ApiApp } from './app.ts';
import type { OutboundMode } from './campaign-routes.ts';
import { sendingOff } from './sending-routes.ts';
import type { SessionTools, WorkspaceAccess } from './session.ts';
import { workspaceParams } from './workspace-routes.ts';

/**
 * Warm-up routes: per-mailbox ramps, consenting test recipients and the scheduled delivery tests. The API
 * never sends: after an explicit activation the worker queues the tests and checks each one again.
 * Raising capacity or starting sends is an owner's action; pausing and stopping tests is open to operators.
 */

const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'output' });
const jsonInput = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
const errorSchema = json(errorBody);
const errors = { 401: errorSchema, 403: errorSchema, 404: errorSchema, 409: errorSchema, 422: errorSchema };
const recipientParams = {
  type: 'object',
  properties: { workspaceId: { type: 'string', format: 'uuid' }, recipientId: { type: 'string', format: 'uuid' } },
  required: ['workspaceId', 'recipientId'],
};

export function registerWarmupRoutes(app: ApiApp, deps: { tools: SessionTools; outbound: OutboundMode }): void {
  const { tools, outbound } = deps;
  const ws = `${API_PREFIX}/workspaces/:workspaceId`;
  const response = { 200: json(warmupOverview), ...errors };

  const log = (
    tx: Transaction,
    request: FastifyRequest,
    access: WorkspaceAccess,
    action: ActivityAction,
    reason: string,
  ) =>
    recordActivity(tx, {
      workspaceId: access.workspaceId,
      actorUserId: access.userId,
      actorName: request.auth?.session.displayName ?? 'Member',
      action,
      reason,
      subjectType: 'workspace',
      subjectId: access.workspaceId,
      subjectLabel: 'Warm-up',
      correlationId: request.id,
    });

  const view = async (tx: Transaction, access: WorkspaceAccess): Promise<WarmupOverview> => {
    const ws_ = access.workspaceId;
    const now = Date.now();
    const boxes = await listMailboxOverview(tx, ws_);
    const limits = await globalLimitsForMailboxes(tx, ws_, boxes);
    const ramps = new Map((await listRamps(tx, ws_)).map((r) => [r.mailboxKey, r]));
    const used = await mailboxSentLast24h(tx, ws_);
    const summary = new Map((await testSummary(tx, ws_)).map((s) => [s.mailboxId, s]));
    const readable = await readableMailboxIds(tx, ws_, access.userId);
    const schedule = await getWarmupSchedule(tx, ws_);
    const mailboxes: WarmupOverview['mailboxes'] = [];
    for (const m of boxes) {
      const facts = await mailboxForSending(tx, ws_, m.id);
      if (!facts) continue;
      const key = m.email.toLowerCase();
      const ramp = ramps.get(key) ?? null;
      const s = summary.get(m.id);
      mailboxes.push({
        id: m.id,
        email: m.email,
        domain: m.domain,
        connected: facts.status === 'connected',
        canSend: facts.canSend,
        held: facts.held || facts.domainHeld,
        dailyLimit: limits.mailbox[m.id] ?? 0,
        domainLimit: limits.domain[m.domain] ?? 0,
        sent24h: used.get(key) ?? 0,
        ramp: ramp
          ? {
              startDaily: ramp.startDaily,
              targetDaily: ramp.targetDaily,
              durationDays: ramp.durationDays,
              startDate: ramp.startDate,
              sendDays: ramp.sendDays,
              windowStart: ramp.windowStart,
              windowEnd: ramp.windowEnd,
              timeZone: ramp.timeZone,
              ...rampToday(ramp, now, ramp.heldAt),
            }
          : null,
        results: {
          inbox: s?.inbox ?? 0,
          promotions: s?.promotions ?? 0,
          otherTab: s?.otherTab ?? 0,
          spam: s?.spam ?? 0,
          notReceived: s?.notReceived ?? 0,
          pending: s?.pending ?? 0,
        },
      });
    }
    return {
      outbound,
      stopped: (await getSendingState(tx, ws_)).stoppedAt !== null,
      workspaceDaily: await workspaceDailyLimit(tx, ws_),
      mailboxes,
      recipients: await listTestRecipients(tx, ws_),
      schedule: schedule
        ? {
            state: schedule.state,
            revision: schedule.revision,
            activatedAt: schedule.activatedAt,
            mailboxIds: schedule.mailboxIds,
            testsPerMailbox: schedule.testsPerMailbox,
            recipientGapDays: schedule.recipientGapDays,
            sendDays: schedule.sendDays,
            windowStart: schedule.windowStart,
            windowEnd: schedule.windowEnd,
            timeZone: schedule.timeZone,
            subject: schedule.subject,
            body: schedule.body,
          }
        : null,
      unreadReplies: can(access.role, 'inbox.read') ? (await inboxCounts(tx, ws_, readable, true)).unread : 0,
      can: { manage: can(access.role, 'deliverability.manage'), pause: can(access.role, 'placement.test') },
    };
  };

  /** The addresses of the chosen mailboxes; every ID must belong to this workspace. */
  const emailsOf = async (tx: Transaction, access: WorkspaceAccess, ids: readonly string[]) => {
    const emails = new Map((await listMailboxOverview(tx, access.workspaceId)).map((m) => [m.id, m.email]));
    return ids.map((id) => {
      const email = emails.get(id);
      if (!email) throw new AppError('mailbox_not_found', 'This mailbox does not exist in this workspace.', 404);
      return email;
    });
  };

  const invalid = (problem: string | null) => {
    if (problem) throw new AppError('invalid_warmup', problem, 422);
  };

  app.get<{ Params: { workspaceId: string } }>(
    `${ws}/warmup`,
    { preHandler: tools.requireSession, schema: { params: workspaceParams, response } },
    async (request) => tools.inWorkspace(request, request.params.workspaceId, 'deliverability.view', view),
  );

  // Starting or changing a ramp restarts it from day 1.
  app.put<{ Params: { workspaceId: string } }>(
    `${ws}/warmup/ramps`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 65536,
      schema: { params: workspaceParams, body: jsonInput(rampRequest), response },
    },
    async (request) => {
      const { mailboxIds, ...config } = rampRequest.parse(request.body);
      invalid(rampProblem(config));
      return tools.inWorkspace(request, request.params.workspaceId, 'deliverability.manage', async (tx, access) => {
        const emails = await emailsOf(tx, access, mailboxIds);
        await saveRamps(tx, { workspaceId: access.workspaceId, userId: access.userId, emails, config });
        await log(tx, request, access, 'warmup.ramp_changed', activityReason.warmupRamp('saved', emails.length));
        return view(tx, access);
      });
    },
  );

  app.post<{ Params: { workspaceId: string } }>(
    `${ws}/warmup/ramps/actions`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 65536,
      schema: { params: workspaceParams, body: jsonInput(rampActionRequest), response },
    },
    async (request) => {
      const input = rampActionRequest.parse(request.body);
      // Pausing holds capacity where it is; resuming or removing a ramp can raise it.
      const permission = input.action === 'pause' ? 'placement.test' : 'deliverability.manage';
      return tools.inWorkspace(request, request.params.workspaceId, permission, async (tx, access) => {
        const emails = await emailsOf(tx, access, input.mailboxIds);
        const changed = await changeRamps(tx, {
          workspaceId: access.workspaceId,
          userId: access.userId,
          emails,
          action: input.action,
        });
        const past = { pause: 'paused', resume: 'resumed', stop: 'stopped' } as const;
        if (changed > 0)
          await log(tx, request, access, 'warmup.ramp_changed', activityReason.warmupRamp(past[input.action], changed));
        return view(tx, access);
      });
    },
  );

  app.post<{ Params: { workspaceId: string } }>(
    `${ws}/warmup/recipients`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, body: jsonInput(testRecipientRequest), response },
    },
    async (request) => {
      const input = testRecipientRequest.parse(request.body);
      const address = addressKey(input.address);
      if (!address) throw new AppError('invalid_address', 'Enter one email address.', 422);
      return tools.inWorkspace(request, request.params.workspaceId, 'deliverability.manage', async (tx, access) => {
        if (await leadAddressExists(tx, access.workspaceId, address))
          throw new AppError(
            'lead_address',
            'This address belongs to a lead. A campaign audience is never used as a test audience.',
            422,
          );
        await addTestRecipient(tx, {
          workspaceId: access.workspaceId,
          userId: access.userId,
          address,
          label: input.label?.trim() || null,
        });
        await log(tx, request, access, 'warmup.recipient_changed', activityReason.warmupRecipient('added'));
        return view(tx, access);
      });
    },
  );

  app.patch<{ Params: { workspaceId: string; recipientId: string } }>(
    `${ws}/warmup/recipients/:recipientId`,
    {
      preHandler: tools.requireSession,
      schema: { params: recipientParams, body: jsonInput(testRecipientUpdate), response },
    },
    async (request) => {
      const input = testRecipientUpdate.parse(request.body);
      // Disabling (for example after a withdrawal) is open to operators; anything else is an owner's.
      const permission =
        input.enabled === false && input.label === undefined ? 'placement.test' : 'deliverability.manage';
      return tools.inWorkspace(request, request.params.workspaceId, permission, async (tx, access) => {
        const address = await updateTestRecipient(tx, {
          workspaceId: access.workspaceId,
          id: request.params.recipientId,
          ...(input.label === undefined ? {} : { label: input.label?.trim() || null }),
          ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        });
        if (!address) throw new AppError('recipient_not_found', 'This test recipient does not exist.', 404);
        const change = input.enabled === undefined ? 'updated' : input.enabled ? 'enabled' : 'disabled';
        await log(tx, request, access, 'warmup.recipient_changed', activityReason.warmupRecipient(change));
        return view(tx, access);
      });
    },
  );

  app.delete<{ Params: { workspaceId: string; recipientId: string } }>(
    `${ws}/warmup/recipients/:recipientId`,
    { preHandler: tools.requireSession, schema: { params: recipientParams, response } },
    async (request) =>
      tools.inWorkspace(request, request.params.workspaceId, 'deliverability.manage', async (tx, access) => {
        if (await removeTestAddress(tx, access.workspaceId, request.params.recipientId, access.userId))
          await log(tx, request, access, 'placement.address_removed', activityReason.placementAddressRemoved());
        return view(tx, access);
      }),
  );

  // Saving turns testing off until this exact version is activated.
  app.put<{ Params: { workspaceId: string } }>(
    `${ws}/warmup/schedule`,
    {
      preHandler: tools.requireSession,
      bodyLimit: 65536,
      schema: { params: workspaceParams, body: jsonInput(testScheduleRequest), response },
    },
    async (request) => {
      const parsed = testScheduleRequest.parse(request.body);
      const config = { ...parsed, body: parsed.body.replace(/\r\n?/g, '\n') };
      invalid(scheduleProblem(config));
      return tools.inWorkspace(request, request.params.workspaceId, 'deliverability.manage', async (tx, access) => {
        await emailsOf(tx, access, config.mailboxIds);
        await saveWarmupSchedule(tx, { workspaceId: access.workspaceId, userId: access.userId, config });
        await log(tx, request, access, 'warmup.schedule_changed', activityReason.warmupSchedule('saved'));
        return view(tx, access);
      });
    },
  );

  app.post<{ Params: { workspaceId: string } }>(
    `${ws}/warmup/schedule/activate`,
    {
      preHandler: tools.requireSession,
      schema: { params: workspaceParams, body: jsonInput(testScheduleActivation), response },
    },
    async (request) => {
      const input = testScheduleActivation.parse(request.body);
      if (outbound === 'off') throw sendingOff();
      return tools.inWorkspace(request, request.params.workspaceId, 'deliverability.manage', async (tx, access) => {
        const schedule = await getWarmupSchedule(tx, access.workspaceId);
        if (!schedule) throw new AppError('schedule_missing', 'Save the test schedule first.', 409);
        const readable = new Set(await readableMailboxIds(tx, access.workspaceId, access.userId));
        for (const id of schedule.mailboxIds) {
          const m = await mailboxForSending(tx, access.workspaceId, id);
          if (!m || m.status !== 'connected' || !m.canSend || !readable.has(id))
            throw new AppError(
              'mailbox_not_ready',
              'Every chosen mailbox must be connected, allowed to send and one you have access to.',
              409,
            );
        }
        const done = await setWarmupScheduleState(tx, {
          workspaceId: access.workspaceId,
          userId: access.userId,
          action: 'activate',
          revision: input.revision,
        });
        if (!done)
          throw new AppError('schedule_changed', 'The schedule changed. Review it and activate it again.', 409);
        await log(tx, request, access, 'warmup.schedule_changed', activityReason.warmupSchedule('activated'));
        return view(tx, access);
      });
    },
  );

  for (const action of ['pause', 'stop'] as const)
    app.post<{ Params: { workspaceId: string } }>(
      `${ws}/warmup/schedule/${action}`,
      { preHandler: tools.requireSession, schema: { params: workspaceParams, response } },
      async (request) =>
        tools.inWorkspace(request, request.params.workspaceId, 'placement.test', async (tx, access) => {
          const done = await setWarmupScheduleState(tx, {
            workspaceId: access.workspaceId,
            userId: access.userId,
            action,
          });
          if (done)
            await log(
              tx,
              request,
              access,
              'warmup.schedule_changed',
              activityReason.warmupSchedule(action === 'pause' ? 'paused' : 'stopped'),
            );
          return view(tx, access);
        }),
    );
}
