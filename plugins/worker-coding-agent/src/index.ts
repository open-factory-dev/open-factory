import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Digest, Task } from "@open-factory/spec";

const execFileAsync = promisify(execFile);

export type AgentBackend = "claude" | "codex" | "gemini" | "command";
export type AgentMode = "spec" | "plan" | "implement" | "review" | "custom";

export function isReadOnlyMode(mode: AgentMode): boolean {
  return mode !== "implement";
}

export function defaultOutputFileForMode(mode: AgentMode): string {
  switch (mode) {
    case "spec":
      return "spec.md";
    case "plan":
      return "plan.md";
    case "review":
      return "review.md";
    case "custom":
      return "output.md";
    case "implement":
      return "changes.patch";
  }
}

export interface UpstreamContext {
  spec?: string;
  plan?: string;
  answers?: string;
  feedback?: string;
  extraArtifacts: Record<string, string>;
}

function appendUpstreamContext(parts: string[], ctx?: UpstreamContext): void {
  if (!ctx) return;
  if (ctx.spec?.trim()) {
    parts.push("", "## Upstream Specification (spec.md)", ctx.spec.trim());
  }
  if (ctx.answers?.trim()) {
    parts.push("", "## Human Clarifications / Answers", ctx.answers.trim());
  }
  if (ctx.plan?.trim()) {
    parts.push("", "## Approved Implementation Plan (plan.md)", ctx.plan.trim());
  }
  for (const [name, content] of Object.entries(ctx.extraArtifacts)) {
    if (content.trim()) {
      parts.push("", `## Upstream Artifact (${name})`, content.trim());
    }
  }
}

export function buildSpecPrompt(
  task: Task,
  iteration = 1,
  ctx?: UpstreamContext,
  customInstructions?: string,
): string {
  const parts: string[] = [
    `You are a read-only product & engineering spec writer inside an isolated Software Factory sandbox (attempt #${iteration}).`,
    ``,
    `## Task / Requirement`,
    `Title: ${task.title}`,
    task.description ? `Description: ${task.description}` : "",
    Object.keys(task.payload).length > 0 ? `Payload:\n${JSON.stringify(task.payload, null, 2)}` : "",
  ];
  appendUpstreamContext(parts, ctx);
  parts.push(
    ``,
    `## Instructions`,
    customInstructions?.trim() ||
      [
        `- Inspect the repository (if present) in read-only mode; do NOT modify any files.`,
        `- Write a clear, concise Markdown specification covering:`,
        `  1. Problem statement & goals`,
        `  2. Functional requirements & acceptance criteria`,
        `  3. Edge cases & non-goals`,
        `  4. Open clarifying questions for a human reviewer (bulleted list, or "None" if unambiguous)`,
        `- Output ONLY the Markdown specification.`,
      ].join("\n"),
  );
  return parts.filter((line) => line !== "").join("\n");
}

export function buildReviewPrompt(
  task: Task,
  iteration = 1,
  ctx?: UpstreamContext,
  customInstructions?: string,
): string {
  const parts: string[] = [
    `You are a read-only code & security reviewer inside an isolated Software Factory sandbox (attempt #${iteration}).`,
    ``,
    `## Task`,
    `Title: ${task.title}`,
    task.description ? `Description: ${task.description}` : "",
  ];
  appendUpstreamContext(parts, ctx);
  parts.push(
    ``,
    `## Instructions`,
    customInstructions?.trim() ||
      [
        `- Inspect the repository and any upstream changes/plans in read-only mode; do NOT modify files.`,
        `- Produce a concise Markdown review covering: correctness, security issues, missing tests, and suggested improvements.`,
        `- Output ONLY the Markdown review.`,
      ].join("\n"),
  );
  return parts.filter((line) => line !== "").join("\n");
}

