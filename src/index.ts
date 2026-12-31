#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AuditLog } from "./audit/log.js";
import { createRedactor } from "./audit/redact.js";
import { createGitHubClient, type GitHubClient } from "./github/client.js";
import { loadPolicy } from "./policy/load.js";
import { createServer } from "./server.js";
import { initTelemetry } from "./telemetry.js";
import { activeCallCount, stopAcceptingCalls } from "./tools/execute.js";

// Fail closed: required configuration must be present before the server serves.
if (!process.env.GITHUB_TOKEN?.trim()) {
  console.error("fatal: GITHUB_TOKEN is not set");
  process.exit(1);
}

// Fail closed: any policy problem aborts startup.
let policy;
try {
  policy = loadPolicy(process.env.POLICY_PATH, (m) => console.error(`warning: ${m}`));
} catch (e) {
  console.error(`fatal: ${(e as Error).message}`);
  process.exit(1);
}

const redactor = createRedactor([process.env.GITHUB_TOKEN]);
let audit;
try {
  audit = AuditLog.open(process.env.AUDIT_LOG_PATH, policy.hash, redactor, (m) => console.error(`warning: ${m}`));
} catch (e) {
  console.error(`fatal: ${(e as Error).message}`);
  process.exit(1);
}

let client: GitHubClient | undefined;
const getGitHub = (): GitHubClient => (client ??= createGitHubClient());

const server = createServer({ policy, audit, redactor, getGitHub, tracer: initTelemetry(process.env, (m) => console.error(`warning: ${m}`)) });
await server.connect(new StdioServerTransport());
// stdout carries the MCP protocol; diagnostics go to stderr only.
console.error(`gated-github-mcp running on stdio (policy ${policy.hash.slice(0, 12)})`);

const shutdown = () => {
  stopAcceptingCalls();
  const started = Date.now();
  const timer = setInterval(() => {
    if (activeCallCount() === 0 || Date.now() - started > 5_000) {
      clearInterval(timer);
      process.exit(activeCallCount() === 0 ? 0 : 1);
    }
  }, 20);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
