import { spawn, spawnSync } from "node:child_process";
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AuditLog } from "../src/audit/log.js";
import { createRedactor } from "../src/audit/redact.js";
import { verifyLog } from "../src/audit/verify.js";
import { createGitHubClient } from "../src/github/client.js";
import { decide } from "../src/policy/decide.js";
import { describeError } from "../src/tools/execute.js";
import { DEFAULT_POLICY, FAKE_TOKEN, harness, tempDir, text } from "./helpers.js";

const ok = { owner: "octocat", repo: "sandbox" };

const issue = (n: number, pr = false) => ({
  number: n,
  title: `Issue ${n}`,
  state: "open",
  user: { login: "a" },
  labels: [],
  comments: 0,
  html_url: `u${n}`,
  ...(pr ? { pull_request: { url: "pr" } } : {}),
});

describe("startup requires GITHUB_TOKEN", () => {
  it("exits before serving when the token is missing", () => {
    const dir = tempDir();
    const policyPath = join(dir, "policy.yaml");
    writeFileSync(policyPath, DEFAULT_POLICY);
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts"], {
      env: { PATH: process.env.PATH ?? "", POLICY_PATH: policyPath, AUDIT_LOG_PATH: join(dir, "audit.jsonl") },
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/fatal: GITHUB_TOKEN is not set/);
    expect(r.stdout).toBe("");
  });
});

