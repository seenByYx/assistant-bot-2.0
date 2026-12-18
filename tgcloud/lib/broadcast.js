import { api, BotApiError, db } from 'sdk';
import { and, asc, eq, gt, isNull } from 'sdk/db';

import {
  broadcastJobDeliveries,
  broadcastJobs,
  broadcastState,
  users,
} from '../schema.js';

const BROADCAST_STATE_ID = 1;
const BROADCAST_RECIPIENT_LIMIT = 250;
const TEXT_BROADCAST_PREFIX = 'Broadcast:\n\n';

function samePositiveIntegerId(value, expectedId) {
  const numericValue = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(numericValue) &&
    numericValue > 0 &&
    Number.isSafeInteger(expectedId) &&
    numericValue === expectedId;
}

function normalizePositiveIntegerId(value) {
  if (
    typeof value !== 'number' &&
    (typeof value !== 'string' || !/^[1-9]\d*$/.test(value))
  ) {
    return null;
  }

  const numericValue = Number(value);
  return Number.isSafeInteger(numericValue) && numericValue > 0
    ? numericValue
    : null;
}

function normalizeNonNegativeInteger(value) {
  if (
    typeof value !== 'number' &&
    (typeof value !== 'string' || !/^(?:0|[1-9]\d*)$/.test(value))
  ) {
    return null;
  }

  const numericValue = Number(value);
  return Number.isSafeInteger(numericValue) && numericValue >= 0
    ? numericValue
    : null;
}

export async function getBroadcastState() {
  return db
    .select()
    .from(broadcastState)
    .where(eq(broadcastState.id, BROADCAST_STATE_ID))
    .get();
}

export async function startBroadcastCapture() {
  const existing = await getBroadcastState();
  if (existing?.pendingPayload != null || existing?.pendingJobId != null) {
    const error = new Error(
      '⚠️ A broadcast is already queued.\n\n• Review: /confirm_broadcast\n• Cancel: /cancel_broadcast',
    );
    error.code = 'BROADCAST_ALREADY_QUEUED';
    throw error;
  }

  await db
    .insert(broadcastState)
    .values({
      id: BROADCAST_STATE_ID,
      waitingForContent: true,
      pendingPayload: null,
      pendingJobId: null,
      pendingCompositionKey: null,
      updatedAt: Math.floor(Date.now() / 1000),
    })
    .onConflictDoUpdate({
      target: broadcastState.id,
      set: {
        waitingForContent: true,
        pendingPayload: null,
        pendingJobId: null,
        pendingCompositionKey: null,
        updatedAt: Math.floor(Date.now() / 1000),
      },
    })
    .run();
}

export async function saveBroadcastPayload(payload, compositionKey) {
  if (!isValidBroadcastPayload(payload)) {
    throw new Error('The broadcast payload is invalid or unsupported.');
  }
  if (typeof compositionKey !== 'string' || compositionKey.length === 0) {
    throw new Error('A stable broadcast composition key is required.');
  }

  const result = await db
    .update(broadcastState)
    .set({
      waitingForContent: false,
      pendingPayload: payload,
      pendingJobId: null,
      pendingCompositionKey: compositionKey,
      updatedAt: Math.floor(Date.now() / 1000),
    })
    .where(and(
      eq(broadcastState.id, BROADCAST_STATE_ID),
      eq(broadcastState.waitingForContent, true),
    ))
    .run();

  if (result.rowsAffected !== 1) {
    throw new Error('Broadcast content capture is no longer active.');
  }
}

export async function cancelBroadcast() {
  const state = await getBroadcastState();
  let job = null;
  if (state?.pendingJobId != null) {
    job = await getBroadcastJob(state.pendingJobId);
    if (!job) {
      throw new Error('The linked broadcast job could not be found; queued content was preserved.');
    }
  } else if (state?.pendingCompositionKey) {
    job = await getBroadcastJobByCompositionKey(state.pendingCompositionKey);
  }

  if (job) {
    if (job?.status === 'running') {
      throw new Error('A running broadcast job cannot be canceled from composition.');
    }
    if (job?.status === 'pending') {
      const result = await db
        .update(broadcastJobs)
        .set({
          status: 'cancelled',
          updatedAt: Math.floor(Date.now() / 1000),
        })
        .where(and(
          eq(broadcastJobs.id, job.id),
          eq(broadcastJobs.status, 'pending'),
        ))
        .run();

      if (result.rowsAffected !== 1) {
        const currentJob = await getBroadcastJob(job.id);
        if (currentJob?.status === 'running') {
          throw new Error('A running broadcast job cannot be canceled from composition.');
        }
        if (currentJob?.status !== 'cancelled') {
          throw new Error('The broadcast job changed before it could be canceled.');
        }
      }
    }
  }

  await db
    .insert(broadcastState)
    .values({
      id: BROADCAST_STATE_ID,
      waitingForContent: false,
      pendingPayload: null,
      pendingJobId: null,
      pendingCompositionKey: null,
      updatedAt: Math.floor(Date.now() / 1000),
    })
    .onConflictDoUpdate({
      target: broadcastState.id,
      set: {
        waitingForContent: false,
        pendingPayload: null,
        pendingJobId: null,
        pendingCompositionKey: null,
        updatedAt: Math.floor(Date.now() / 1000),
      },
    })
    .run();
}

