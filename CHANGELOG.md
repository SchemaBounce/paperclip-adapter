# Changelog

## 0.2.1

- The run summary Paperclip shows is now the agent's reply only. SchemaBounce
  streams each tool result as its own `tool:<name>` artifact, and 0.2.0 joined
  every artifact's text, so raw tool output (for example a memory write's JSON)
  landed in the summary. Tool frames still reach the run transcript. Found
  running 0.2.0 against Paperclip 2026.1117.0 and a local SchemaBounce stack.
- Reply text written after a tool call starts a new paragraph in the summary
  instead of running into the text before it ("memory.The codeword").

## 0.2.0

Supports the Paperclip adapter contract as of `@paperclipai/adapter-utils`
`2026.1117.0` (Paperclip master `1350b570`, server 0.3.1). Older Paperclip
releases that only ship `2026.831.x` are no longer the tested range.

- Bumped `@paperclipai/adapter-utils` from `2026.831.1` to `2026.1117.0`.
- Fixed the wake payload location. Paperclip delivers it at
  `ctx.context.paperclipWake`; the adapter read `ctx.context` itself, so the
  issue id, wake reason and comment id were never found and the prompt carried
  no task. `externalRef.externalId` now comes from the real issue id.
- The prompt is built with `selectPaperclipPromptSections` (task brief plus
  wake narrative), with the compact form when an A2A conversation is resumed.
- Honor run-scoped cancellation: `ctx.signal` aborts the run, the adapter asks
  SchemaBounce to cancel the task (`tasks/cancel`) and returns `SIGTERM` with
  `errorCode: schemabounce_cancelled`, keeping the conversation id.
  `onCancellationReady` and `onDispatch` are now called.
- Usage follows the current `UsageSummary` meaning: `inputTokens` is uncached
  input plus cache writes (A2A reports them separately), `cacheWriteTokens` is
  returned, `cachedInputTokens` stays the cache reads.
- Result now sets `costStatus` (`reported` for reconciled cost, `estimated`
  for a pending estimate, `unpriced` with no figure) and `biller: schemabounce`.
- Added an end-to-end test that runs `createServerAdapter().execute()` over
  real HTTP against an in-process OAuth and A2A server.

## 0.1.1

- Handle the A2A `contextId` conversation-claim errors from core-api's
  `contextId` Contract (core-api docs/A2A_PROTOCOL_SPECIFICATION.md §15):
  - `-32010` (context busy, HTTP 409): another heartbeat's message is still
    being processed on the same conversation. The adapter now reports this
    as a non-fatal failed heartbeat ("the agent is still working on the
    previous turn"), instead of a generic error, and does not retry in a
    loop.
  - `-32011` (conversation unavailable, HTTP 503): a transient
    infrastructure failure while claiming the conversation turn. Reported as
    a `transient_upstream` failure.
  - Both errors keep the stored `a2aContextId` in `sessionParams` so the next
    heartbeat resumes the same conversation instead of starting a new one.
- Fixed `rpc()` to read the JSON-RPC error code and message from the response
  body even when the HTTP status is not 2xx. core-api returns a matching
  non-2xx HTTP status (404, 409, 429, 500, 503, ...) alongside every A2A
  JSON-RPC error, and the client was previously discarding that body and
  reporting a generic "HTTP 409" style message for any such response
  including `-32010` and `-32011`.
- Documented in the README that a rotated service account silently starts a
  fresh conversation on the next heartbeat: the server "chosen behavior" for
  a `contextId` owned by a different caller is to fork silently, never to
  reject, so the adapter cannot detect this case and does not attempt to.
- Read the A2A continuity signal (`Task.Metadata["continuity"]`, core-api
  docs/A2A_PROTOCOL_SPECIFICATION.md §15) off the `message/send` response and
  write it to the run log as `resumed`, `history`, or `none`. When a
  heartbeat sends a stored `a2aContextId` and the server answers `none`, the
  adapter writes one extra plain-language log line noting the turn ran
  without memory of earlier turns. Never treated as an error and never drops
  the stored `a2aContextId`.

## 0.1.0

- Initial release: run a hosted SchemaBounce agent as a Paperclip worker.
- Exchange a workspace service account credential for a bearer token
  (`client_credentials`).
- Build the heartbeat prompt from the Paperclip wake payload via
  `@paperclipai/adapter-utils`.
- Dispatch the prompt through A2A `message/send`, stream progress over the
  task SSE endpoint, and poll `tasks/get` to a terminal state.
- Return usage, cost, provider, model, and a resumable `a2aContextId` in
  `sessionParams` for the next heartbeat.