export function buildCustomPrompt(
  task: Task,
  iteration = 1,
  ctx?: UpstreamContext,
  customInstructions?: string,
): string {
  const parts: string[] = [
    `You are a read-only AI worker inside an isolated Software Factory sandbox (attempt #${iteration}).`,
    ``,
    `## Task`,
    `Title: ${task.title}`,
    task.description ? `Description: ${task.description}` : "",
    Object.keys(task.payload).length > 0 ? `Payload:\n${JSON.stringify(task.payload, null, 2)}` : "",
  ];
  appendUpstreamContext(parts, ctx);
  parts.push(
    ``,
    `## Instructions`,
    customInstructions?.trim() || "Analyze the task and upstream inputs in read-only mode and output a concise Markdown artifact.",
  );
  return parts.filter((line) => line !== "").join("\n");
}

export interface AgentRunMetrics {
  agent: AgentBackend;
  mode: AgentMode;
  model?: string;
  toolCalls?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  changedFiles: string[];
}

export function buildPlannerPrompt(
  task: Task,
  iteration = 1,
  ctx?: UpstreamContext,
  customInstructions?: string,
): string {
  const parts: string[] = [
    `You are a read-only planning worker inside an isolated Software Factory sandbox (attempt #${iteration}).`,
    ``,
    `## Task`,
    `Title: ${task.title}`,
    task.description ? `Description: ${task.description}` : "",
    Object.keys(task.payload).length > 0
      ? `Payload:\n${JSON.stringify(task.payload, null, 2)}`
      : "",
  ];
  appendUpstreamContext(parts, ctx);
  parts.push(
    ``,
    `## Instructions`,
    customInstructions?.trim() ||
      [
        `- Inspect the repository files (read-only; do NOT modify any files).`,
        `- Produce a concise, actionable Markdown implementation plan covering:`,
        `  1. Root cause / goal summary`,
        `  2. Exact files and functions to modify`,
        `  3. Edge cases to handle`,
        `  4. Verification / test strategy`,
        `- Output ONLY the Markdown plan.`,
      ].join("\n"),
  );
  return parts.filter((line) => line !== "").join("\n");
}

export function buildAgentPrompt(
  task: Task,
  feedback?: string,
  iteration = 1,
  approvedPlan?: string,
  ctx?: UpstreamContext,
  customInstructions?: string,
): string {
  const parts: string[] = [
    `You are an autonomous coding worker inside an isolated Software Factory sandbox (attempt #${iteration}).`,
    ``,
    `## Task`,
    `Title: ${task.title}`,
    task.description ? `Description: ${task.description}` : "",
    Object.keys(task.payload).length > 0
      ? `Payload:\n${JSON.stringify(task.payload, null, 2)}`
      : "",
  ];

  if (ctx?.spec?.trim()) {
    parts.push("", "## Specification (spec.md)", ctx.spec.trim());
  }
  if (ctx?.answers?.trim()) {
    parts.push("", "## Human Clarifications / Answers", ctx.answers.trim());
  }

  const effectivePlan = approvedPlan ?? ctx?.plan;
  if (effectivePlan && effectivePlan.trim().length > 0) {
    parts.push(
      ``,
      `## Approved Implementation Plan`,
      `Follow this plan produced by the upstream planning step:`,
      effectivePlan.trim(),
    );
  }

  parts.push(
    ``,
    `## Rules`,
    customInstructions?.trim() ||
      [
        `- Edit the files in the current git repository workspace directly.`,
        `- Keep changes minimal, clean, and strictly focused on the task.`,
        `- Run any existing unit tests in the repo to verify your changes before finishing.`,
        `- Do NOT commit changes; leave your edits in the working tree so the factory can export a clean git diff.`,
      ].join("\n"),
  );

  if (feedback && feedback.trim().length > 0) {
    parts.push(
      ``,
      `## Previous Out-of-Band Verification Feedback`,
      `Your previous attempt failed independent verification with the following sanitized summary. Fix the root cause:`,
      feedback.trim(),
    );
  }

  return parts.filter((line) => line !== "").join("\n");
}