export async function getBroadcastJob(jobId) {
  return db
    .select()
    .from(broadcastJobs)
    .where(eq(broadcastJobs.id, jobId))
    .get();
}

async function getBroadcastJobByCompositionKey(compositionKey) {
  return db
    .select()
    .from(broadcastJobs)
    .where(eq(broadcastJobs.compositionKey, compositionKey))
    .get();
}

async function getDeliveryRows(jobId) {
  return db
    .select({ userId: broadcastJobDeliveries.userId })
    .from(broadcastJobDeliveries)
    .where(eq(broadcastJobDeliveries.jobId, jobId))
    .all();
}

async function ensurePendingDeliveryRows(job) {
  if (!Array.isArray(job.recipientSnapshot)) {
    throw new Error('The broadcast recipient snapshot is not an array.');
  }
  const recipientIds = job.recipientSnapshot.map(normalizePositiveIntegerId);
  if (recipientIds.some((userId) => userId === null)) {
    throw new Error('The broadcast recipient snapshot contains an invalid user ID.');
  }
  if (new Set(recipientIds).size !== recipientIds.length) {
    throw new Error('The broadcast recipient snapshot contains duplicate user IDs.');
  }
  const recipientCount = normalizeNonNegativeInteger(job.recipientCount);
  if (recipientCount === null) {
    throw new Error('The broadcast recipient count is invalid.');
  }
  if (recipientCount !== recipientIds.length) {
    throw new Error('The broadcast recipient snapshot count does not match.');
  }

  const existingRows = await getDeliveryRows(job.id);
  const existingIds = new Set(existingRows.map(({ userId }) => normalizePositiveIntegerId(userId)));
  if (existingIds.has(null)) {
    throw new Error('A persisted broadcast delivery row has an invalid recipient ID.');
  }
  const missingIds = recipientIds.filter((userId) => !existingIds.has(userId));
  if (missingIds.length === 0) return;
  if (job.status !== 'pending') {
    throw new Error('A non-pending broadcast job is missing recipient progress records.');
  }

  const now = Math.floor(Date.now() / 1000);
  try {
    await db
      .insert(broadcastJobDeliveries)
      .values(missingIds.map((userId) => ({
        jobId: job.id,
        userId,
        status: 'pending',
        attemptCount: 0,
        lastAttemptAt: null,
        messageId: null,
        errorCode: null,
        errorMessage: null,
        retryAt: null,
        updatedAt: now,
      })))
      .run();
  } catch (error) {
    // A concurrent confirmation may have inserted the same composite-key rows.
    const rowsAfterFailure = await getDeliveryRows(job.id);
    const afterIds = new Set(rowsAfterFailure.map(({ userId }) => normalizePositiveIntegerId(userId)));
    if (afterIds.has(null) || recipientIds.some((userId) => !afterIds.has(userId))) {
      throw error;
    }
  }

  const finalRows = await getDeliveryRows(job.id);
  const finalIds = new Set(finalRows.map(({ userId }) => normalizePositiveIntegerId(userId)));
  if (finalIds.has(null) || recipientIds.some((userId) => !finalIds.has(userId))) {
    throw new Error('Could not persist all broadcast recipient progress records.');
  }
}

