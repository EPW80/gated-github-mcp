import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { SpanStatusCode, trace, type Span, type Tracer } from "@opentelemetry/api";
import type { GitHubClient } from "../github/client.js";
import type { AuditEntry } from "../audit/chain.js";
import type { AuditLog } from "../audit/log.js";
import type { Redactor } from "../audit/redact.js";
import { decide, type Decision } from "../policy/decide.js";
import type { Policy } from "../policy/load.js";
import { toolsByName } from "./definitions.js";

export interface ExecuteDeps {
  policy: Policy;
  audit: AuditLog;
  /** Scrubs secrets from error text before it is returned to the agent. */
  redactor: Redactor;
  /** Lazily provides the GitHub client. Only `execute` ever calls this. */
  getGitHub: () => GitHubClient;
  /** One span per call. Defaults to the API's no-op tracer. */
  tracer?: Tracer;
}

/** What a call turned into, filled in as it progresses; used for its span. */
interface Outcome {
  decision?: AuditEntry["decision"];
  status?: AuditEntry["result"]["status"] | "refused" | "unlogged";
  seq?: number;
}

/**
 * The single path from an MCP tool call to GitHub. Every call, including unknown
 * tool names and malformed arguments, is decided by `decide` first; only an
 * "allow" decision reaches a handler. Every outcome is written to the audit log,
 * and allowed writes are also logged *before* GitHub is called.
 */
let accepting = true;
let active = 0;

/** Stop new tool calls during shutdown. In-flight calls still finish and are logged. */
export function stopAcceptingCalls(): void {
  accepting = false;
}

export function activeCallCount(): number {
  return active;
}

export async function execute(deps: ExecuteDeps, name: string, rawArgs: unknown): Promise<CallToolResult> {
  const span = safely(() => startSpan(deps, name));
  const outcome: Outcome = {};
  let result: CallToolResult | undefined;
  active += 1;
  try {
    if (!accepting) {
      outcome.status = "refused";
      result = errorResult("Server is shutting down: call refused");
      return result;
    }
    result = await executeCall(deps, name, rawArgs, outcome);
    return result;
  } finally {
    active -= 1;
    if (span) safely(() => endSpan(span, deps, outcome, result));
  }
}

async function executeCall(deps: ExecuteDeps, name: string, rawArgs: unknown, outcome: Outcome): Promise<CallToolResult> {
  // Fail closed: once the audit log has failed, nothing else runs unrecorded.
  if (deps.audit.failed) {
    outcome.status = "refused";
    return errorResult("Audit log unavailable: all calls are refused");
  }

  const started = performance.now();
  const decision = decide(deps.policy, name, rawArgs);
  const logged: AuditEntry["decision"] =
    decision.outcome === "deny" ? { outcome: "deny", reason: decision.reason } : { outcome: decision.outcome };
  outcome.decision = logged;

  // Write-ahead: an allowed write is on the record before it can change anything.
  if (decision.outcome === "allow" && decision.def.kind === "write") {
    try {
      deps.audit.record({
        event: "intent",
        tool: name,
        args: rawArgs,
        decision: logged,
        result: { status: "pending", detail: "calling GitHub" },
        durationMs: 0,
      });
    } catch {
      console.error("fatal: audit log write failed; refusing further calls");
      outcome.status = "refused";
      return errorResult("Audit log write failed: call refused, nothing was sent to GitHub");
    }
  }

  let result: CallToolResult;
  try {
    result = await run(deps, decision);
  } catch {
    // Any unexpected failure is still an outcome, and still gets logged.
    result = errorResult("Internal error: the call did not complete");
  }
  if (result.isError) result = errorResult(deps.redactor.text(textOf(result)));

  const status: AuditEntry["result"]["status"] =
    decision.outcome === "deny" ? "denied" : result.isError ? "error" : decision.outcome === "dry_run" ? "dry_run" : "ok";
  outcome.status = status;
  try {
    deps.audit.record({
      tool: name,
      args: rawArgs,
      decision: logged,
      result: { status, detail: textOf(result) },
      durationMs: performance.now() - started,
    });
    outcome.seq = deps.audit.lastSeq;
  } catch {
    console.error("fatal: audit log write failed; refusing further calls");
    outcome.status = "unlogged";
    return errorResult("Audit log write failed: the outcome of this call was not recorded");
  }
  return result;
}

/**
 * Span names use only server-known tool names; an agent-supplied name goes into
 * a redacted attribute instead. Arguments are never recorded on spans.
 */
