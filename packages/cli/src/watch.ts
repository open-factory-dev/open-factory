import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import {
  TaskSchema,
  parseDurationMs,
  type CanonicalIR,
  type Task,
  type TriggerConfig,
} from "@open-factory/spec";
import type { RunSummary, WorkflowEngine } from "@open-factory/core";
import { ui } from "./prompts.js";

const execFileAsync = promisify(execFile);

export function parseTriggerIntervalMs(spec: string | undefined, fallbackMs = 30 * 60_000): number {
  if (!spec) return fallbackMs;
  const trimmed = spec.trim();
  if (/^\d+(ms|s|m|h)$/.test(trimmed)) {
    return parseDurationMs(trimmed);
  }
  const everyMin = /^\*\/(\d+)\s+\*\s+\*\s+\*\s+\*$/.exec(trimmed);
  if (everyMin) {
    return Math.max(1, Number.parseInt(everyMin[1]!, 10)) * 60_000;
  }
  if (/^\d+\s+\*\s+\*\s+\*\s+\*$/.test(trimmed)) {
    return 60 * 60_000;
  }
  return fallbackMs;
}

export function normalizeWebhookTask(raw: Record<string, unknown>, factoryName: string): Task {
  // Support GitHub issue webhook shape { issue: { number, title, body, html_url } }
  if (raw.issue && typeof raw.issue === "object") {
    const issue = raw.issue as Record<string, unknown>;
    return TaskSchema.parse({
      id: `gh-issue-${String(issue.number ?? randomUUID().slice(0, 8))}`,
      type: "github-issue",
      title: String(issue.title ?? `GitHub issue for ${factoryName}`),
      description: typeof issue.body === "string" ? issue.body : "",
      payload: raw,
      createdAt: new Date().toISOString(),
    });
  }

  return TaskSchema.parse({
    id: typeof raw.id === "string" ? raw.id : `webhook_${randomUUID().slice(0, 10)}`,
    type: typeof raw.type === "string" ? raw.type : "webhook",
    title:
      typeof raw.title === "string"
        ? raw.title
        : typeof raw.prompt === "string"
          ? raw.prompt.slice(0, 80)
          : `Webhook task for ${factoryName}`,
    description:
      typeof raw.description === "string"
        ? raw.description
        : typeof raw.prompt === "string"
          ? raw.prompt
          : "",
    payload:
      raw.payload && typeof raw.payload === "object"
        ? (raw.payload as Record<string, unknown>)
        : raw,
    createdAt: new Date().toISOString(),
  });
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export interface WatchDaemonOptions {
  ir: CanonicalIR;
  engine: WorkflowEngine;
  repoPath?: string;
  enableProxy?: boolean;
  port?: number;
  pollIntervalMs?: number;
  preventSleep?: boolean;
  onLog?: (msg: string) => void;
  onTaskRun?: (task: Task) => Promise<RunSummary>;
}

export interface WatchDaemonHandle {
  port?: number;
  triggers: TriggerConfig[];
  preventSleepActive: boolean;
  stop: () => Promise<void>;
}

/**
 * Lightweight local Trigger Watcher (`factory watch`) supporting:
 * - `webhook` HTTP POST trigger (+ `POST /resume` for async approvals)
 * - `github-issue-labeled` poller via `gh issue list`
 * - `cron` interval scheduler
 * - `--prevent-sleep` via macOS `caffeinate -is`
 */
export async function startWatchDaemon(opts: WatchDaemonOptions): Promise<WatchDaemonHandle> {
  const log = opts.onLog ?? ((msg: string) => console.log(msg));
  const factoryName = opts.ir.factory.metadata.name;
  const triggers = opts.ir.factory.config.triggers;
  const timers: NodeJS.Timeout[] = [];
  const seenIssueNumbers = new Set<number>();

  // Pre-seed seen GitHub issues from SQLite run history so restarts don't duplicate runs
  for (const run of opts.engine.store.listRuns(200)) {
    const num = run.task.payload?.issueNumber;
    if (typeof num === "number") seenIssueNumbers.add(num);
  }

  let running = false;
  const executeTask = async (task: Task): Promise<RunSummary> => {
    if (opts.onTaskRun) return opts.onTaskRun(task);
    if (running) {
      throw new Error("A workflow run is already in progress on this watcher");
    }
    running = true;
    try {
      log(`[watch] ⚡ Triggered "${factoryName}" for task "${task.title}" (${task.id})`);
      const summary = await opts.engine.run(opts.ir, task, {
        repoPath: opts.repoPath,
        enableProxy: opts.enableProxy,
        onEvent: (ev) => {
          const prefix = ev.stepId ? `[${ev.runId} | ${ev.stepId}]` : `[${ev.runId}]`;
          log(`${prefix} ${ev.message}`);
        },
      });
      log(`[watch] Finished ${summary.run.id}: ${summary.run.status}`);
      return summary;
    } finally {
      running = false;
    }
  };

  // Optional macOS caffeinate keep-awake
  let caffeinateProc: ChildProcess | undefined;
  let preventSleepActive = false;
  if (opts.preventSleep && process.platform === "darwin") {
    try {
      caffeinateProc = spawn("caffeinate", ["-is", "-w", String(process.pid)], {
        stdio: "ignore",
      });
      caffeinateProc.on("error", () => {
        preventSleepActive = false;
      });
      preventSleepActive = true;
      log(`[watch] ☕ macOS caffeinate active (preventing idle/system sleep on AC power)`);
    } catch {
      preventSleepActive = false;
    }
  }

  // Start HTTP server if a webhook trigger is configured (or always when port is explicitly given)
  const webhookTriggers = triggers.filter((t) => t.type === "webhook");
  let server: Server | undefined;
  let listeningPort: number | undefined;

  if (webhookTriggers.length > 0 || opts.port !== undefined) {
    const allowedPaths = new Set(
      webhookTriggers.map((t) =>
        typeof t.match?.path === "string" ? t.match.path : "/trigger",
      ),
    );
    if (allowedPaths.size === 0) allowedPaths.add("/trigger");

    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, factory: factoryName, triggers }));
        return;
      }

      if (req.method === "POST" && allowedPaths.has(url.pathname)) {
        try {
          const bodyText = await readBody(req);
          const parsed = bodyText.trim() ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
          const task = normalizeWebhookTask(parsed, factoryName);
          const summary = await executeTask(task);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              runId: summary.run.id,
              status: summary.run.status,
              resumeToken: summary.run.resumeToken,
              gateVerdict: summary.gateVerdict,
            }),
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: msg }));
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/resume") {
        try {
          const bodyText = await readBody(req);
          const body = JSON.parse(bodyText) as {
            runId: string;
            token: string;
            approved?: boolean;
            answer?: string;
            response?: Record<string, unknown>;
          };
          const summary = await opts.engine.resume(
            body.runId,
            body.token,
            body.approved !== false,
            {
              enableProxy: opts.enableProxy,
              responsePayload: body.response ?? body.answer,
            },
          );
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              runId: summary.run.id,
              status: summary.run.status,
              gateVerdict: summary.gateVerdict,
            }),
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: msg }));
        }
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });

    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(opts.port ?? 8787, "127.0.0.1", () => {
        const addr = server!.address();
        if (addr && typeof addr === "object") listeningPort = addr.port;
        resolve();
      });
    });

    for (const p of allowedPaths) {
      log(`[watch] 🌐 Webhook trigger listening on http://127.0.0.1:${listeningPort}${p}`);
    }
    log(`[watch] 🔁 Resume endpoint listening on   http://127.0.0.1:${listeningPort}/resume`);
  }

  // Poll github-issue-labeled triggers via gh CLI
  for (const trig of triggers.filter((t) => t.type === "github-issue-labeled")) {
    const label = typeof trig.match?.label === "string" ? trig.match.label : "ai-ready";
    const ghRepo = typeof trig.match?.repo === "string" ? trig.match.repo : undefined;
    const pollMs = opts.pollIntervalMs ?? 60_000;

    const pollOnce = async () => {
      try {
        const args = [
          "issue",
          "list",
          "--label",
          label,
          "--state",
          "open",
          "--json",
          "number,title,body,url,labels",
        ];
        if (ghRepo) args.push("--repo", ghRepo);
        const { stdout } = await execFileAsync("gh", args, {
          cwd: opts.repoPath ?? process.cwd(),
          timeout: 15_000,
        });
        const issues = JSON.parse(stdout) as Array<{
          number: number;
          title: string;
          body?: string;
          url?: string;
          labels?: Array<{ name: string }>;
        }>;
        for (const issue of issues) {
          if (seenIssueNumbers.has(issue.number)) continue;
          seenIssueNumbers.add(issue.number);
          const task = TaskSchema.parse({
            id: `gh-issue-${issue.number}`,
            type: "github-issue",
            title: issue.title,
            description: issue.body ?? "",
            payload: {
              issueNumber: issue.number,
              issueUrl: issue.url,
              labels: (issue.labels ?? []).map((l) => l.name),
            },
            createdAt: new Date().toISOString(),
          });
          await executeTask(task);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`[watch] GitHub poll (${label}) skipped: ${msg.split(/\r?\n/)[0]}`);
      }
    };

    log(`[watch] 🏷️  Polling GitHub issues with label "${label}" every ${Math.round(pollMs / 1000)}s`);
    timers.push(setInterval(() => void pollOnce(), pollMs));
  }

  // Schedule cron interval triggers
  for (const trig of triggers.filter((t) => t.type === "cron")) {
    const schedule = typeof trig.match?.schedule === "string" ? trig.match.schedule : "30m";
    const intervalMs = parseTriggerIntervalMs(schedule);
    log(`[watch] ⏰ Cron trigger scheduled every ${Math.round(intervalMs / 1000)}s (${schedule})`);
    timers.push(
      setInterval(() => {
        const task = TaskSchema.parse({
          id: `cron_${randomUUID().slice(0, 8)}`,
          type: "cron",
          title: `Scheduled run (${schedule}) for ${factoryName}`,
          description: `Triggered automatically by cron schedule "${schedule}"`,
          payload: { schedule },
          createdAt: new Date().toISOString(),
        });
        void executeTask(task).catch((err) => {
          log(`[watch] Cron run error: ${err instanceof Error ? err.message : String(err)}`);
        });
      }, intervalMs),
    );
  }

  if (triggers.length === 0 || triggers.every((t) => t.type === "manual")) {
    log(
      `${ui.yellow("[watch]")} Only "manual" trigger configured in ${path.basename(factoryName)}. Add a webhook, github-issue-labeled, or cron trigger via \`factory add trigger\`.`,
    );
  }

  return {
    port: listeningPort,
    triggers,
    preventSleepActive,
    stop: async () => {
      for (const t of timers) clearInterval(t);
      if (caffeinateProc && !caffeinateProc.killed) {
        caffeinateProc.kill("SIGTERM");
      }
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
    },
  };
}