async function removeInvalidPendingRecipients(job) {
  if (!Array.isArray(job.recipientSnapshot)) {
    throw new Error('The broadcast recipient snapshot is not an array.');
  }

  const originalIds = job.recipientSnapshot.map(normalizePositiveIntegerId);
  const originalCount = normalizeNonNegativeInteger(job.recipientCount);
  if (originalCount !== job.recipientSnapshot.length) {
    throw new Error('The broadcast recipient count does not match its stored snapshot.');
  }

  const recipientIds = [...new Set(originalIds.filter((userId) => userId !== null))];
  if (recipientIds.length === originalIds.length &&
      recipientIds.every((userId, index) => userId === job.recipientSnapshot[index])) {
    return job;
  }
  if (recipientIds.length > BROADCAST_RECIPIENT_LIMIT) {
    throw new Error('The valid recipients in this broadcast exceed the recipient limit.');
  }

  const deliveryRows = await getBroadcastJobDeliveryRows(job.id);
  if (deliveryRows.some((row) => row.status !== 'pending' || row.attemptCount !== 0)) {
    throw new Error('Invalid recipients cannot be removed because this job already has delivery attempts.');
  }

  await db
    .delete(broadcastJobDeliveries)
    .where(eq(broadcastJobDeliveries.jobId, job.id))
    .run();

  const updated = await db
    .update(broadcastJobs)
    .set({
      recipientSnapshot: recipientIds,
      recipientCount: recipientIds.length,
      updatedAt: Math.floor(Date.now() / 1000),
    })
    .where(and(
      eq(broadcastJobs.id, job.id),
      eq(broadcastJobs.status, 'pending'),
    ))
    .run();
  if (updated.rowsAffected !== 1) {
    throw new Error('Could not update the pending broadcast snapshot after filtering invalid recipients.');
  }

  const updatedJob = await getBroadcastJob(job.id);
  return {
    ...updatedJob,
    excludedRecipientCount: originalIds.length - recipientIds.length,
  };
}

export async function prepareBroadcastJob() {
  let state = await getBroadcastState();
  if (!state?.pendingPayload) {
    throw new Error('No broadcast content is queued.');
  }
  if (!isValidBroadcastPayload(state.pendingPayload)) {
    throw new Error('The queued broadcast payload is invalid or unsupported.');
  }
  if (typeof state.pendingCompositionKey !== 'string' || state.pendingCompositionKey.length === 0) {
    if (state.waitingForContent) {
      throw new Error('Broadcast content capture is still active.');
    }

    const compositionKey = `legacy:${state.id}:${state.updatedAt}:${Date.now()}`;
    const adopted = await db
      .update(broadcastState)
      .set({
        pendingCompositionKey: compositionKey,
        updatedAt: Math.floor(Date.now() / 1000),
      })
      .where(and(
        eq(broadcastState.id, BROADCAST_STATE_ID),
        eq(broadcastState.waitingForContent, false),
        eq(broadcastState.updatedAt, state.updatedAt),
        isNull(broadcastState.pendingCompositionKey),
      ))
      .run();

    if (adopted.rowsAffected !== 1) {
      const currentState = await getBroadcastState();
      if (
        !currentState ||
        !isValidBroadcastPayload(currentState.pendingPayload) ||
        JSON.stringify(currentState.pendingPayload) !== JSON.stringify(state.pendingPayload) ||
        typeof currentState.pendingCompositionKey !== 'string' ||
        currentState.pendingCompositionKey.length === 0
      ) {
        throw new Error('Could not safely adopt the legacy broadcast payload; queued content was preserved.');
      }
      state = currentState;
    } else {
      state = { ...state, pendingCompositionKey: compositionKey };
    }
  }

  let job = null;
  if (state.pendingJobId != null) {
    const linkedJob = await getBroadcastJob(state.pendingJobId);
    if (linkedJob?.compositionKey === state.pendingCompositionKey) {
      job = linkedJob;
    }
  }
  if (!job) job = await getBroadcastJobByCompositionKey(state.pendingCompositionKey);

  if (!job) {
    const recipients = await db
      .select({ userId: users.tgId })
      .from(users)
      .where(gt(users.tgId, 0))
      .orderBy(asc(users.tgId))
      .limit(BROADCAST_RECIPIENT_LIMIT + 1)
      .all();
    if (recipients.length > BROADCAST_RECIPIENT_LIMIT) {
      const error = new Error(
        `Recipient snapshot exceeds the ${BROADCAST_RECIPIENT_LIMIT}-recipient confirmation limit.`,
      );
      error.code = 'BROADCAST_RECIPIENT_LIMIT';
      throw error;
    }
    const now = Math.floor(Date.now() / 1000);

    await db
      .insert(broadcastJobs)
      .values({
        compositionKey: state.pendingCompositionKey,
        payload: state.pendingPayload,
        status: 'pending',
        recipientSnapshot: recipients.map(({ userId }) => userId),
        recipientCount: recipients.length,
        snapshotAt: now,
        createdAt: now,
        updatedAt: now,
        startedAt: null,
        completedAt: null,
      })
      .onConflictDoNothing({ target: broadcastJobs.compositionKey })
      .run();

    job = await getBroadcastJobByCompositionKey(state.pendingCompositionKey);
  }

  if (!job || !isValidBroadcastPayload(job.payload)) {
    throw new Error('Could not create or verify the pending broadcast job.');
  }
  if (JSON.stringify(job.payload) !== JSON.stringify(state.pendingPayload)) {
    throw new Error('The existing job payload does not match the queued composition.');
  }

  job = await removeInvalidPendingRecipients(job);
  await ensurePendingDeliveryRows(job);

  // The unique composition key deduplicates job rows. This is not an atomic
  // delivery claim; the SDK documents no transaction or concurrency guarantee.
  if (samePositiveIntegerId(state.pendingJobId, job.id)) return job;

  const linked = await db
    .update(broadcastState)
    .set({ pendingJobId: job.id, updatedAt: Math.floor(Date.now() / 1000) })
    .where(and(
      eq(broadcastState.id, BROADCAST_STATE_ID),
      eq(broadcastState.pendingCompositionKey, state.pendingCompositionKey),
      eq(broadcastState.waitingForContent, false),
    ))
    .run();

  if (linked.rowsAffected !== 1) {
    const currentState = await getBroadcastState();
    if (
      currentState?.pendingCompositionKey !== state.pendingCompositionKey ||
      !samePositiveIntegerId(currentState.pendingJobId, job.id)
    ) {
      throw new Error('The job was persisted but could not be linked to the queued broadcast. Confirm again to reconcile it.');
    }
  }

  return job;
}

