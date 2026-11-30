import type {
  AdapterExecutionContext,
  AdapterExecutionResult,
} from '@paperclipai/adapter-utils';
// normalizePaperclipWakePayload / renderPaperclipWakePrompt live in the
// server-utils subpath, not the package root — the root index.d.ts does not
// re-export them (verified against the published dist).
import { normalizePaperclipWakePayload, selectPaperclipPromptSections } from '@paperclipai/adapter-utils/server-utils';
import {
  cancelTask,
  exchangeToken,
  getTask,
  isA2AErrorCode,
  SchemaBounceRequestError,
  sendMessage,
  streamTask,
} from './client.js';
import { parseConfig } from './config.js';
import {
  A2A_ERROR_CODE_CONTEXT_BUSY,
  A2A_ERROR_CODE_CONVERSATION_UNAVAILABLE,
  knownA2AContinuity,
  TERMINAL_STATES,
  type A2AStreamEvent,
  type A2ATask,
  type TaskState,
} from './wire.js';

const LOG_PREFIX = '[schemabounce] ';

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

// taskIdentity reads the wake payload at ctx.context.paperclipWake (the
// current Paperclip contract; adapter-utils' own prompt helpers read the same
// key) through the SDK's normalizePaperclipWakePayload. It returns null for a
// context with no recognizable wake shape, so every field has a fallback.
function taskIdentity(ctx: AdapterExecutionContext) {
  const wake = normalizePaperclipWakePayload(ctx.context?.paperclipWake);
  const taskId =
    stringValue(wake?.issue?.id ?? undefined) ??
    stringValue(ctx.runtime.taskKey ?? undefined) ??
    ctx.runId;
  return {
    taskId,
    wakeReason: stringValue(wake?.reason ?? undefined),
    commentId: stringValue(wake?.latestCommentId ?? undefined),
  };
}

// buildPrompt defers to the SDK's selectPaperclipPromptSections for the
// task brief and wake narrative (issue, comments, recovery, plan review). It
// reads ctx.context.paperclipWake and the server-rendered task markdown, so
// the adapter does not re-derive Paperclip's prompt policy. A resumed
// A2A conversation gets the compact form. This adapter only prepends the
// SchemaBounce identity header.
function buildPrompt(ctx: AdapterExecutionContext, resumedSession: boolean): string {
  const { taskContextNote, wakePrompt } = selectPaperclipPromptSections(ctx.context, { resumedSession });
  const header = [
    `You are ${ctx.agent.name}, a SchemaBounce hosted agent working for a Paperclip-managed company.`,
    '',
    `Paperclip company ID: ${ctx.agent.companyId}`,
    `Paperclip agent ID: ${ctx.agent.id}`,
    `Paperclip run ID: ${ctx.runId}`,
    '',
    'Use the Paperclip MCP connection to check out work and update its status. Do not expose credentials in output.',
  ].join('\n');
  return [header, taskContextNote, wakePrompt].filter(section => section && section.trim()).join('\n\n');
}

// createRunSignal combines this adapter's own config.timeoutSec with the
// run-scoped operator cancellation Paperclip passes as ctx.signal.
function createRunSignal(timeoutSec: number, external?: AbortSignal) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('SchemaBounce worker timed out'));
  }, timeoutSec * 1000);
  const onExternal = () => controller.abort(external?.reason ?? new Error('Run cancelled by Paperclip'));
  if (external?.aborted) onExternal();
  else external?.addEventListener('abort', onExternal, { once: true });
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cancelled: () => Boolean(external?.aborted) && !timedOut,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', onExternal);
    },
  };
}

function isArtifactEvent(event: A2AStreamEvent): event is A2AStreamEvent & { artifact: NonNullable<A2ATask['artifacts']>[number] } {
  return 'artifact' in event;
}

// core-api streams the agent's reply as "response" artifacts and every tool
// result as its own "tool:<name>" artifact. Tool output belongs in the
// transcript (onLog), never in the summary Paperclip shows as the run's reply.
function replyText(artifact: NonNullable<A2ATask['artifacts']>[number]): string[] {
  if (artifact.name?.startsWith('tool:')) return [];
  return artifact.parts.flatMap(part => (part.text?.text ? [part.text.text] : []));
}

function eventText(event: A2AStreamEvent): string[] {
  if (!isArtifactEvent(event)) return [];
  return replyText(event.artifact);
}