function startSpan(deps: ExecuteDeps, name: string): Span {
  const def = toolsByName.get(name);
  const tracer = deps.tracer ?? trace.getTracer("gated-github-mcp");
  return tracer.startSpan(def ? `tools/call ${def.name}` : "tools/call", {
    attributes: {
      "mcp.method.name": "tools/call",
      "gen_ai.tool.name": def ? def.name : deps.redactor.text(name).slice(0, 100),
      ...(def ? { "gated.tool.kind": def.kind } : {}),
      "gated.policy.hash": deps.policy.hash,
    },
  });
}

function endSpan(span: Span, deps: ExecuteDeps, outcome: Outcome, result: CallToolResult | undefined): void {
  if (outcome.decision) span.setAttribute("gated.decision", outcome.decision.outcome);
  if (outcome.decision?.reason) span.setAttribute("gated.deny_reason", outcome.decision.reason);
  span.setAttribute("gated.result.status", outcome.status ?? "unlogged");
  if (outcome.seq !== undefined) span.setAttribute("gated.audit.seq", outcome.seq);
  const failed = !result || outcome.status === "error" || outcome.status === "refused" || outcome.status === "unlogged";
  if (failed) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: deps.redactor.text(result ? textOf(result) : "no result").slice(0, 200) });
  }
  span.end();
}

/** Telemetry must never block or alter a call. */
function safely<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

async function run(deps: ExecuteDeps, decision: Decision): Promise<CallToolResult> {
  if (decision.outcome === "deny") return errorResult(decision.message);

  if (decision.outcome === "dry_run") {
    // Policy load guarantees plan exists for dry_run tools; if that ever breaks,
    // fail closed instead of calling GitHub.
    if (!decision.def.plan) return errorResult("Denied by policy: dry_run unavailable for this tool");
    const would_call = decision.def.plan(decision.args);
    return ok({ dry_run: true, note: "No request was sent to GitHub.", would_call });
  }

  try {
    return ok(await decision.def.handler(deps.getGitHub(), decision.args));
  } catch (err) {
    return errorResult(describeError(err));
  }
}

const textOf = (r: CallToolResult): string => {
  const first = r.content[0];
  return first && first.type === "text" ? first.text : "";
};

const ok = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const errorResult = (message: string): CallToolResult => ({ isError: true, content: [{ type: "text", text: message }] });

/**
 * Reduces any thrown value to status + message. Octokit's RequestError carries the
 * full request (including the Authorization header) and response headers, so we
 * never serialize the error object itself.
 */
export function describeError(err: unknown): string {
  if (isTimeout(err)) return "GitHub request timed out";
  if (err && typeof err === "object") {
    const status = "status" in err && typeof err.status === "number" ? err.status : undefined;
    const rate = rateLimitMessage(err, status);
    if (rate) return rate;
    const message = err instanceof Error ? err.message : "Unknown error";
    if (isTimeout(err) || /timeout/i.test(message)) return "GitHub request timed out";
    return status ? `GitHub API error ${status}: ${message}` : message;
  }
  return "Unknown error";
}

function isTimeout(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = "name" in err ? String(err.name) : "";
  const code = "code" in err ? String(err.code) : "";
  const message = err instanceof Error ? err.message : "";
  const cause = "cause" in err ? err.cause : undefined;
  return (
    name === "AbortError" ||
    code === "ETIMEDOUT" ||
    code === "ABORT_ERR" ||
    /timed? ?out/i.test(message) ||
    (cause !== undefined && cause !== err && isTimeout(cause))
  );
}

function rateLimitMessage(err: object, status: number | undefined): string | undefined {
  if (status !== 403 && status !== 429) return undefined;
  const headers = responseHeaders(err);
  const remaining = headers["x-ratelimit-remaining"];
  const retryAfter = headers["retry-after"];
  if (status === 403 && remaining !== "0" && retryAfter === undefined) return undefined;
  const reset = headers["x-ratelimit-reset"];
  const when = retryAfter
    ? `retry after ${retryAfter}s`
    : reset
      ? `resets at ${reset}`
      : undefined;
  return when ? `GitHub rate limit exceeded: ${when}` : "GitHub rate limit exceeded";
}

function responseHeaders(err: object): Record<string, string> {
  if (!("response" in err) || !err.response || typeof err.response !== "object") return {};
  const headers = "headers" in err.response ? err.response.headers : undefined;
  if (!headers || typeof headers !== "object") return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (typeof value === "string" || typeof value === "number") out[key.toLowerCase()] = String(value);
  }
  return out;
}