export async function getBroadcastJobDeliveryCounts(jobId) {
  const job = await getBroadcastJob(jobId);
  const rows = await getBroadcastJobDeliveryRows(jobId);
  const recorded = rows.length;
  const succeeded = rows.filter(({ status }) => status === 'succeeded').length;
  const failed = rows.filter(({ status }) => status === 'failed').length;
  const unknown = rows.filter(({ status }) => status === 'unknown').length;
  const pending = rows.filter(({ status }) => status === 'pending').length;
  const sending = rows.filter(({ status }) => status === 'sending').length;
  const rateLimitedRows = rows.filter(
    ({ status, errorCode, retryAt }) => status === 'failed' &&
      errorCode === '429' &&
      Number.isSafeInteger(retryAt),
  );

  return {
    recorded,
    succeeded,
    failed,
    unknown,
    pending,
    sending,
    missing: Math.max(0, (job?.recipientCount ?? 0) - recorded),
    rateLimited: rateLimitedRows.length,
    retryAt: rateLimitedRows.reduce(
      (latest, { retryAt }) => Math.max(latest, retryAt),
      0,
    ),
  };
}

export function formatBroadcastJobStatus(job, deliveryCounts) {
  const preview = formatBroadcastPreview(job.payload, job.recipientCount);
  const pendingLabel = job.status === 'cancelled' || job.status === 'pending'
    ? 'Not attempted'
    : 'Pending';
  return [
    `📣 Broadcast #${job.id}`,
    '',
    `• Status: ${job.status}`,
    `• Recipients: ${job.recipientCount}`,
    `• Records: ${deliveryCounts.recorded}/${job.recipientCount}`,
    `• ${pendingLabel}: ${deliveryCounts.pending}`,
    `• Sending: ${deliveryCounts.sending ?? 0}`,
    `• Sent: ${deliveryCounts.succeeded}`,
    `• Failed: ${deliveryCounts.failed}`,
    `• Unknown: ${deliveryCounts.unknown}`,
    `• Missing records: ${deliveryCounts.missing ?? 0}`,
    job.excludedRecipientCount > 0
      ? `• Excluded (invalid/duplicate): ${job.excludedRecipientCount}`
      : '',
    deliveryCounts.rateLimited > 0
      ? `• Rate limited: ${deliveryCounts.rateLimited} · retry after ${new Date(deliveryCounts.retryAt * 1000).toISOString()}`
      : '',
    '',
    preview,
    '',
    job.status === 'pending'
      ? 'Nothing sent yet. Tap Send to deliver.'
      : job.status === 'running'
        ? 'Sending now. Do not start another send.'
        : '',
  ].filter(Boolean).join('\n');
}

export function createBroadcastJobKeyboard(job, deliveryCounts) {
  const rows = [];
  const canSend = deliveryCounts.pending > 0 ||
    deliveryCounts.rateLimited > 0 ||
    job.recipientCount === 0;
  if (
    ['pending', 'incomplete'].includes(job.status) &&
    canSend &&
    deliveryCounts.sending === 0 &&
    deliveryCounts.missing === 0 &&
    deliveryCounts.retryAt <= Math.floor(Date.now() / 1000)
  ) {
    rows.push([{
      text: 'Send',
      callback_data: `admin:send_broadcast:${job.id}`,
    }]);
  }
  if (['pending', 'incomplete'].includes(job.status)) {
    rows.push([{ text: 'Cancel Broadcast', callback_data: 'admin:cancel_broadcast' }]);
  }
  rows.push([{ text: 'Admin Panel', callback_data: 'admin:panel' }]);
  return { inline_keyboard: rows };
}