async function delay(ms: number, signal: AbortSignal) {
  await new Promise<void>((resolve, reject) => {
    const finish = () => {
      signal.removeEventListener('abort', abort);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('Aborted'));
    };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

async function waitForTerminalTask(
  ctx: AdapterExecutionContext,
  config: ReturnType<typeof parseConfig>,
  token: string,
  initialTask: A2ATask,
  signal: AbortSignal
): Promise<{ task: A2ATask; streamedText: string[] }> {
  let finalState: TaskState | undefined;
  const streamedText: string[] = [];
  // Deltas of one reply segment share an artifact index; core-api bumps the
  // index after each tool result, so a new index starts a new paragraph.
  let replyIndex: number | undefined;
  const onEvent = async (event: A2AStreamEvent) => {
    await ctx.onLog('stdout', `${LOG_PREFIX}${JSON.stringify(event)}\n`);
    const text = eventText(event);
    if (text.length > 0 && isArtifactEvent(event)) {
      if (replyIndex !== undefined && event.artifact.index !== replyIndex) streamedText.push('\n\n');
      replyIndex = event.artifact.index;
    }
    streamedText.push(...text);
    if ('status' in event && (event.final || TERMINAL_STATES.has(event.status.state))) {
      finalState = event.status.state;
    }
  };

  await streamTask(config, token, initialTask.id, onEvent, signal);
  let task = await getTask(config, token, initialTask.id, signal);
  while (!finalState && !TERMINAL_STATES.has(task.status.state)) {
    await delay(1000, signal);
    task = await getTask(config, token, initialTask.id, signal);
  }
  return { task, streamedText };
}

// logContinuity writes the A2A continuity signal (see knownA2AContinuity in
// wire.ts) to Paperclip's run log. It never touches the returned
// AdapterExecutionResult — no result field exists for this, and the sole
// consequence of "none" (no memory this turn) is informational, not a
// reason to fail the heartbeat or drop the stored contextId.
async function logContinuity(
  ctx: AdapterExecutionContext,
  dispatchTask: A2ATask,
  sentStoredContextId: string | undefined
): Promise<void> {
  const raw = dispatchTask.metadata?.continuity;
  if (typeof raw !== 'string' || !raw.trim()) return; // absent — older server, or the contextId Contract wasn't in play.

  await ctx.onLog(
    'stdout',
    `${LOG_PREFIX}${JSON.stringify({ kind: 'continuity', value: raw, taskId: dispatchTask.id, contextId: dispatchTask.contextId })}\n`
  );

  const known = knownA2AContinuity(raw);
  if (known === 'none' && sentStoredContextId) {
    await ctx.onLog(
      'stdout',
      `${LOG_PREFIX}This turn ran without memory of earlier turns in this conversation, even though a prior context (${sentStoredContextId}) was sent. The agent started fresh; this is informational, not an error, and the stored context continues to the next heartbeat.\n`
    );
  }
}

function resultForTask(task: A2ATask, streamedText: string[]): AdapterExecutionResult {
  const usage = task.metadata?.usage;
  const completed = task.status.state === 'TASK_STATE_COMPLETED';
  const costUsd =
    usage?.reconciliationState === 'reconciled'
      ? usage.reconciledCostUsd
      : usage?.estimatedCostUsd;
  const summary =
    streamedText.join('').trim() ||
    task.artifacts
      ?.flatMap(replyText)
      .join('\n')
      .trim() ||
    task.status.message ||
    `SchemaBounce task ${task.status.state.toLowerCase()}`;

  // A2A inputTokens excludes cache reads and cache writes (the ledger sums
  // input + output + cacheRead + cacheWrite). Paperclip's inputTokens is
  // uncached input PLUS cache writes, and cacheWriteTokens a subset of it.
  const cacheWrite = usage?.cacheWriteTokens ?? 0;
  const costStatus: AdapterExecutionResult['costStatus'] =
    costUsd === undefined || costUsd === null
      ? 'unpriced'
      : usage?.reconciliationState === 'reconciled'
        ? 'reported'
        : 'estimated';

  return {
    exitCode: completed ? 0 : 1,
    signal: null,
    timedOut: false,
    ...(completed
      ? {}
      : {
          errorCode: 'schemabounce_task_failed',
          errorMessage: task.status.message ?? `SchemaBounce task ended in ${task.status.state}`,
        }),
    usage: usage
      ? {
          inputTokens: usage.inputTokens + cacheWrite,
          outputTokens: usage.outputTokens,
          cachedInputTokens: usage.cacheReadTokens,
          ...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
        }
      : undefined,
    usageBasis: 'per_run',
    sessionParams: { a2aContextId: task.contextId },
    sessionDisplayId: task.contextId,
    provider: usage?.provider,
    biller: 'schemabounce',
    model: usage?.modelId,
    billingType: 'credits',
    costUsd,
    costStatus,
    summary,
    resultJson: {
      schemaBounceTaskId: task.id,
      a2aContextId: task.contextId,
      state: task.status.state,
    },
  };
}

// priorContextId is the a2aContextId this run already had stored (from
// ctx.runtime.sessionParams) before this call started. -32010/-32011 both
// come from message/send's conversation row-claim (core-api
// docs/A2A_PROTOCOL_SPECIFICATION.md §15 "contextId Contract") failing
// BEFORE the server dispatches a new turn — the conversation itself, and the
// contextId that names it, are untouched. Dropping the stored contextId here
// would start a brand-new conversation on the next heartbeat for no reason;
// keeping it lets the next heartbeat resume exactly where this one left off.
function failureResult(error: unknown, timedOut: boolean, priorContextId?: string): AdapterExecutionResult {
  const message = error instanceof Error ? error.message : String(error);
  const busy = isA2AErrorCode(error, A2A_ERROR_CODE_CONTEXT_BUSY);
  const unavailable = isA2AErrorCode(error, A2A_ERROR_CODE_CONVERSATION_UNAVAILABLE);

  return {
    exitCode: 1,
    signal: null,
    timedOut,
    errorCode:
      error instanceof SchemaBounceRequestError ? error.code : timedOut ? 'timeout' : 'schemabounce_error',
    errorMessage: busy
      ? `The agent is still working on the previous turn in this conversation, so this heartbeat did not start a new one. It will pick up on the next heartbeat. (${message})`
      : message,
    errorFamily:
      error instanceof SchemaBounceRequestError && (error.status === 429 || (error.status ?? 0) >= 500)
        ? 'transient_upstream'
        : null,
    ...((busy || unavailable) && priorContextId
      ? { sessionParams: { a2aContextId: priorContextId }, sessionDisplayId: priorContextId }
      : {}),
  };
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  let config: ReturnType<typeof parseConfig>;
  try {
    config = parseConfig(ctx.config);
  } catch (error) {
    return failureResult(error, false);
  }

  const runSignal = createRunSignal(config.timeoutSec, ctx.signal);
  // Read before the try block so it is still available in the catch below —
  // it names the conversation this run is (or would be) part of, and a
  // context-busy/conversation-unavailable failure needs to report it back
  // unchanged (see failureResult).
  const sessionContextId = stringValue(ctx.runtime.sessionParams?.a2aContextId);
  let token: string | undefined;
  let task: A2ATask | undefined;
  try {
    await ctx.onMeta?.({
      adapterType: 'schemabounce',
      command: 'SchemaBounce Hosted Agent Worker',
      commandNotes: ['OAuth client credentials', 'A2A message/send', 'A2A task SSE'],
      context: {
        workspaceId: config.workspaceId,
        agentId: config.agentId,
        paperclipRunId: ctx.runId,
      },
    });

    token = await exchangeToken(config, runSignal.signal);
    // Opt in to signal-based cancellation, then mark the dispatch boundary.
    await ctx.onCancellationReady?.();
    ctx.onDispatch?.();
    const identity = taskIdentity(ctx);
    task = await sendMessage(
      config,
      token,
      {
        prompt: buildPrompt(ctx, Boolean(sessionContextId)),
        paperclipTaskId: identity.taskId,
        contextId: sessionContextId,
        wakeReason: identity.wakeReason,
        commentId: identity.commentId,
        paperclipRunId: ctx.runId,
      },
      runSignal.signal
    );
    await ctx.onLog(
      'stdout',
      `${LOG_PREFIX}${JSON.stringify({ kind: 'dispatch', taskId: task.id, contextId: task.contextId })}\n`
    );
    // The continuity signal (if any) is only ever on THIS response — the
    // immediate result of message/send. core-api never repeats it on a
    // later tasks/get read of the same task (see knownA2AContinuity in
    // wire.ts), so it must be logged here, at dispatch time, not after
    // waitForTerminalTask polls tasks/get to a terminal state.
    await logContinuity(ctx, task, sessionContextId);

    const terminal = await waitForTerminalTask(ctx, config, token, task, runSignal.signal);
    return resultForTask(terminal.task, terminal.streamedText);
  } catch (error) {
    if (task && token && (runSignal.timedOut() || runSignal.cancelled())) {
      try {
        await cancelTask(config, token, task.id, AbortSignal.timeout(5000));
      } catch {
        // Cancellation is best effort after the run has already stopped.
      }
    }
    const failure = failureResult(error, runSignal.timedOut(), sessionContextId);
    if (runSignal.cancelled()) {
      return {
        ...failure,
        signal: 'SIGTERM',
        errorCode: 'schemabounce_cancelled',
        errorMessage: 'The run was cancelled in Paperclip; the SchemaBounce task was asked to stop.',
        ...(task ? { sessionParams: { a2aContextId: task.contextId }, sessionDisplayId: task.contextId } : {}),
      };
    }
    return failure;
  } finally {
    runSignal.cleanup();
  }
}