function runCommand(params: {
  cmd: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(params.cmd, params.args, {
      cwd: params.cwd,
      env: params.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let stdoutBuf = "";
    let stderrBuf = "";

    const drainLines = (buf: string, cb: ((line: string) => void) | undefined, flushAll: boolean): string => {
      if (!cb) return "";
      const parts = buf.split(/\r?\n/);
      const rem = flushAll ? "" : (parts.pop() ?? "");
      for (const line of parts) {
        if (line.trim()) cb(line);
      }
      return rem;
    };

    child.stdout.on("data", (d: Buffer) => {
      const text = d.toString("utf8");
      stdout += text;
      stdoutBuf = drainLines(stdoutBuf + text, params.onStdoutLine, false);
    });
    child.stderr.on("data", (d: Buffer) => {
      const text = d.toString("utf8");
      stderr += text;
      stderrBuf = drainLines(stderrBuf + text, params.onStderrLine, false);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      drainLines(stdoutBuf, params.onStdoutLine, true);
      drainLines(stderrBuf, params.onStderrLine, true);
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

function truncateLine(text: string, maxLen = 110): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > maxLen ? `${single.slice(0, maxLen - 1)}…` : single;
}

function relativizeRepoPath(value: string, repoDir: string): string {
  if (!repoDir) return value;
  const prefix = repoDir.endsWith(path.sep) ? repoDir : `${repoDir}${path.sep}`;
  if (value.startsWith(prefix)) return value.slice(prefix.length);
  if (value === repoDir) return ".";
  return value;
}

function formatToolCallSummary(name: string, input: Record<string, unknown> | undefined, repoDir: string): string {
  if (!input || typeof input !== "object") return `→ ${name}`;
  const fp = typeof input.file_path === "string"
    ? relativizeRepoPath(input.file_path, repoDir)
    : typeof input.path === "string"
      ? relativizeRepoPath(input.path, repoDir)
      : undefined;

  if (name === "Read" || name === "Edit" || name === "Write" || name === "MultiEdit") {
    return `→ ${name} ${fp ?? ""}`.trim();
  }
  if (name === "Glob") {
    const pat = typeof input.pattern === "string" ? input.pattern : "";
    return `→ Glob ${pat}${fp ? ` in ${fp}` : ""}`.trim();
  }
  if (name === "Grep") {
    const pat = typeof input.pattern === "string" ? `"${truncateLine(input.pattern, 50)}"` : "";
    return `→ Grep ${pat}${fp ? ` in ${fp}` : ""}`.trim();
  }
  if (name === "Bash") {
    const cmd = typeof input.command === "string" ? truncateLine(input.command, 85) : "";
    return `→ Bash ${cmd}`.trim();
  }
  const compact = truncateLine(JSON.stringify(input), 80);
  return `→ ${name} ${compact}`;
}

/**
 * Formats a single NDJSON line from `claude --output-format stream-json --verbose`
 * into zero or more human-readable live activity lines.
 */
export function formatClaudeStreamEvent(line: string, repoDir = ""): string[] {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return [];
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return [];
  }

  const out: string[] = [];
  if (ev.type === "system" && ev.subtype === "init") {
    const model = typeof ev.model === "string" ? ev.model : "claude";
    const tools = Array.isArray(ev.tools) ? (ev.tools as string[]).join(",") : "";
    out.push(`[claude] model=${model}${tools ? ` · tools=${tools}` : ""}`);
    return out;
  }

  if (ev.type === "assistant" && ev.message && typeof ev.message === "object") {
    const content = (ev.message as { content?: unknown }).content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "tool_use" && typeof b.name === "string") {
          out.push(
            `[claude] ${formatToolCallSummary(b.name, b.input as Record<string, unknown> | undefined, repoDir)}`,
          );
        } else if (b.type === "text" && typeof b.text === "string") {
          const firstLine = b.text
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find((l) => l.length > 0 && !l.startsWith("```"));
          if (firstLine) {
            out.push(`[claude] ${truncateLine(firstLine, 120)}`);
          }
        }
      }
    }
    return out;
  }

  if (ev.type === "user" && ev.message && typeof ev.message === "object") {
    const content = (ev.message as { content?: unknown }).content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "tool_result" && b.is_error === true) {
          const msg =
            typeof b.content === "string"
              ? truncateLine(b.content, 110)
              : truncateLine(JSON.stringify(b.content ?? ""), 110);
          out.push(`[claude] ! tool error: ${msg}`);
        }
      }
    }
    return out;
  }

  if (ev.type === "result") {
    const turns = typeof ev.num_turns === "number" ? `${ev.num_turns} turn${ev.num_turns === 1 ? "" : "s"}` : undefined;
    const cost =
      typeof ev.total_cost_usd === "number"
        ? `$${ev.total_cost_usd.toFixed(4)}`
        : typeof ev.cost_usd === "number"
          ? `$${ev.cost_usd.toFixed(4)}`
          : undefined;
    const usage = ev.usage as { input_tokens?: number; output_tokens?: number } | undefined;
    const tokens =
      usage && (usage.input_tokens !== undefined || usage.output_tokens !== undefined)
        ? `${usage.input_tokens ?? 0} in / ${usage.output_tokens ?? 0} out`
        : undefined;
    const summary = [turns, cost, tokens].filter(Boolean).join(" · ");
    out.push(`[claude] done${summary ? ` (${summary})` : ""}`);
  }

  return out;
}