function safeBroadcastErrorMessage(error) {
  const details = error?.description ?? error?.message ?? String(error);
  return String(details)
    .replace(/\b(?:bot)?\d{5,}:[A-Za-z0-9_-]{20,}\b/gi, '[redacted]')
    .slice(0, 1000);
}

function logBroadcastError(message, error) {
  console.error(message, {
    name: error?.name,
    code: error?.code,
    method: error?.method,
    message: safeBroadcastErrorMessage(error),
  });
}

async function getBroadcastJobDeliveryRows(jobId) {
  return db
    .select()
    .from(broadcastJobDeliveries)
    .where(eq(broadcastJobDeliveries.jobId, jobId))
    .all();
}

function validateDeliverySnapshot(job, rows) {
  if (!Array.isArray(job.recipientSnapshot)) {
    throw new Error('The persisted broadcast recipient snapshot is not an array.');
  }
  const recipientIds = job.recipientSnapshot.map(normalizePositiveIntegerId);
  if (recipientIds.length > BROADCAST_RECIPIENT_LIMIT) {
    throw new Error('The persisted broadcast recipient snapshot exceeds the recipient limit.');
  }
  if (recipientIds.some((userId) => userId === null)) {
    throw new Error('The persisted broadcast recipient snapshot contains an invalid user ID.');
  }
  if (new Set(recipientIds).size !== recipientIds.length) {
    throw new Error('The persisted broadcast recipient snapshot contains duplicate user IDs.');
  }
  const recipientCount = normalizeNonNegativeInteger(job.recipientCount);
  if (recipientCount === null) {
    throw new Error('The persisted broadcast recipient count is invalid.');
  }
  if (recipientCount !== recipientIds.length) {
    throw new Error('The persisted broadcast recipient count does not match the snapshot.');
  }

  if (rows.length !== recipientCount) {
    throw new Error('The broadcast job is not fully initialized; no messages were sent.');
  }

  const snapshotIds = new Set(recipientIds);
  const recordedIds = new Set();
  const normalizedRows = rows.map((row) => ({
    ...row,
    userId: normalizePositiveIntegerId(row.userId),
  }));
  for (const row of normalizedRows) {
    if (row.userId === null || !snapshotIds.has(row.userId) ||
      recordedIds.has(row.userId) || ![
      'pending',
      'sending',
      'succeeded',
      'failed',
      'unknown',
    ].includes(row.status)) {
      throw new Error('The broadcast recipient records do not match the persisted snapshot.');
    }
    recordedIds.add(row.userId);
  }
  if (recordedIds.size !== snapshotIds.size) {
    throw new Error('The broadcast recipient records do not fully cover the persisted snapshot.');
  }

  return { recipientIds, rows: normalizedRows };
}

