import { Octokit } from "@octokit/rest";

export type GitHubClient = Octokit;

/** Node Octokit request timeout. A hung GitHub call must not stall later MCP calls. */
export const GITHUB_TIMEOUT_MS = 15_000;

export interface GitHubClientOptions {
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/**
 * Builds an Octokit client from GITHUB_TOKEN. The server refuses to start without
 * a token; this factory still throws if one is missing.
 * The error message never includes the token or any part of it.
 */
export function createGitHubClient(env: NodeJS.ProcessEnv = process.env, opts: GitHubClientOptions = {}): GitHubClient {
  const token = env.GITHUB_TOKEN?.trim();
  if (!token) {
    throw new Error("GITHUB_TOKEN is not set");
  }
  const timeoutMs = opts.timeoutMs ?? GITHUB_TIMEOUT_MS;
  return new Octokit({
    auth: token,
    userAgent: "gated-github-mcp",
    request: {
      // @octokit/request's fetch wrapper ignores `timeout` and only honors `signal`.
      // Wrap fetch so a hung call rejects even when the transport ignores abort.
      timeout: timeoutMs,
      fetch: fetchWithTimeout(timeoutMs, opts.fetch ?? globalThis.fetch),
    },
    // Octokit's default logger writes warnings to stdout via console.warn in some
    // paths; route everything to stderr so the MCP channel stays clean.
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  });
}

function timeoutError(): Error {
  return Object.assign(new Error("request timeout"), { name: "AbortError", code: "ETIMEDOUT" });
}

/** Rejects after timeoutMs even if the underlying fetch never settles. */
function fetchWithTimeout(timeoutMs: number, baseFetch: typeof fetch): typeof fetch {
  const wrapped = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> =>
    new Promise((resolve, reject) => {
      const controller = new AbortController();
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        init?.signal?.removeEventListener("abort", onParentAbort);
        fn();
      };
      const onParentAbort = () => {
        controller.abort();
        finish(() => reject(init?.signal?.reason instanceof Error ? init.signal.reason : timeoutError()));
      };
      const timer = setTimeout(() => {
        controller.abort();
        finish(() => reject(timeoutError()));
      }, timeoutMs);
      if (init?.signal) {
        if (init.signal.aborted) {
          onParentAbort();
          return;
        }
        init.signal.addEventListener("abort", onParentAbort, { once: true });
      }
      baseFetch(input, { ...init, signal: controller.signal }).then(
        (response) => finish(() => resolve(response)),
        (err: unknown) => finish(() => reject(err)),
      );
    });
  return wrapped as typeof fetch;
}