export function parseClaudeJsonOutput(stdout: string): Partial<AgentRunMetrics> & { resultText?: string } {
  const trimmed = stdout.trim();
  if (!trimmed) return {};
  const lines = trimmed.split(/\r?\n/).filter(Boolean);

  // First prefer an explicit stream-json `type: "result"` event; otherwise fall back to last valid JSON object
  let fallback: (Partial<AgentRunMetrics> & { resultText?: string }) | undefined;
  let lastAssistantText = "";

  for (let i = 0; i < lines.length; i++) {
    try {
      const obj = JSON.parse(lines[i]!) as {
        type?: string;
        result?: string;
        total_cost_usd?: number;
        cost_usd?: number;
        num_turns?: number;
        model?: string;
        modelUsage?: Record<string, { inputTokens?: number; outputTokens?: number }>;
        usage?: { input_tokens?: number; output_tokens?: number };
        message?: { content?: Array<{ type?: string; text?: string }> };
      };

      if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
        const textParts = obj.message.content
          .filter((b) => b.type === "text" && typeof b.text === "string")
          .map((b) => b.text!);
        if (textParts.length > 0) {
          lastAssistantText = textParts.join("\n\n");
        }
      }

      const firstModelKey = obj.modelUsage ? Object.keys(obj.modelUsage)[0] : undefined;
      const modelUsageEntry = firstModelKey ? obj.modelUsage?.[firstModelKey] : undefined;
      const extracted: Partial<AgentRunMetrics> & { resultText?: string } = {
        resultText: typeof obj.result === "string" ? obj.result : undefined,
        model: obj.model ?? firstModelKey,
        toolCalls: obj.num_turns,
        inputTokens: obj.usage?.input_tokens ?? modelUsageEntry?.inputTokens,
        outputTokens: obj.usage?.output_tokens ?? modelUsageEntry?.outputTokens,
        costUsd: obj.total_cost_usd ?? obj.cost_usd,
      };

      if (obj.type === "result") {
        return {
          ...extracted,
          resultText: extracted.resultText || lastAssistantText || undefined,
        };
      }
      if (extracted.resultText !== undefined || extracted.costUsd !== undefined || extracted.model !== undefined) {
        fallback = extracted;
      }
    } catch {
      // ignore non-JSON lines
    }
  }
  return fallback ?? (lastAssistantText ? { resultText: lastAssistantText } : {});
}