export async function claimBroadcastJobForDelivery(jobId) {
  const job = await getBroadcastJob(jobId);
  if (!job) throw new Error('The broadcast job does not exist.');
  if (!isValidBroadcastPayload(job.payload)) {
    throw new Error('The persisted broadcast payload is invalid; no messages were sent.');
  }
  if (
    (job.payload.kind === 'text' &&
      (job.payload.text.length < 1 || job.payload.text.length > 4096)) ||
    (job.payload.kind !== 'text' &&
      job.payload.kind !== 'sticker' &&
      (job.payload.caption?.length ?? 0) > 1024)
  ) {
    throw new Error('The persisted broadcast text or caption exceeds Telegram limits; no messages were sent.');
  }
  if (!['pending', 'incomplete'].includes(job.status)) {
    throw new Error(`The broadcast job cannot be sent while its status is "${job.status}".`);
  }

  const state = await getBroadcastState();
  if (!state || state.waitingForContent !== false) {
    throw new Error('Broadcast composition is not ready for delivery; no messages were sent.');
  }
  if (!samePositiveIntegerId(state.pendingJobId, job.id)) {
    throw new Error('The queued composition is not linked to this broadcast job; no messages were sent.');
  }
  if (
    state.pendingCompositionKey !== job.compositionKey ||
    JSON.stringify(state.pendingPayload) !== JSON.stringify(job.payload)
  ) {
    throw new Error('The queued composition does not match this broadcast job; no messages were sent.');
  }

  const rows = await getBroadcastJobDeliveryRows(job.id);
  validateDeliverySnapshot(job, rows);
  if (rows.some(({ status }) => status === 'sending')) {
    throw new Error('A recipient has an unresolved in-progress attempt; no messages were sent.');
  }
  const retryAt = rows.reduce((latest, row) => (
    row.status === 'failed' && row.errorCode === '429' && Number.isSafeInteger(row.retryAt)
      ? Math.max(latest, row.retryAt)
      : latest
  ), 0);
  if (retryAt > Math.floor(Date.now() / 1000)) {
    throw new Error('Telegram rate limiting requires waiting until the persisted retry time.');
  }
  const hasPending = rows.some(({ status }) => status === 'pending');
  const hasRetryableRateLimit = rows.some(({ status, errorCode, retryAt: rowRetryAt }) => (
    status === 'failed' &&
    errorCode === '429' &&
    Number.isSafeInteger(rowRetryAt) &&
    rowRetryAt <= Math.floor(Date.now() / 1000)
  ));
  if (!hasPending && !hasRetryableRateLimit && job.recipientCount !== 0) {
    throw new Error('The broadcast job has no unattempted recipients.');
  }

  const now = Math.floor(Date.now() / 1000);
  // Conditional writes help reject duplicate callbacks; hosted cross-invocation atomicity is undocumented.
  const result = await db
    .update(broadcastJobs)
    .set({
      status: 'running',
      startedAt: job.startedAt ?? now,
      updatedAt: now,
    })
    .where(and(
      eq(broadcastJobs.id, job.id),
      eq(broadcastJobs.status, job.status),
    ))
    .run();

  if (result.rowsAffected !== 1) {
    return { job: await getBroadcastJob(job.id), claimed: false };
  }

  return { job: { ...job, status: 'running', startedAt: job.startedAt ?? now }, claimed: true };
}

async function sendBroadcastToRecipient(payload, userId) {
  if (payload.kind === 'text') {
    const includePrefix = payload.text.length + TEXT_BROADCAST_PREFIX.length <= 4096;
    const text = includePrefix ? `${TEXT_BROADCAST_PREFIX}${payload.text}` : payload.text;
    const params = { chat_id: userId, text };
    if (Array.isArray(payload.entities) && payload.entities.length > 0) {
      params.entities = includePrefix
        ? payload.entities.map((entity) => ({
          ...entity,
          offset: entity.offset + TEXT_BROADCAST_PREFIX.length,
        }))
        : payload.entities;
    }
    return api.sendMessage(params);
  }

  const mediaMethods = {
    photo: ['sendPhoto', 'photo'],
    video: ['sendVideo', 'video'],
    document: ['sendDocument', 'document'],
    voice: ['sendVoice', 'voice'],
    sticker: ['sendSticker', 'sticker'],
  };
  const [method, field] = mediaMethods[payload.kind];
  const params = { chat_id: userId, [field]: payload.file_id };
  if (payload.kind !== 'sticker' && payload.caption) params.caption = payload.caption;
  if (
    payload.kind !== 'sticker' &&
    Array.isArray(payload.caption_entities) &&
    payload.caption_entities.length > 0
  ) {
    params.caption_entities = payload.caption_entities;
  }
  return api[method](params);
}

async function updateDeliveryOutcome(jobId, userId, outcome) {
  const result = await db
    .update(broadcastJobDeliveries)
    .set({
      status: outcome.status,
      messageId: outcome.messageId ?? null,
      errorCode: outcome.errorCode ?? null,
      errorMessage: outcome.errorMessage ?? null,
      retryAt: outcome.retryAt ?? null,
      updatedAt: Math.floor(Date.now() / 1000),
    })
    .where(and(
      eq(broadcastJobDeliveries.jobId, jobId),
      eq(broadcastJobDeliveries.userId, userId),
      eq(broadcastJobDeliveries.status, 'sending'),
    ))
    .run();
  if (result.rowsAffected !== 1) {
    throw new Error(`Could not persist the delivery outcome for recipient ${userId}.`);
  }
}

async function markSendingDeliveryUnknown(jobId, userId, error) {
  try {
    await updateDeliveryOutcome(jobId, userId, {
      status: 'unknown',
      errorCode: error?.code == null ? null : String(error.code),
      errorMessage: safeBroadcastErrorMessage(error),
    });
  } catch (persistError) {
    logBroadcastError('Could not persist an unknown broadcast delivery outcome:', persistError);
  }
}