describe("audit log durability", () => {
  it("tightens an existing group-readable log to mode 600", () => {
    const h = harness();
    chmodSync(h.logPath, 0o644);
    AuditLog.open(h.logPath, h.policy.hash, createRedactor());
    expect(statSync(h.logPath).mode & 0o777).toBe(0o600);
    expect(verifyLog(h.logPath)).toMatchObject({ ok: true });
  });

  it("records an interrupted write when restart finds an intent with no outcome", async () => {
    const h = harness();
    h.audit.record({
      event: "intent",
      tool: "comment_on_issue",
      args: { ...ok, issue_number: 1, body: "hi" },
      decision: { outcome: "allow" },
      result: { status: "pending", detail: "calling GitHub" },
      durationMs: 0,
    });
    AuditLog.open(h.logPath, h.policy.hash, createRedactor());
    const entries = readFileSync(h.logPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { event: string; tool: string; result: { status: string; detail: string } });
    const interrupted = entries.find((e) => e.result.detail === "interrupted before GitHub outcome was recorded");
    expect(interrupted).toMatchObject({
      event: "call",
      tool: "comment_on_issue",
      result: { status: "error" },
    });
    expect(entries.at(-1)?.event).toBe("start");
    expect(verifyLog(h.logPath)).toMatchObject({ ok: true });
  });

  it("fails closed when fsync fails after an append", async () => {
    const h = harness();
    const sync = await import("../src/audit/sync.js");
    const spy = vi.spyOn(sync, "syncPath").mockImplementation(() => {
      throw new Error("fsync failed");
    });
    try {
      const r = await h.run("list_issues", ok);
      expect(r.isError).toBe(true);
      expect(text(r)).toMatch(/Audit log write failed/);
      expect(h.audit.failed).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("invalid arguments name the bad field", () => {
  it("includes the Zod path in the denial", () => {
    const h = harness();
    const d = decide(h.policy, "get_issue", { ...ok, issue_number: -1 });
    expect(d).toMatchObject({ outcome: "deny", reason: "invalid_arguments" });
    if (d.outcome === "deny") expect(d.message).toMatch(/issue_number/);
  });
});

describe("list_issues skips pull requests across pages", () => {
  it("keeps paging until it has the requested number of issues", async () => {
    const h = harness();
    h.github.fns.listForRepo
      .mockResolvedValueOnce({ data: Array.from({ length: 50 }, (_, i) => issue(i + 1, true)) })
      .mockResolvedValueOnce({ data: [issue(51), issue(52), issue(53)] });
    const r = await h.run("list_issues", { ...ok, per_page: 2 });
    expect(r.isError).toBeUndefined();
    const body = JSON.parse(text(r)) as { issues: { number: number }[]; truncated: boolean };
    expect(body.truncated).toBe(false);
    expect(body.issues.map((i) => i.number)).toEqual([51, 52]);
    expect(h.github.fns.listForRepo).toHaveBeenCalledTimes(2);
  });

  it("marks the result truncated when the page cap is hit", async () => {
    const h = harness();
    h.github.fns.listForRepo.mockImplementation(async () => ({
      data: Array.from({ length: 50 }, (_, i) => issue(i + 1, true)),
    }));
    const r = await h.run("list_issues", { ...ok, per_page: 5 });
    const body = JSON.parse(text(r)) as { issues: unknown[]; truncated: boolean };
    expect(body.issues).toEqual([]);
    expect(body.truncated).toBe(true);
    expect(h.github.fns.listForRepo).toHaveBeenCalledTimes(5);
  });
});

describe("get_issue rejects pull requests", () => {
  it("does not present a pull request as an issue", async () => {
    const h = harness();
    h.github.fns.get.mockResolvedValueOnce({
      data: { ...issue(4), pull_request: { url: "pr" }, body: "pr body" },
    });
    const r = await h.run("get_issue", { ...ok, issue_number: 4 });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/pull request/i);
  });
});

describe("get_ci_status paginates check runs", () => {
  it("returns every check run when they span more than one page", async () => {
    const h = harness(`version: 1\nrepos: [octocat/sandbox]\ntools:\n  get_ci_status: allow\n`);
    h.github.fns.getCombinedStatusForRef.mockResolvedValue({ data: { sha: "abc", state: "success", statuses: [] } });
    h.github.fns.listForRef
      .mockResolvedValueOnce({
        data: { total_count: 51, check_runs: Array.from({ length: 50 }, (_, i) => ({ name: `c${i}`, status: "completed", conclusion: "success" })) },
      })
      .mockResolvedValueOnce({
        data: { total_count: 51, check_runs: [{ name: "c50", status: "completed", conclusion: "success" }] },
      });
    const r = await h.run("get_ci_status", { ...ok, ref: "main" });
    const body = JSON.parse(text(r)) as { check_runs: { name: string }[]; truncated: boolean };
    expect(body.check_runs).toHaveLength(51);
    expect(body.truncated).toBe(false);
  });

  it("sets truncated when check runs exceed the page cap", async () => {
    const h = harness(`version: 1\nrepos: [octocat/sandbox]\ntools:\n  get_ci_status: allow\n`);
    h.github.fns.getCombinedStatusForRef.mockResolvedValue({ data: { sha: "abc", state: "pending", statuses: [] } });
    h.github.fns.listForRef.mockResolvedValue({
      data: { total_count: 400, check_runs: Array.from({ length: 50 }, (_, i) => ({ name: `c${i}`, status: "queued", conclusion: null })) },
    });
    const r = await h.run("get_ci_status", { ...ok, ref: "main" });
    const body = JSON.parse(text(r)) as { check_runs: unknown[]; truncated: boolean };
    expect(body.check_runs).toHaveLength(250);
    expect(body.truncated).toBe(true);
  });
});

describe("GitHub errors the agent can act on", () => {
  it("maps a rate-limit response without echoing headers", () => {
    const err = Object.assign(new Error("API rate limit exceeded"), {
      status: 403,
      response: { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1798675200", authorization: FAKE_TOKEN } },
    });
    const msg = describeError(err);
    expect(msg).toMatch(/rate limit/i);
    expect(msg).toMatch(/1798675200|2026-12-31/);
    expect(msg).not.toContain(FAKE_TOKEN);
  });

  it("maps a timed-out request", () => {
    const err = Object.assign(new Error("request timeout"), { name: "AbortError", code: "ETIMEDOUT" });
    expect(describeError(err)).toMatch(/timed out/i);
  });

  it("aborts a hung GitHub request at the client timeout", async () => {
    const client = createGitHubClient(
      { GITHUB_TOKEN: FAKE_TOKEN },
      {
        timeoutMs: 40,
        fetch: () => new Promise(() => {}),
      },
    );
    const started = Date.now();
    await expect(client.rest.issues.listForRepo({ owner: "octocat", repo: "sandbox" })).rejects.toSatisfy((err: unknown) =>
      /timed out/i.test(describeError(err)),
    );
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("shutdown", () => {
  it("exits cleanly on SIGINT and leaves a verifiable log", async () => {
    const dir = tempDir();
    const policyPath = join(dir, "policy.yaml");
    const logPath = join(dir, "audit.jsonl");
    writeFileSync(policyPath, DEFAULT_POLICY);
    const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
      env: {
        PATH: process.env.PATH ?? "",
        GITHUB_TOKEN: FAKE_TOKEN,
        POLICY_PATH: policyPath,
        AUDIT_LOG_PATH: logPath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("server did not start")), 8_000);
      child.stderr.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("running on stdio")) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`server exited early: ${code}`));
      });
    });
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    child.kill("SIGINT");
    expect(await exited).toBe(0);
    expect(verifyLog(logPath)).toMatchObject({ ok: true });
  });
});