function formatClaudeError(res: { exitCode: number; stdout: string; stderr: string }): string {
  let detail = "";
  try {
    const last = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (last?.startsWith("{")) {
      const parsed = JSON.parse(last) as { result?: string; error?: string };
      detail = parsed.result || parsed.error || res.stdout.trim();
    } else {
      detail = res.stdout.trim();
    }
  } catch {
    detail = res.stdout.trim();
  }
  const combined = [detail, res.stderr.trim()].filter(Boolean).join(" | ");
  return `claude CLI failed (exit ${res.exitCode}): ${combined}`;
}

/**
 * Starts a local `127.0.0.1` HTTP server that forwards every request over a mounted
 * Unix Domain Socket (`FACTORY_PROXY_UDS`) to the host Control-Plane LLM Proxy.
 * Allows coding agents inside `--network=none` Docker containers to call LLMs
 * with zero direct internet access and zero raw API keys in the container.
 */
async function startLocalUdsBridge(
  socketPath: string,
): Promise<{ baseUrl: string; stop: () => Promise<void> }> {
  const srv: Server = createServer((req, res) => {
    const upstream = httpRequest(
      {
        socketPath,
        path: req.url ?? "/",
        method: req.method ?? "POST",
        headers: req.headers,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    upstream.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
      }
      res.end(JSON.stringify({ error: `UDS proxy bridge error: ${err.message}` }));
    });
    req.pipe(upstream);
  });

  const port = await new Promise<number>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      resolve(addr && typeof addr === "object" ? addr.port : 0);
    });
  });

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    stop: async () => {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    },
  };
}