async function clearCompletedBroadcastComposition(job) {
  const result = await db
    .update(broadcastState)
    .set({
      waitingForContent: false,
      pendingPayload: null,
      pendingJobId: null,
      pendingCompositionKey: null,
      updatedAt: Math.floor(Date.now() / 1000),
    })
    .where(and(
      eq(broadcastState.id, BROADCAST_STATE_ID),
      eq(broadcastState.pendingJobId, job.id),
      eq(broadcastState.pendingCompositionKey, job.compositionKey),
    ))
    .run();
  if (result.rowsAffected !== 1) {
    const currentState = await getBroadcastState();
    if (
      currentState?.pendingPayload != null ||
      currentState?.pendingJobId != null ||
      currentState?.pendingCompositionKey != null
    ) {
      throw new Error('The completed broadcast composition could not be cleared.');
    }
  }
}

export async function processBroadcastJob(jobId) {
  let processingError = null;
  const job = await getBroadcastJob(jobId);
  if (!job || job.status !== 'running') {
    throw new Error('The broadcast job is not in the running state.');
  }

  try {
    const rows = await getBroadcastJobDeliveryRows(job.id);
    const snapshot = validateDeliverySnapshot(job, rows);
    const deliveryByUserId = new Map(snapshot.rows.map((row) => [row.userId, row]));

    for (const userId of snapshot.recipientIds) {
      const row = deliveryByUserId.get(userId);
      if (!row) {
        throw new Error('The broadcast recipient records changed during delivery.');
      }
      const retryingRateLimit = row.status === 'failed' &&
        row.errorCode === '429' &&
        Number.isSafeInteger(row.retryAt) &&
        row.retryAt <= Math.floor(Date.now() / 1000);
      if (row.status !== 'pending' && !retryingRateLimit) continue;

      const now = Math.floor(Date.now() / 1000);
      // Persist the attempt first so an interrupted or ambiguous send is never replayed as pending.
      const claimed = await db
        .update(broadcastJobDeliveries)
        .set({
          status: 'sending',
          attemptCount: row.attemptCount + 1,
          lastAttemptAt: now,
          errorCode: null,
          errorMessage: null,
          retryAt: null,
          updatedAt: now,
        })
        .where(and(
          eq(broadcastJobDeliveries.jobId, job.id),
          eq(broadcastJobDeliveries.userId, row.userId),
          eq(broadcastJobDeliveries.status, row.status),
        ))
        .run();
      if (claimed.rowsAffected !== 1) continue;

      let outcome;
      try {
        const sentMessage = await sendBroadcastToRecipient(job.payload, row.userId);
        outcome = {
          status: 'succeeded',
          messageId: Number.isSafeInteger(sentMessage?.message_id) && sentMessage.message_id > 0
            ? sentMessage.message_id
            : null,
        };
      } catch (error) {
        logBroadcastError(`Broadcast delivery failed for recipient ${row.userId}:`, error);
        const isBotApiError = error instanceof BotApiError;
        const retryAfter = Number(error?.parameters?.retry_after);
        outcome = {
          status: isBotApiError ? 'failed' : 'unknown',
          errorCode: error?.code == null ? null : String(error.code),
          errorMessage: safeBroadcastErrorMessage(error),
          retryAt: isBotApiError && Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.floor(Date.now() / 1000) + Math.ceil(retryAfter)
            : null,
        };
      }

      try {
        await updateDeliveryOutcome(job.id, row.userId, outcome);
      } catch (error) {
        await markSendingDeliveryUnknown(job.id, row.userId, error);
        processingError = error;
        break;
      }

      if (outcome.status === 'failed' && outcome.errorCode === '429') break;
    }
  } catch (error) {
    processingError = error;
    logBroadcastError('Broadcast delivery stopped before all recipients were processed:', error);
  }

  let deliveryCounts;
  try {
    deliveryCounts = await getBroadcastJobDeliveryCounts(job.id);
  } catch (error) {
    logBroadcastError('Could not read persisted broadcast delivery counts:', error);
    try {
      await db
        .update(broadcastJobs)
        .set({ status: 'incomplete', updatedAt: Math.floor(Date.now() / 1000) })
        .where(and(
          eq(broadcastJobs.id, job.id),
          eq(broadcastJobs.status, 'running'),
        ))
        .run();
    } catch (statusError) {
      logBroadcastError('Could not mark the broadcast job incomplete:', statusError);
    }
    throw new Error('Delivery stopped, but persisted recipient counts could not be read.');
  }

  const hasUnresolved = deliveryCounts.pending > 0 ||
    deliveryCounts.sending > 0 ||
    deliveryCounts.unknown > 0 ||
    deliveryCounts.missing > 0 ||
    deliveryCounts.rateLimited > 0;
  const finalStatus = hasUnresolved || processingError ? 'incomplete' : 'completed';
  const finalized = await db
    .update(broadcastJobs)
    .set({
      status: finalStatus,
      updatedAt: Math.floor(Date.now() / 1000),
      completedAt: finalStatus === 'completed' ? Math.floor(Date.now() / 1000) : null,
    })
    .where(and(
      eq(broadcastJobs.id, job.id),
      eq(broadcastJobs.status, 'running'),
    ))
    .run();
  if (finalized.rowsAffected !== 1) {
    throw new Error('Could not persist the final broadcast job status.');
  }

  let finalJob = await getBroadcastJob(job.id);
  deliveryCounts = await getBroadcastJobDeliveryCounts(job.id);
  if (finalJob.status === 'completed') {
    try {
      await clearCompletedBroadcastComposition(finalJob);
    } catch (error) {
      logBroadcastError('The broadcast completed, but its composition state was not cleared:', error);
    }
    finalJob = await getBroadcastJob(job.id);
  }

  return { job: finalJob, deliveryCounts, processingError };
}

