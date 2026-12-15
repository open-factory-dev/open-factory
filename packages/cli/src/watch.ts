import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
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
import { glyph, ui } from "./prompts.js";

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

function sha256Text(text: string): string {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

export function computeCompactDiff(prevText: string | undefined, nextText: string, maxLines = 40): string {
  if (!prevText) {
    const lines = nextText.trim().split(/\r?\n/).slice(0, maxLines);
    return lines.map((l) => `+ ${l}`).join("\n");
  }
  const prevSet = new Set(prevText.split(/\r?\n/));
  const nextLines = nextText.split(/\r?\n/);
  const nextSet = new Set(nextLines);
  const removed = prevText
    .split(/\r?\n/)
    .filter((l) => l.trim() && !nextSet.has(l))
    .slice(0, Math.floor(maxLines / 2))
    .map((l) => `- ${l}`);
  const added = nextLines
    .filter((l) => l.trim() && !prevSet.has(l))
    .slice(0, Math.ceil(maxLines / 2))
    .map((l) => `+ ${l}`);
  return [...removed, ...added].join("\n") || "(content hash changed)";
}

export interface WatchStateStore {
  urls: Record<string, { hash: string; etag?: string; lastModified?: string; content?: string }>;
  git: Record<string, string>;
  files: Record<string, { hash: string; content?: string }>;
}

async function loadWatchState(statePath?: string): Promise<WatchStateStore> {
  if (!statePath || !existsSync(statePath)) {
    return { urls: {}, git: {}, files: {} };
  }
  try {
    const parsed = JSON.parse(await readFile(statePath, "utf8")) as Partial<WatchStateStore>;
    return {
      urls: parsed.urls ?? {},
      git: parsed.git ?? {},
      files: parsed.files ?? {},
    };
  } catch {
    return { urls: {}, git: {}, files: {} };
  }
}

async function saveWatchState(statePath: string | undefined, state: WatchStateStore): Promise<void> {
  if (!statePath) return;
  await mkdir(path.dirname(statePath), { recursive: true });
  await writeFile(statePath, JSON.stringify(state, null, 2), "utf8");
}

export async function checkUrlForChange(params: {
  url: string;
  authEnv?: string;
  triggerOnFirst?: boolean;
  state: WatchStateStore;
  fetchImpl?: typeof fetch;
}): Promise<{ changed: boolean; task?: Task }> {
  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  const prev = params.state.urls[params.url];
  const headers: Record<string, string> = {};
  if (prev?.etag) headers["if-none-match"] = prev.etag;
  if (prev?.lastModified) headers["if-modified-since"] = prev.lastModified;
  if (params.authEnv && process.env[params.authEnv]) {
    headers["authorization"] = `Bearer ${process.env[params.authEnv]}`;
  }

  const res = await fetchFn(params.url, { headers });
  if (res.status === 304) return { changed: false };
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${params.url}`);
  }

  const body = await res.text();
  const nextHash = sha256Text(body);
  const etag = res.headers.get("etag") ?? undefined;
  const lastModified = res.headers.get("last-modified") ?? undefined;

  if (prev && prev.hash === nextHash) {
    params.state.urls[params.url] = { ...prev, etag: etag ?? prev.etag, lastModified: lastModified ?? prev.lastModified };
    return { changed: false };
  }

  const isFirstObservation = !prev;
  const diff = computeCompactDiff(prev?.content, body);
  params.state.urls[params.url] = {
    hash: nextHash,
    etag,
    lastModified,
    content: body.slice(0, 64_000),
  };

  if (isFirstObservation && !params.triggerOnFirst) {
    return { changed: false };
  }

  const task = TaskSchema.parse({
    id: `url_${randomUUID().slice(0, 10)}`,
    type: "url-changed",
    title: `URL changed: ${params.url}`,
    description: `Detected content change at ${params.url}\n\nDiff:\n${diff}`,
    payload: {
      url: params.url,
      previousHash: prev?.hash,
      currentHash: nextHash,
      diff,
      content: body.slice(0, 32_000),
    },
    createdAt: new Date().toISOString(),
  });
  return { changed: true, task };
}

export async function checkGitRefForChange(params: {
  repo: string;
  branch: string;
  triggerOnFirst?: boolean;
  state: WatchStateStore;
}): Promise<{ changed: boolean; task?: Task }> {
  const refSpec = params.branch === "HEAD" ? "HEAD" : `refs/heads/${params.branch}`;
  const { stdout } = await execFileAsync("git", ["ls-remote", params.repo, refSpec], {
    timeout: 15_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  const firstLine = stdout.trim().split(/\r?\n/)[0] ?? "";
  const sha = firstLine.split(/\s+/)[0];
  if (!sha || !/^[0-9a-f]{40}$/i.test(sha)) {
    return { changed: false };
  }

  const key = `${params.repo}#${params.branch}`;
  const prevSha = params.state.git[key];
  if (prevSha === sha) return { changed: false };

  params.state.git[key] = sha;
  if (!prevSha && !params.triggerOnFirst) {
    return { changed: false };
  }

  const shortSha = sha.slice(0, 8);
  const task = TaskSchema.parse({
    id: `git_${shortSha}_${randomUUID().slice(0, 6)}`,
    type: "git-updated",
    title: `New commit on ${params.branch} (${shortSha})`,
    description: `Branch "${params.branch}" in ${params.repo} moved from ${prevSha ? prevSha.slice(0, 8) : "(initial)"} to ${shortSha}.`,
    payload: {
      repo: params.repo,
      branch: params.branch,
      previousSha: prevSha,
      currentSha: sha,
    },
    createdAt: new Date().toISOString(),
  });
  return { changed: true, task };
}

async function snapshotLocalPathText(absPath: string): Promise<string> {
  const info = await stat(absPath);
  if (info.isFile()) {
    return readFile(absPath, "utf8");
  }
  const entries = (await readdir(absPath, { withFileTypes: true }))
    .filter((e) => !e.name.startsWith(".") && e.name !== "node_modules")
    .sort((a, b) => a.name.localeCompare(b.name));
  const chunks: string[] = [];
  for (const entry of entries) {
    const full = path.join(absPath, entry.name);
    if (entry.isFile()) {
      const content = await readFile(full, "utf8").catch(() => "");
      chunks.push(`--- ${entry.name} ---\n${content}`);
    }
  }
  return chunks.join("\n\n");
}

export async function checkPathForChange(params: {
  targetPath: string;
  triggerOnFirst?: boolean;
  state: WatchStateStore;
}): Promise<{ changed: boolean; task?: Task }> {
  const absPath = path.resolve(params.targetPath);
  if (!existsSync(absPath)) return { changed: false };

  const content = await snapshotLocalPathText(absPath);
  const nextHash = sha256Text(content);
  const prev = params.state.files[absPath];
  if (prev && prev.hash === nextHash) return { changed: false };

  const isFirst = !prev;
  const diff = computeCompactDiff(prev?.content, content);
  params.state.files[absPath] = { hash: nextHash, content: content.slice(0, 64_000) };

  if (isFirst && !params.triggerOnFirst) {
    return { changed: false };
  }

  const rel = path.relative(process.cwd(), absPath) || absPath;
  const task = TaskSchema.parse({
    id: `file_${randomUUID().slice(0, 10)}`,
    type: "file-changed",
    title: `File changed: ${rel}`,
    description: `Detected local change in ${rel}\n\nDiff:\n${diff}`,
    payload: {
      path: absPath,
      relativePath: rel,
      previousHash: prev?.hash,
      currentHash: nextHash,
      diff,
      content: content.slice(0, 32_000),
    },
    createdAt: new Date().toISOString(),
  });
  return { changed: true, task };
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
  stateDir?: string;
  channelOverride?: string;
  enableProxy?: boolean;
  allowUnsafeLocal?: boolean;
  requireIsolatedRuntime?: boolean;
  requireGates?: boolean;
  port?: number;
  pollIntervalMs?: number;
  preventSleep?: boolean;
  fetchImpl?: typeof fetch;
  onLog?: (msg: string) => void;
  onTaskRun?: (task: Task) => Promise<RunSummary>;
}

export interface WatchDaemonHandle {
  port?: number;
  triggers: TriggerConfig[];
  preventSleepActive: boolean;
  pollAllOnce: () => Promise<void>;
  stop: () => Promise<void>;
}

/**
 * Lightweight local Trigger Watcher (`factory watch`) supporting:
 * - `webhook` HTTP POST trigger (+ `POST /resume` for async approvals)
 * - `github-issue-labeled` poller via `gh issue list`
 * - `url-watch` HTTP(S) link / API / doc change observer (ETag + sha256 diff, zero LLM cost while unchanged)
 * - `git-watch` remote branch commit observer (`git ls-remote`)
 * - `file-watch` local file/directory change observer
 * - `cron` interval scheduler
 * - `--prevent-sleep` via macOS `caffeinate -is`
 */
export async function startWatchDaemon(opts: WatchDaemonOptions): Promise<WatchDaemonHandle> {
  const log = opts.onLog ?? ((msg: string) => console.log(msg));
  const factoryName = opts.ir.factory.metadata.name;
  const triggers = opts.ir.factory.config.triggers;
  const timers: NodeJS.Timeout[] = [];
  const pollers: Array<() => Promise<void>> = [];
  const channelStops: Array<() => Promise<void> | void> = [];
  const seenIssueNumbers = new Set<number>();

  const watchStatePath = opts.stateDir ? path.join(opts.stateDir, "watch-state.json") : undefined;
  const watchState = await loadWatchState(watchStatePath);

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
      log(`[watch] ${glyph.active} Triggered "${factoryName}" for task "${task.title}" (${task.id})`);
      const summary = await opts.engine.run(opts.ir, task, {
        repoPath: opts.repoPath,
        enableProxy: opts.enableProxy,
        channelOverride: opts.channelOverride,
        allowUnsafeLocal: opts.allowUnsafeLocal,
        requireIsolatedRuntime: opts.requireIsolatedRuntime,
        requireGates: opts.requireGates,
        onEvent: (ev) => {
          const prefix = ev.stepId ? `[${ev.runId} | ${ev.stepId}]` : `[${ev.runId}]`;
          log(`${prefix} ${ev.message}`);
        },
      });
      log(`[watch] ${glyph.done} Finished ${summary.run.id}: ${summary.run.status}`);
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
      log(`[watch] ${glyph.ok} macOS caffeinate active (preventing idle/system sleep on AC power)`);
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
            revise?: boolean;
            feedback?: string;
            answer?: string;
            response?: Record<string, unknown>;
          };
          const summary = await opts.engine.resume(
            body.runId,
            body.token,
            body.approved !== false,
            {
              enableProxy: opts.enableProxy,
              channelOverride: opts.channelOverride,
              allowUnsafeLocal: opts.allowUnsafeLocal,
              requireIsolatedRuntime: opts.requireIsolatedRuntime,
              requireGates: opts.requireGates,
              responsePayload: body.response ?? body.answer,
              revise: body.revise,
              feedback: body.feedback,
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
      log(`[watch] webhook  http://127.0.0.1:${listeningPort}${p}`);
    }
    log(`[watch] resume   http://127.0.0.1:${listeningPort}/resume`);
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
          cwd: opts.repoPath && !/^(https?|ssh|git|file):\/\//i.test(opts.repoPath) ? opts.repoPath : process.cwd(),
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
        log(`[watch] github-issue (${label}) skipped: ${msg.split(/\r?\n/)[0]}`);
      }
    };

    pollers.push(pollOnce);
    log(`[watch] github-issue  label="${label}" every ${Math.round(pollMs / 1000)}s`);
    timers.push(setInterval(() => void pollOnce(), pollMs));
  }

  // Poll url-watch triggers (links, docs, RSS, JSON APIs)
  for (const trig of triggers.filter((t) => t.type === "url-watch")) {
    const targetUrl = typeof trig.match?.url === "string" ? trig.match.url : "";
    if (!targetUrl) continue;
    const intervalMs = opts.pollIntervalMs ?? parseTriggerIntervalMs(
      typeof trig.match?.interval === "string" ? trig.match.interval : "5m",
      5 * 60_000,
    );
    const authEnv = typeof trig.match?.authEnv === "string" ? trig.match.authEnv : undefined;
    const triggerOnFirst = trig.match?.triggerOnFirst === "true";

    const pollOnce = async () => {
      try {
        const res = await checkUrlForChange({
          url: targetUrl,
          authEnv,
          triggerOnFirst,
          state: watchState,
          fetchImpl: opts.fetchImpl,
        });
        await saveWatchState(watchStatePath, watchState);
        if (res.changed && res.task) {
          await executeTask(res.task);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`[watch] url-watch (${targetUrl}) error: ${msg}`);
      }
    };

    pollers.push(pollOnce);
    log(`[watch] url-watch  ${targetUrl} every ${Math.round(intervalMs / 1000)}s`);
    // Capture initial baseline immediately (or fire if triggerOnFirst=true)
    void pollOnce();
    timers.push(setInterval(() => void pollOnce(), intervalMs));
  }

  // Poll git-watch triggers (remote branch commits)
  for (const trig of triggers.filter((t) => t.type === "git-watch")) {
    const repo = typeof trig.match?.repo === "string" ? trig.match.repo : opts.repoPath;
    if (!repo) continue;
    const branch = typeof trig.match?.branch === "string" ? trig.match.branch : "main";
    const intervalMs = opts.pollIntervalMs ?? parseTriggerIntervalMs(
      typeof trig.match?.interval === "string" ? trig.match.interval : "2m",
      2 * 60_000,
    );
    const triggerOnFirst = trig.match?.triggerOnFirst === "true";

    const pollOnce = async () => {
      try {
        const res = await checkGitRefForChange({
          repo,
          branch,
          triggerOnFirst,
          state: watchState,
        });
        await saveWatchState(watchStatePath, watchState);
        if (res.changed && res.task) {
          await executeTask(res.task);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`[watch] git-watch (${repo}#${branch}) error: ${msg.split(/\r?\n/)[0]}`);
      }
    };

    pollers.push(pollOnce);
    log(`[watch] git-watch  ${repo}#${branch} every ${Math.round(intervalMs / 1000)}s`);
    void pollOnce();
    timers.push(setInterval(() => void pollOnce(), intervalMs));
  }

  // Poll file-watch triggers (local file or directory)
  for (const trig of triggers.filter((t) => t.type === "file-watch")) {
    const targetPath = typeof trig.match?.path === "string" ? trig.match.path : "";
    if (!targetPath) continue;
    const intervalMs = opts.pollIntervalMs ?? parseTriggerIntervalMs(
      typeof trig.match?.interval === "string" ? trig.match.interval : "5s",
      5_000,
    );
    const triggerOnFirst = trig.match?.triggerOnFirst === "true";

    const pollOnce = async () => {
      try {
        const res = await checkPathForChange({
          targetPath,
          triggerOnFirst,
          state: watchState,
        });
        await saveWatchState(watchStatePath, watchState);
        if (res.changed && res.task) {
          await executeTask(res.task);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`[watch] file-watch (${targetPath}) error: ${msg}`);
      }
    };

    pollers.push(pollOnce);
    log(`[watch] file-watch  ${targetPath} every ${Math.round(intervalMs / 1000)}s`);
    void pollOnce();
    timers.push(setInterval(() => void pollOnce(), intervalMs));
  }

  // Schedule cron interval triggers
  for (const trig of triggers.filter((t) => t.type === "cron")) {
    const schedule = typeof trig.match?.schedule === "string" ? trig.match.schedule : "30m";
    const intervalMs = parseTriggerIntervalMs(schedule);
    log(`[watch] cron  every ${Math.round(intervalMs / 1000)}s (${schedule})`);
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

  // Attach bidirectional HumanChannel.listen() listeners for approve steps used by this factory
  const activeChannelNames = new Set<string>();
  for (const step of opts.ir.factory.config.workflow.steps) {
    if (step.kind === "approve") {
      activeChannelNames.add(opts.channelOverride ?? step.worker);
    }
  }
  for (const chName of activeChannelNames) {
    const channel = opts.engine.plugins.channels?.get(chName);
    if (!channel?.listen) continue;
    try {
      const unsub = await channel.listen(async (resp) => {
        log(
          `[watch] ${glyph.active} Channel "${chName}" received "${resp.decision}" for ${resp.runId}${resp.actor ? ` (by ${resp.actor})` : ""}`,
        );
        try {
          const summary = await opts.engine.resume(
            resp.runId,
            resp.resumeToken,
            resp.decision === "approve",
            {
              enableProxy: opts.enableProxy,
              channelOverride: opts.channelOverride,
              revise: resp.decision === "revise",
              feedback: resp.decision === "revise" ? resp.text : undefined,
              responsePayload: resp.decision === "approve" ? resp.text : undefined,
              onEvent: (ev) => {
                const prefix = ev.stepId ? `[${ev.runId} | ${ev.stepId}]` : `[${ev.runId}]`;
                log(`${prefix} ${ev.message}`);
              },
            },
          );
          log(`[watch] ${glyph.done} Resumed ${summary.run.id}: ${summary.run.status}`);
        } catch (err) {
          log(
            `[watch] Channel "${chName}" resume error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });
      if (unsub) channelStops.push(unsub);
      log(`[watch] channel  "${chName}" listening for approval replies`);
    } catch (err) {
      log(
        `[watch] Channel "${chName}" listener skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (triggers.length === 0 || triggers.every((t) => t.type === "manual")) {
    log(
      `${ui.yellow("[watch]")} Only "manual" trigger configured in ${path.basename(factoryName)}. Add a trigger via \`factory add trigger\`.`,
    );
  }

  return {
    port: listeningPort,
    triggers,
    preventSleepActive,
    pollAllOnce: async () => {
      for (const p of pollers) {
        await p();
      }
    },
    stop: async () => {
      for (const t of timers) clearInterval(t);
      for (const stopCh of channelStops) {
        await Promise.resolve(stopCh()).catch(() => undefined);
      }
      if (caffeinateProc && !caffeinateProc.killed) {
        caffeinateProc.kill("SIGTERM");
      }
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
    },
  };
}
