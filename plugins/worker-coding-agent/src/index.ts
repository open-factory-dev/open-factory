import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Digest, Task } from "@open-factory/spec";

const execFileAsync = promisify(execFile);

export type AgentBackend = "claude" | "codex" | "gemini" | "command";
export type AgentMode = "implement" | "plan";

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

export function buildPlannerPrompt(task: Task, iteration = 1): string {
  return [
    `You are a read-only planning worker inside an isolated Software Factory sandbox (attempt #${iteration}).`,
    ``,
    `## Task`,
    `Title: ${task.title}`,
    task.description ? `Description: ${task.description}` : "",
    Object.keys(task.payload).length > 0
      ? `Payload:\n${JSON.stringify(task.payload, null, 2)}`
      : "",
    ``,
    `## Instructions`,
    `- Inspect the repository files (read-only; do NOT modify any files).`,
    `- Produce a concise, actionable Markdown implementation plan covering:`,
    `  1. Root cause / goal summary`,
    `  2. Exact files and functions to modify`,
    `  3. Edge cases to handle`,
    `  4. Verification / test strategy`,
    `- Output ONLY the Markdown plan.`,
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function buildAgentPrompt(
  task: Task,
  feedback?: string,
  iteration = 1,
  approvedPlan?: string,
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

  if (approvedPlan && approvedPlan.trim().length > 0) {
    parts.push(
      ``,
      `## Approved Implementation Plan`,
      `Follow this plan produced by the upstream planning step:`,
      approvedPlan.trim(),
    );
  }

  parts.push(
    ``,
    `## Rules`,
    `- Edit the files in the current git repository workspace directly.`,
    `- Keep changes minimal, clean, and strictly focused on the task.`,
    `- Run any existing unit tests in the repo to verify your changes before finishing.`,
    `- Do NOT commit changes; leave your edits in the working tree so the factory can export a clean git diff.`,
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
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(params.cmd, params.args, {
      cwd: params.cwd,
      env: params.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
  });
}

function parseClaudeJsonOutput(stdout: string): Partial<AgentRunMetrics> & { resultText?: string } {
  const trimmed = stdout.trim();
  if (!trimmed) return {};
  const lines = trimmed.split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(lines[i]!) as {
        result?: string;
        total_cost_usd?: number;
        cost_usd?: number;
        num_turns?: number;
        model?: string;
        modelUsage?: Record<string, { inputTokens?: number; outputTokens?: number }>;
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      const firstModelKey = obj.modelUsage ? Object.keys(obj.modelUsage)[0] : undefined;
      const modelUsageEntry = firstModelKey ? obj.modelUsage?.[firstModelKey] : undefined;
      return {
        resultText: typeof obj.result === "string" ? obj.result : undefined,
        model: obj.model ?? firstModelKey,
        toolCalls: obj.num_turns,
        inputTokens: obj.usage?.input_tokens ?? modelUsageEntry?.inputTokens,
        outputTokens: obj.usage?.output_tokens ?? modelUsageEntry?.outputTokens,
        costUsd: obj.total_cost_usd ?? obj.cost_usd,
      };
    } catch {
      // try previous line
    }
  }
  return {};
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

export async function runCodingAgentWorker(params: {
  inputDir: string;
  outputDir: string;
  iteration?: number;
  mode?: AgentMode;
  agent?: AgentBackend;
  agentCmd?: string;
  model?: string;
}): Promise<{ outputPath: string; tracePath: string; metrics: AgentRunMetrics }> {
  const iteration = params.iteration ?? Number(process.env.FACTORY_ITERATION ?? "1");
  const mode: AgentMode =
    params.mode ??
    (process.env.FACTORY_MODE === "plan" ? "plan" : "implement");

  const taskPath = path.join(params.inputDir, "task.json");
  const repoBundlePath = path.join(params.inputDir, "repo.bundle");
  const feedbackPath = path.join(params.inputDir, "feedback.txt");
  const planPathCandidate = existsSync(path.join(params.inputDir, "plan.md"))
    ? path.join(params.inputDir, "plan.md")
    : existsSync(path.join(params.inputDir, "plan"))
      ? path.join(params.inputDir, "plan")
      : undefined;

  if (!existsSync(taskPath)) {
    throw new Error(`Missing required input: ${taskPath}`);
  }
  if (!existsSync(repoBundlePath)) {
    throw new Error(
      `Missing required input: ${repoBundlePath} (pass --repo <path> to 'factory run')`,
    );
  }

  const task = JSON.parse(await readFile(taskPath, "utf8")) as Task;
  const feedback = existsSync(feedbackPath) ? await readFile(feedbackPath, "utf8") : undefined;
  const approvedPlan = planPathCandidate ? await readFile(planPathCandidate, "utf8") : undefined;

  const prompt =
    mode === "plan"
      ? buildPlannerPrompt(task, iteration)
      : buildAgentPrompt(task, feedback, iteration, approvedPlan);
  const promptHash = `sha256:${createHash("sha256").update(prompt).digest("hex")}` as Digest;

  const backend =
    params.agent ??
    (process.env.FACTORY_AGENT as AgentBackend | undefined) ??
    (typeof task.payload.agent === "string" ? (task.payload.agent as AgentBackend) : undefined) ??
    "claude";

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "open-factory-agent-ws-"));
  const repoDir = path.join(tmpRoot, "repo");

  try {
    await execFileAsync("git", ["clone", repoBundlePath, repoDir]);

    let parsedMetrics: Partial<AgentRunMetrics> & { resultText?: string } = {};
    let rawPlanText = "";

    const workerEnv: Record<string, string> = {
      ...(process.env as Record<string, string>),
      FACTORY_MODE: mode,
      FACTORY_PROMPT: prompt,
      FACTORY_ITERATION: String(iteration),
      FACTORY_FEEDBACK: feedback ?? "",
      FACTORY_PLAN: approvedPlan ?? "",
      FACTORY_TASK_JSON: JSON.stringify(task),
    };

    if (backend === "claude") {
      const args = [
        "-p",
        prompt,
        "--output-format",
        "json",
        "--permission-mode",
        mode === "plan" ? "plan" : "acceptEdits",
        "--allowedTools",
        mode === "plan" ? "Read,Glob,Grep" : "Read,Edit,Write,Glob,Grep,Bash",
      ];
      const model = params.model ?? process.env.FACTORY_AGENT_MODEL;
      if (model) args.push("--model", model);

      const res = await runCommand({ cmd: "claude", args, cwd: repoDir, env: workerEnv });
      if (res.exitCode !== 0) {
        throw new Error(formatClaudeError(res));
      }
      parsedMetrics = parseClaudeJsonOutput(res.stdout);
      rawPlanText = parsedMetrics.resultText ?? res.stdout.trim();
    } else if (backend === "codex") {
      const args = mode === "plan" ? ["exec", prompt] : ["exec", "--full-auto", prompt];
      const res = await runCommand({ cmd: "codex", args, cwd: repoDir, env: workerEnv });
      if (res.exitCode !== 0) {
        throw new Error(`codex CLI failed (exit ${res.exitCode}): ${res.stderr || res.stdout}`);
      }
      parsedMetrics = { model: params.model ?? process.env.FACTORY_AGENT_MODEL ?? "codex" };
      rawPlanText = res.stdout.trim();
    } else if (backend === "gemini") {
      const res = await runCommand({
        cmd: "gemini",
        args: ["-p", prompt],
        cwd: repoDir,
        env: workerEnv,
      });
      if (res.exitCode !== 0) {
        throw new Error(`gemini CLI failed (exit ${res.exitCode}): ${res.stderr || res.stdout}`);
      }
      parsedMetrics = { model: params.model ?? process.env.FACTORY_AGENT_MODEL ?? "gemini" };
      rawPlanText = res.stdout.trim();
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
          rawPlanText = lines.slice(0, -1).join("\n").trim();
        } catch {
          rawPlanText = res.stdout.trim();
        }
      } else {
        rawPlanText = res.stdout.trim();
      }
    } else {
      throw new Error(`Unsupported coding agent backend: "${String(backend)}"`);
    }

    let outputPath: string;
    let changedFiles: string[] = [];

    if (mode === "plan") {
      const workspacePlanFile = path.join(repoDir, "plan.md");
      const finalPlan = existsSync(workspacePlanFile)
        ? await readFile(workspacePlanFile, "utf8")
        : rawPlanText || `# Plan for ${task.title}\n\n(No plan output emitted)\n`;
      outputPath = path.join(params.outputDir, "plan.md");
      await writeFile(outputPath, finalPlan, "utf8");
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

      outputPath = path.join(params.outputDir, "changes.patch");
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

    if (mode === "plan") {
      console.log(`[coding-agent:${backend}:plan] iteration=${iteration} wrote plan.md`);
    } else {
      console.log(
        `[coding-agent:${backend}] iteration=${iteration} edited ${changedFiles.length} file(s): ${changedFiles.join(", ") || "(no changes)"}`,
      );
    }

    return { outputPath, tracePath, metrics };
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}