export async function runCodingAgentWorker(params: {
  inputDir: string;
  outputDir: string;
  iteration?: number;
  mode?: AgentMode;
  readOnly?: boolean;
  agent?: AgentBackend;
  agentCmd?: string;
  model?: string;
  promptFile?: string;
  outputFile?: string;
}): Promise<{ outputPath: string; tracePath: string; metrics: AgentRunMetrics }> {
  const iteration = params.iteration ?? Number(process.env.FACTORY_ITERATION ?? "1");
  const validModes: AgentMode[] = ["spec", "plan", "implement", "review", "custom"];
  const envMode = process.env.FACTORY_MODE as AgentMode | undefined;
  const declaredOutputs = (process.env.FACTORY_STEP_OUTPUTS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const firstOutput = declaredOutputs[0];
  const outputsSuggestPatch =
    declaredOutputs.length === 0 ||
    declaredOutputs.some((o) => o === "changes" || o === "patch" || o.endsWith(".patch") || o.endsWith(".diff"));

  // Determine read-only vs repo-edit cleanly without requiring --mode:
  // 1) Explicit readOnly flag/env, 2) Legacy --mode / FACTORY_MODE, 3) Inferred from declared outputs
  const explicitMode = params.mode ?? (envMode && validModes.includes(envMode) ? envMode : undefined);
  const envReadOnly = process.env.FACTORY_READ_ONLY;
  const readOnly: boolean =
    params.readOnly !== undefined
      ? params.readOnly
      : envReadOnly === "true"
        ? true
        : envReadOnly === "false"
          ? false
          : explicitMode
            ? isReadOnlyMode(explicitMode)
            : !outputsSuggestPatch;

  const mode: AgentMode =
    explicitMode ??
    (!readOnly
      ? "implement"
      : firstOutput === "spec"
        ? "spec"
        : firstOutput === "plan"
          ? "plan"
          : firstOutput === "review"
            ? "review"
            : "custom");

  const taskPath = path.join(params.inputDir, "task.json");
  const repoBundlePath = path.join(params.inputDir, "repo.bundle");
  const hasRepo = existsSync(repoBundlePath);

  if (!existsSync(taskPath)) {
    throw new Error(`Missing required input: ${taskPath}`);
  }
  if (!readOnly && !hasRepo) {
    throw new Error(
      `Missing required input: ${repoBundlePath} (pass --repo <path> to 'factory run')`,
    );
  }

  const task = JSON.parse(await readFile(taskPath, "utf8")) as Task;

  // Automatically load all upstream text/markdown/json artifacts from /factory/in
  const readIfExists = async (...names: string[]): Promise<string | undefined> => {
    for (const n of names) {
      const p = path.join(params.inputDir, n);
      if (existsSync(p)) return readFile(p, "utf8");
    }
    return undefined;
  };

  const feedback = await readIfExists("feedback.txt");
  const specText = await readIfExists("spec.md", "spec");
  const approvedPlan = await readIfExists("plan.md", "plan");
  const answersText = await readIfExists("answers.json", "answers.txt", "answers");

  const knownFiles = new Set([
    "task.json",
    "repo.bundle",
    "feedback.txt",
    "spec.md",
    "spec",
    "plan.md",
    "plan",
    "answers.json",
    "answers.txt",
    "answers",
  ]);
  const extraArtifacts: Record<string, string> = {};
  for (const file of (await readdir(params.inputDir)).sort()) {
    if (knownFiles.has(file)) continue;
    if (!/\.(md|txt|json|patch|diff)$/i.test(file)) continue;
    extraArtifacts[file] = await readFile(path.join(params.inputDir, file), "utf8");
  }

  const upstream: UpstreamContext = {
    spec: specText,
    plan: approvedPlan,
    answers: answersText,
    feedback,
    extraArtifacts,
  };

  const promptBaseDir = process.env.FACTORY_WORKSPACE_ROOT ?? process.cwd();
  const promptFileRef = params.promptFile ?? process.env.FACTORY_PROMPT_FILE;
  const stepPrompt = process.env.FACTORY_STEP_PROMPT?.trim();

  let customInstructions: string | undefined;
  if (promptFileRef) {
    const resolvedPromptPath = path.resolve(promptBaseDir, promptFileRef);
    if (existsSync(resolvedPromptPath)) {
      customInstructions = await readFile(resolvedPromptPath, "utf8");
    }
  } else if (stepPrompt) {
    // Allow step.prompt to be either a relative file path (./prompts/spec.md) or plain-English inline text
    const looksLikePath =
      stepPrompt.startsWith("./") ||
      stepPrompt.startsWith("../") ||
      stepPrompt.startsWith("/");
    if (looksLikePath && existsSync(path.resolve(promptBaseDir, stepPrompt))) {
      customInstructions = await readFile(path.resolve(promptBaseDir, stepPrompt), "utf8");
    } else {
      customInstructions = stepPrompt;
    }
  }

  const prompt =
    mode === "spec"
      ? buildSpecPrompt(task, iteration, upstream, customInstructions)
      : mode === "plan"
        ? buildPlannerPrompt(task, iteration, upstream, customInstructions)
        : mode === "review"
          ? buildReviewPrompt(task, iteration, upstream, customInstructions)
          : mode === "custom"
            ? buildCustomPrompt(task, iteration, upstream, customInstructions)
            : buildAgentPrompt(task, feedback, iteration, approvedPlan, upstream, customInstructions);
  const promptHash = `sha256:${createHash("sha256").update(prompt).digest("hex")}` as Digest;

  const backend =
    params.agent ??
    (process.env.FACTORY_AGENT as AgentBackend | undefined) ??
    (typeof task.payload.agent === "string" ? (task.payload.agent as AgentBackend) : undefined) ??
    "claude";

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "open-factory-agent-ws-"));
  const repoDir = path.join(tmpRoot, "repo");
  let udsBridge: { baseUrl: string; stop: () => Promise<void> } | undefined;

  try {
    if (hasRepo) {
      await execFileAsync("git", ["clone", repoBundlePath, repoDir]);
    } else {
      await mkdir(repoDir, { recursive: true });
    }

    let parsedMetrics: Partial<AgentRunMetrics> & { resultText?: string } = {};
    let rawTextOutput = "";

    const proxyUdsEnv: Record<string, string> = {};
    const udsSock = process.env.FACTORY_PROXY_UDS;
    if (udsSock && existsSync(udsSock)) {
      udsBridge = await startLocalUdsBridge(udsSock);
      proxyUdsEnv["ANTHROPIC_BASE_URL"] = `${udsBridge.baseUrl}/anthropic`;
      proxyUdsEnv["OPENAI_BASE_URL"] = `${udsBridge.baseUrl}/openai/v1`;
      proxyUdsEnv["GEMINI_API_BASE"] = `${udsBridge.baseUrl}/gemini`;
    }

    const workerEnv: Record<string, string> = {
      ...(process.env as Record<string, string>),
      ...proxyUdsEnv,
      FACTORY_MODE: mode,
      FACTORY_PROMPT: prompt,
      FACTORY_ITERATION: String(iteration),
      FACTORY_FEEDBACK: feedback ?? "",
      FACTORY_PLAN: approvedPlan ?? "",
      FACTORY_SPEC: specText ?? "",
      FACTORY_ANSWERS: answersText ?? "",
      FACTORY_TASK_JSON: JSON.stringify(task),
    };

    const inferredReadOnlyFile = firstOutput
      ? firstOutput.includes(".")
        ? firstOutput
        : `${firstOutput}.md`
      : defaultOutputFileForMode(mode);
    const targetFileName =
      params.outputFile ??
      process.env.FACTORY_OUTPUT_FILE ??
      (readOnly ? inferredReadOnlyFile : "changes.patch");

    if (backend !== "command") {
      console.log(
        `[${backend}] starting (${readOnly ? "read-only" : "edit-repo"} · output: ${targetFileName})`,
      );
    }

    if (backend === "claude") {
      const args = [
        "-p",
        prompt,
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-mode",
        readOnly ? "plan" : "acceptEdits",
        "--allowedTools",
        readOnly ? "Read,Glob,Grep" : "Read,Edit,Write,Glob,Grep,Bash",
      ];
      const model = params.model ?? process.env.FACTORY_AGENT_MODEL;
      if (model) args.push("--model", model);

      const res = await runCommand({
        cmd: "claude",
        args,
        cwd: repoDir,
        env: workerEnv,
        onStdoutLine: (line) => {
          for (const msg of formatClaudeStreamEvent(line, repoDir)) {
            console.log(msg);
          }
        },
        onStderrLine: (line) => {
          console.log(`[claude:err] ${truncateLine(line, 140)}`);
        },
      });
      if (res.exitCode !== 0) {
        throw new Error(formatClaudeError(res));
      }
      parsedMetrics = parseClaudeJsonOutput(res.stdout);
      rawTextOutput = parsedMetrics.resultText ?? res.stdout.trim();
    } else if (backend === "codex") {
      const args = readOnly ? ["exec", prompt] : ["exec", "--full-auto", prompt];
      const res = await runCommand({
        cmd: "codex",
        args,
        cwd: repoDir,
        env: workerEnv,
        onStdoutLine: (line) => console.log(`[codex] ${truncateLine(line, 120)}`),
        onStderrLine: (line) => console.log(`[codex] ${truncateLine(line, 120)}`),
      });
      if (res.exitCode !== 0) {
        throw new Error(`codex CLI failed (exit ${res.exitCode}): ${res.stderr || res.stdout}`);
      }
      parsedMetrics = { model: params.model ?? process.env.FACTORY_AGENT_MODEL ?? "codex" };
      rawTextOutput = res.stdout.trim();
    } else if (backend === "gemini") {
      const res = await runCommand({
        cmd: "gemini",
        args: ["-p", prompt],
        cwd: repoDir,
        env: workerEnv,
        onStdoutLine: (line) => console.log(`[gemini] ${truncateLine(line, 120)}`),
        onStderrLine: (line) => console.log(`[gemini] ${truncateLine(line, 120)}`),
      });
      if (res.exitCode !== 0) {
        throw new Error(`gemini CLI failed (exit ${res.exitCode}): ${res.stderr || res.stdout}`);
      }
      parsedMetrics = { model: params.model ?? process.env.FACTORY_AGENT_MODEL ?? "gemini" };
      rawTextOutput = res.stdout.trim();
    } else if (backend === "command") {
      const customCmd = params.agentCmd ?? process.env.FACTORY_AGENT_CMD;
      if (!customCmd) {
        throw new Error(`FACTORY_AGENT=command requires FACTORY_AGENT_CMD to be set`);
      }
      const res = await runCommand({
        cmd: "/bin/sh",
        args: ["-c", customCmd],
        cwd: repoDir,
        env: workerEnv,
        onStderrLine: (line) => console.log(`[command] ${truncateLine(line, 120)}`),
      });
      if (res.exitCode !== 0) {
        throw new Error(
          `Custom agent command failed (exit ${res.exitCode}): ${res.stderr || res.stdout}`,
        );
      }
      const lines = res.stdout.trim().split(/\r?\n/);
      const lastLine = lines[lines.length - 1];
      if (lastLine?.startsWith("{")) {
        try {
          parsedMetrics = JSON.parse(lastLine) as Partial<AgentRunMetrics>;
          rawTextOutput = lines.slice(0, -1).join("\n").trim();
        } catch {
          rawTextOutput = res.stdout.trim();
        }
      } else {
        rawTextOutput = res.stdout.trim();
      }
    } else {
      throw new Error(`Unsupported coding agent backend: "${String(backend)}"`);
    }

    let outputPath: string;
    let changedFiles: string[] = [];

    if (readOnly) {
      const workspaceOutFile = path.join(repoDir, targetFileName);
      const finalText = existsSync(workspaceOutFile)
        ? await readFile(workspaceOutFile, "utf8")
        : rawTextOutput || `# ${mode} output for ${task.title}\n\n(No output emitted)\n`;
      outputPath = path.join(params.outputDir, targetFileName);
      await writeFile(outputPath, finalText, "utf8");
    } else {
      await execFileAsync("git", ["add", "-N", "."], { cwd: repoDir });
      const { stdout: diffText } = await execFileAsync("git", ["diff", "--binary"], {
        cwd: repoDir,
        maxBuffer: 20 * 1024 * 1024,
      });
      const { stdout: statusOut } = await execFileAsync("git", ["status", "--porcelain"], {
        cwd: repoDir,
      });
      changedFiles = statusOut
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => line.slice(3).trim());

      outputPath = path.join(params.outputDir, targetFileName);
      await writeFile(outputPath, diffText, "utf8");
    }

    const metrics: AgentRunMetrics = {
      agent: backend,
      mode,
      model: parsedMetrics.model ?? params.model ?? backend,
      toolCalls: parsedMetrics.toolCalls,
      inputTokens: parsedMetrics.inputTokens,
      outputTokens: parsedMetrics.outputTokens,
      costUsd: parsedMetrics.costUsd ?? 0,
      changedFiles,
    };

    const tracePath = path.join(params.outputDir, "trace.json");
    await writeFile(
      tracePath,
      JSON.stringify(
        {
          workerId: `coding-agent:${backend}:${mode}`,
          model: metrics.model,
          promptHash,
          toolCalls: metrics.toolCalls,
          inputTokens: metrics.inputTokens,
          outputTokens: metrics.outputTokens,
          costUsd: metrics.costUsd,
          changedFiles,
        },
        null,
        2,
      ),
      "utf8",
    );

    if (readOnly) {
      console.log(`[coding-agent:${backend}:${mode}] iteration=${iteration} wrote ${targetFileName}`);
    } else {
      console.log(
        `[coding-agent:${backend}] iteration=${iteration} edited ${changedFiles.length} file(s): ${changedFiles.join(", ") || "(no changes)"}`,
      );
    }

    return { outputPath, tracePath, metrics };
  } finally {
    if (udsBridge) await udsBridge.stop().catch(() => undefined);
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}