export function extractBroadcastPayload(message) {
  if (typeof message.text === 'string') {
    return {
      kind: 'text',
      text: message.text,
      ...(Array.isArray(message.entities) ? { entities: message.entities } : {}),
    };
  }
  if (
    Array.isArray(message.photo) &&
    message.photo.length > 0 &&
    message.photo[message.photo.length - 1]?.file_id
  ) {
    return {
      kind: 'photo',
      file_id: message.photo[message.photo.length - 1].file_id,
      caption: message.caption ?? '',
      ...(Array.isArray(message.caption_entities)
        ? { caption_entities: message.caption_entities }
        : {}),
    };
  }
  if (message.video?.file_id) {
    return {
      kind: 'video',
      file_id: message.video.file_id,
      caption: message.caption ?? '',
      ...(Array.isArray(message.caption_entities)
        ? { caption_entities: message.caption_entities }
        : {}),
    };
  }
  if (message.document?.file_id) {
    return {
      kind: 'document',
      file_id: message.document.file_id,
      caption: message.caption ?? '',
      ...(Array.isArray(message.caption_entities)
        ? { caption_entities: message.caption_entities }
        : {}),
    };
  }
  if (message.voice?.file_id) {
    return {
      kind: 'voice',
      file_id: message.voice.file_id,
      caption: message.caption ?? '',
      ...(Array.isArray(message.caption_entities)
        ? { caption_entities: message.caption_entities }
        : {}),
    };
  }
  if (message.sticker?.file_id) {
    return { kind: 'sticker', file_id: message.sticker.file_id };
  }
  return null;
}

function isValidMessageEntities(entities) {
  return entities === undefined || (
    Array.isArray(entities) &&
    entities.every((entity) => entity &&
      typeof entity === 'object' &&
      typeof entity.type === 'string' &&
      Number.isSafeInteger(entity.offset) &&
      entity.offset >= 0 &&
      Number.isSafeInteger(entity.length) &&
      entity.length > 0)
  );
}

export function isValidBroadcastPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (payload.kind === 'text') {
    return typeof payload.text === 'string' &&
      isValidMessageEntities(payload.entities);
  }
  if (!['photo', 'video', 'document', 'voice', 'sticker'].includes(payload.kind)) return false;
  if (typeof payload.file_id !== 'string' || payload.file_id.length === 0) return false;
  if (payload.kind === 'sticker') return true;
  return (payload.caption === undefined || typeof payload.caption === 'string') &&
    isValidMessageEntities(payload.caption_entities);
}

function truncatePreview(value, maxLength = 3000) {
  const characters = [...value];
  return characters.length <= maxLength
    ? value
    : `${characters.slice(0, maxLength).join('')}\n[Preview truncated]`;
}

export function formatBroadcastPreview(payload, recipientCount) {
  if (!isValidBroadcastPayload(payload)) {
    throw new Error('Pending broadcast payload is malformed or unsupported.');
  }

  let content;
  if (payload.kind === 'text') {
    content = `• Type: text\n\n${truncatePreview(payload.text)}`;
  } else {
    const labels = {
      photo: 'Photo',
      video: 'Video',
      document: 'Document',
      voice: 'Voice message',
      sticker: 'Sticker',
    };
    const caption = payload.caption ? `\n• Caption: ${truncatePreview(payload.caption, 2000)}` : '';
    content = `• Type: ${labels[payload.kind]}${caption}\n• Media is kept for delivery, not shown here`;
  }

  const recipients = Number.isSafeInteger(recipientCount) && recipientCount >= 0
    ? String(recipientCount)
    : 'Unavailable';

  return `Preview\n• Recipients: ${recipients}\n${content}`;
}

export async function getRegisteredRecipientCount() {
  return db.$count(users, gt(users.tgId, 0));
}
