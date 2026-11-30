import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AdapterExecutionContext } from '@paperclipai/adapter-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServerAdapter } from './index.js';

// Runs the real createServerAdapter().execute() over real HTTP against an
// in-process fake of SchemaBounce's OAuth + A2A endpoints. Response bodies use
// the wire shapes from core-api docs/A2A_PROTOCOL_SPECIFICATION.md section 22:
// nested {"text":{"text":...}} parts, task metadata.usage, SSE task stream.

interface Seen {
  tokenAuth?: string;
  tokenBody?: string;
  rpc: Array<{ method: string; params: any; auth?: string }>;
  streamAuth?: string;
}

let server: Server | undefined;

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function startFake(seen: Seen) {
  server = createServer(async (req, res) => {
    const url = req.url ?? '';
    if (url === '/api/v1/oauth/token') {
      seen.tokenAuth = req.headers.authorization;
      seen.tokenBody = await readBody(req);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ access_token: 'tok_abc', token_type: 'Bearer', expires_in: 3600 }));
      return;
    }
    if (url === '/api/v1/a2a/ws_1/agent_1') {
      const body = JSON.parse(await readBody(req));
      seen.rpc.push({ method: body.method, params: body.params, auth: req.headers.authorization });
      res.setHeader('Content-Type', 'application/json');
      if (body.method === 'message/send') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              id: 'task_1',
              contextId: 'ctx_new',
              status: { state: 'TASK_STATE_SUBMITTED' },
              metadata: { continuity: 'resumed' },
            },
          })
        );
      } else {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              id: 'task_1',
              contextId: 'ctx_new',
              status: { state: 'TASK_STATE_COMPLETED' },
              metadata: {
                usage: {
                  inputTokens: 100,
                  outputTokens: 40,
                  cacheReadTokens: 30,
                  cacheWriteTokens: 10,
                  provider: 'anthropic',
                  modelId: 'claude-sonnet',
                  estimatedCostUsd: 0.05,
                  reconciledCostUsd: 0.04,
                  reconciliationState: 'reconciled',
                },
              },
            },
          })
        );
      }
      return;
    }
    if (url === '/api/v1/a2a/ws_1/agent_1/tasks/task_1/stream') {
      seen.streamAuth = req.headers.authorization;
      res.setHeader('Content-Type', 'text/event-stream');
      const frames = [
        { taskId: 'task_1', contextId: 'ctx_new', status: { state: 'TASK_STATE_WORKING' } },
        {
          taskId: 'task_1',
          contextId: 'ctx_new',
          artifact: { index: 0, parts: [{ text: { text: 'Release note drafted.' } }] },
        },
        { taskId: 'task_1', contextId: 'ctx_new', status: { state: 'TASK_STATE_COMPLETED' }, final: true },
      ];
      for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`);
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

afterEach(async () => {
  await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

describe('createServerAdapter().execute() against an in-process A2A server', () => {
  it('returns summary, usage, cost, sessionParams and sends the externalRef', async () => {
    const seen: Seen = { rpc: [] };
    const apiUrl = await startFake(seen);
    const onDispatch = vi.fn();
    const onCancellationReady = vi.fn(async () => undefined);
    const logs: string[] = [];
    const ctx = {
      runId: 'run-1',
      agent: { id: 'pa-1', companyId: 'pc-1', name: 'Worker', adapterType: 'schemabounce', adapterConfig: {} },
      runtime: {
        sessionId: null,
        sessionParams: { a2aContextId: 'ctx_prev' },
        sessionDisplayId: 'ctx_prev',
        taskKey: null,
      },
      config: { apiUrl, workspaceId: 'ws_1', agentId: 'agent_1', clientId: 'sa_1', clientSecret: 'sb_sa_secret' },
      context: {
        paperclipWake: {
          reason: 'issue_assigned',
          issue: {
            id: 'issue-9',
            identifier: 'ENG-9',
            title: 'Draft the release note',
            description: 'Cover the new export.',
            descriptionTruncated: false,
            status: 'in_progress',
            workMode: null,
            priority: null,
          },
          latestCommentId: 'c-1',
          commentIds: ['c-1'],
        },
      },
      onLog: async (_s: string, chunk: string) => {
        logs.push(chunk);
      },
      onDispatch,
      onCancellationReady,
    } as unknown as AdapterExecutionContext;

    const result = await createServerAdapter().execute(ctx);

    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe('Release note drafted.');
    // inputTokens = uncached input + cache writes; cache reads reported separately.
    expect(result.usage).toEqual({
      inputTokens: 110,
      outputTokens: 40,
      cachedInputTokens: 30,
      cacheWriteTokens: 10,
    });
    expect(result.usageBasis).toBe('per_run');
    expect(result.costUsd).toBe(0.04);
    expect(result.costStatus).toBe('reported');
    expect(result.billingType).toBe('credits');
    expect(result.biller).toBe('schemabounce');
    expect(result.provider).toBe('anthropic');
    expect(result.model).toBe('claude-sonnet');
    expect(result.sessionParams).toEqual({ a2aContextId: 'ctx_new' });
    expect(result.sessionDisplayId).toBe('ctx_new');

    const send = seen.rpc.find(call => call.method === 'message/send')!;
    expect(send.params.metadata.externalRef).toEqual({ source: 'paperclip', externalId: 'issue-9' });
    expect(send.params.metadata.paperclipRunId).toBe('run-1');
    expect(send.params.metadata.wakeReason).toBe('issue_assigned');
    expect(send.params.metadata.commentId).toBe('c-1');
    expect(send.params.message.contextId).toBe('ctx_prev');
    expect(send.params.message.parts[0].text.text).toContain('Draft the release note');
    expect(send.auth).toBe('Bearer tok_abc');
    expect(seen.streamAuth).toBe('Bearer tok_abc');
    expect(seen.tokenAuth).toBe(`Basic ${Buffer.from('sa_1:sb_sa_secret').toString('base64')}`);
    expect(seen.tokenBody).toBe('grant_type=client_credentials');
    expect(onCancellationReady).toHaveBeenCalledOnce();
    expect(onDispatch).toHaveBeenCalledOnce();
    expect(logs.join('')).not.toContain('sb_sa_secret');
  });

  it('reports an estimated cost while reconciliation is pending', async () => {
    const seen: Seen = { rpc: [] };
    const apiUrl = await startFake(seen);
    server!.removeAllListeners('request');
    server!.on('request', async (req, res) => {
      const url = req.url ?? '';
      res.setHeader('Content-Type', url.endsWith('/stream') ? 'text/event-stream' : 'application/json');
      if (url === '/api/v1/oauth/token') return void res.end(JSON.stringify({ access_token: 't' }));
      if (url.endsWith('/stream')) {
        res.write(`data: ${JSON.stringify({ taskId: 'task_1', contextId: 'c', status: { state: 'TASK_STATE_COMPLETED' }, final: true })}\n\n`);
        return void res.end();
      }
      const body = JSON.parse(await readBody(req));
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            id: 'task_1',
            contextId: 'c',
            status: { state: body.method === 'message/send' ? 'TASK_STATE_SUBMITTED' : 'TASK_STATE_COMPLETED' },
            metadata: { usage: { inputTokens: 5, outputTokens: 1, estimatedCostUsd: 0.01, reconciliationState: 'pending' } },
          },
        })
      );
    });
    const ctx = {
      runId: 'run-2',
      agent: { id: 'pa', companyId: 'pc', name: 'W', adapterType: 'schemabounce', adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: 'k' },
      config: { apiUrl, workspaceId: 'ws_1', agentId: 'agent_1', clientId: 'a', clientSecret: 'b' },
      context: {},
      onLog: async () => undefined,
    } as unknown as AdapterExecutionContext;
    const result = await createServerAdapter().execute(ctx);
    expect(result.costUsd).toBe(0.01);
    expect(result.costStatus).toBe('estimated');
  });
});
