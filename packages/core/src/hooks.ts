import { spawn } from "node:child_process";
import path from "node:path";
import { parseDurationMs, type HookAction, type HooksConfig } from "@open-factory/spec";

export type HookEventName = keyof HooksConfig;

export interface HookEventPayload {
  event: HookEventName;
  runId: string;
  factoryName: string;
  stepId?: string;
  stepKind?: string;
  iteration?: number;
  status?: string;
  resumeToken?: string;
  error?: string;
  data?: Record<string, unknown>;
  timestamp: string;
}

export interface HookExecutionResult {
  name: string;
  event: HookEventName;
  ok: boolean;
  output?: string;
  error?: string;
}

function runHookCommand(params: {
  command: string[];
  cwd: string;
  env: Record<string, string>;
  stdinPayload: string;
  timeoutMs: number;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const [cmd, ...args] = params.command;
    const child = spawn(cmd!, args, {
      cwd: params.cwd,
      env: params.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, params.timeoutMs);

    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`Hook command timed out after ${params.timeoutMs}ms`));
        return;
      }
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });

    child.stdin.write(params.stdinPayload);
    child.stdin.end();
  });
}

/**
 * Harness-agnostic Control Plane Workflow Lifecycle Hook Runner.
 * Fires `run:` commands (JSON payload on stdin) or `webhook:` HTTP POSTs across
 * beforeRun, afterRun, beforeStep, afterStep, onRetry, onAwaitingHuman, onGateDeny, and onFailure.
 */
export class HookRunner {
  private readonly workspaceRoot: string;
  private readonly fetchImpl: typeof fetch;

  constructor(workspaceRoot = process.cwd(), fetchImpl: typeof fetch = globalThis.fetch) {
    this.workspaceRoot = workspaceRoot;
    this.fetchImpl = fetchImpl;
  }

  async fire(
    hooks: HooksConfig | undefined,
    event: HookEventName,
    payload: Omit<HookEventPayload, "event" | "timestamp">,
  ): Promise<HookExecutionResult[]> {
    if (!hooks) return [];
    const actions: HookAction[] = hooks[event] ?? [];
    if (actions.length === 0) return [];

    const fullPayload: HookEventPayload = {
      ...payload,
      event,
      timestamp: new Date().toISOString(),
    };
    const jsonBody = JSON.stringify(fullPayload);
    const results: HookExecutionResult[] = [];

    for (const action of actions) {
      if (action.matchSteps && action.matchSteps.length > 0) {
        if (!payload.stepId || !action.matchSteps.includes(payload.stepId)) {
          continue;
        }
      }

      const timeoutMs = action.timeout ? parseDurationMs(action.timeout) : 30_000;

      try {
        if (action.run) {
          const resolvedCmd = action.run.map((part, idx) =>
            idx === 0 && (part.startsWith("./") || part.startsWith("../"))
              ? path.resolve(this.workspaceRoot, part)
              : part,
          );
          const res = await runHookCommand({
            command: resolvedCmd,
            cwd: this.workspaceRoot,
            env: {
              ...(process.env as Record<string, string>),
              FACTORY_HOOK_EVENT: event,
              FACTORY_RUN_ID: payload.runId,
              FACTORY_NAME: payload.factoryName,
              ...(payload.stepId ? { FACTORY_STEP_ID: payload.stepId } : {}),
              ...(payload.status ? { FACTORY_STATUS: payload.status } : {}),
              ...(payload.resumeToken ? { FACTORY_RESUME_TOKEN: payload.resumeToken } : {}),
            },
            stdinPayload: jsonBody,
            timeoutMs,
          });

          if (res.exitCode !== 0) {
            throw new Error(
              `Hook "${action.name}" (${event}) exited with code ${res.exitCode}: ${(res.stderr || res.stdout).trim()}`,
            );
          }

          results.push({ name: action.name, event, ok: true, output: res.stdout.trim() });
        } else if (action.webhook) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            const res = await this.fetchImpl(action.webhook, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "X-Open-Factory-Event": event,
                ...action.headers,
              },
              body: jsonBody,
              signal: controller.signal,
            });
            if (!res.ok) {
              throw new Error(`Hook webhook "${action.name}" returned HTTP ${res.status}`);
            }
            results.push({ name: action.name, event, ok: true });
          } finally {
            clearTimeout(timer);
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        results.push({ name: action.name, event, ok: false, error: msg });
        if (!action.continueOnError) {
          throw new Error(msg);
        }
      }
    }

    return results;
  }
}
