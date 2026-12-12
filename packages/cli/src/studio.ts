import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import path from "node:path";
import {
  API_VERSION,
  TaskSchema,
  type FactoryManifest,
  type HooksConfig,
  type TriggerConfig,
  type WorkStep,
  type WorkflowStep,
} from "@open-factory/spec";
import type { EngineEvent, WorkflowEngine } from "@open-factory/core";
import {
  compileToCanonicalIR,
  generateLockfile,
  loadFactoryFile,
  resolveFactoryWithInheritance,
  stringifyYaml,
  validateWorkflowGraph,
  writeLockfile,
} from "@open-factory/pack";
import {
  detectLocalContext,
  loadDotEnv,
  readDotEnvMap,
  sendTestSlackPing,
  upsertDotEnv,
  writeDotEnvExample,
} from "./env.js";
import {
  buildPresetSteps,
  defaultReleaseGate,
  holdoutTemplates,
  makeSandboxConfig,
  sanitizeManifestForYaml,
  type CodingAgentChoice,
  type SandboxDriverChoice,
  type TestRunnerChoice,
} from "./scaffold.js";

export interface StudioStepModel {
  id: string;
  kind:
    | "spec"
    | "plan"
    | "implement"
    | "review"
    | "slack-approval"
    | "manual-approval"
    | "verify"
    | "factory";
  prompt?: string; // custom instructions for AI step or reviewer prompt for approve
  maxIterations?: number;
  loopTo?: string; // optional onReject.loopTo for approve checkpoints
  uses?: string; // oci:// or local factory path for kind: factory
  outputs?: string; // comma-separated outputs for kind: factory
}

export interface StudioStateModel {
  name: string;
  factoryDir: string;
  trigger: {
    type: "manual" | "github-issue-labeled" | "webhook" | "cron";
    label?: string;
    repo?: string;
    path?: string;
    schedule?: string;
  };
  agent: CodingAgentChoice;
  sandbox: SandboxDriverChoice;
  maxCostUsd: number;
  enforceProxy: boolean;
  steps: StudioStepModel[];
  holdoutRunner: TestRunnerChoice;
  holdoutTestCode: string;
  gateEngine: "builtin" | "opa-wasm" | "none";
  lifecycleWebhookUrl: string;
  publisher: {
    mode: "dry-run" | "live" | "notify" | "none";
    repo?: string;
    webhookUrl?: string;
  };
  secrets: {
    slackWebhookUrl?: string;
    slackBotToken?: string;
    slackChannel?: string;
  };
  secretsConfigured: {
    slackWebhook: boolean;
    slackBot: boolean;
    anthropicKey: boolean;
    openaiKey: boolean;
    geminiKey: boolean;
  };
  detected: {
    agent: CodingAgentChoice;
    agentInstalled: boolean;
    githubRepo?: string;
    testRunner: TestRunnerChoice;
  };
  defaultRepoPath: string;
}

interface LiveRunTracker {
  runId: string;
  status: string;
  currentStepId?: string;
  resumeToken?: string;
  logs: string[];
  error?: string;
  artifacts: Array<{ key: string; name: string; preview?: string }>;
  publications: Array<{ publisherName: string; url?: string; publishId: string }>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function slugify(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "my-factory"
  );
}

async function manifestToStudioState(
  factoryPath: string,
  defaultRepoPath: string,
): Promise<StudioStateModel> {
  const baseDir = path.dirname(factoryPath);
  const detected = await detectLocalContext(defaultRepoPath || baseDir);
  const envMap = await readDotEnvMap(baseDir);

  const secretsConfigured = {
    slackWebhook: Boolean(envMap.SLACK_WEBHOOK_URL || process.env.SLACK_WEBHOOK_URL),
    slackBot: Boolean(
      (envMap.SLACK_BOT_TOKEN && envMap.SLACK_CHANNEL) ||
        (process.env.SLACK_BOT_TOKEN && process.env.SLACK_CHANNEL),
    ),
    anthropicKey: Boolean(envMap.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY),
    openaiKey: Boolean(envMap.OPENAI_API_KEY || process.env.OPENAI_API_KEY),
    geminiKey: Boolean(envMap.GEMINI_API_KEY || process.env.GEMINI_API_KEY),
  };

  let holdoutRunner: TestRunnerChoice = detected.testRunner;
  let holdoutTestCode = holdoutTemplates(holdoutRunner).testFile.content;

  // Try loading existing holdout test file
  const holdoutJsonPath = path.join(baseDir, "holdout", "holdout.json");
  if (existsSync(holdoutJsonPath)) {
    try {
      const h = JSON.parse(await readFile(holdoutJsonPath, "utf8")) as { command?: string[] };
      const cmd0 = h.command?.[0] ?? "";
      if (cmd0 === "pytest") holdoutRunner = "pytest";
      else if (cmd0 === "go") holdoutRunner = "go";
      else if (cmd0 === "cargo") holdoutRunner = "cargo";
      else holdoutRunner = "node";
      const tpl = holdoutTemplates(holdoutRunner);
      const testPath = path.join(baseDir, "holdout", tpl.testFile.name);
      if (existsSync(testPath)) {
        holdoutTestCode = await readFile(testPath, "utf8");
      }
    } catch {
      // keep default
    }
  }

  if (!existsSync(factoryPath)) {
    const starterSteps = buildPresetSteps("spec-to-pr", "slack-approval");
    return {
      name: slugify(path.basename(baseDir) || "my-factory"),
      factoryDir: baseDir,
      trigger: { type: "manual", label: "ai-ready", repo: detected.githubRepo ?? "", path: "/trigger", schedule: "30m" },
      agent: detected.agent,
      sandbox: "local",
      maxCostUsd: 5,
      enforceProxy: true,
      steps: await workflowStepsToStudioSteps(starterSteps, baseDir),
      holdoutRunner,
      holdoutTestCode,
      gateEngine: "builtin",
      lifecycleWebhookUrl: "",
      publisher: { mode: "dry-run", repo: detected.githubRepo ?? "" },
      secrets: {},
      secretsConfigured,
      detected,
      defaultRepoPath,
    };
  }

  const manifest = await loadFactoryFile(factoryPath);
  const firstSandbox = Object.values(manifest.config.sandboxes)[0];
  const agent = (firstSandbox?.env?.FACTORY_AGENT as CodingAgentChoice | undefined) ?? detected.agent;
  const sandbox = (firstSandbox?.driver as SandboxDriverChoice | undefined) ?? "local";

  const t0 = manifest.config.triggers[0];
  const trigger: StudioStateModel["trigger"] = {
    type:
      t0?.type === "github-issue-labeled" || t0?.type === "webhook" || t0?.type === "cron"
        ? t0.type
        : "manual",
    label: typeof t0?.match?.label === "string" ? t0.match.label : "ai-ready",
    repo: typeof t0?.match?.repo === "string" ? t0.match.repo : (detected.githubRepo ?? ""),
    path: typeof t0?.match?.path === "string" ? t0.match.path : "/trigger",
    schedule: typeof t0?.match?.schedule === "string" ? t0.match.schedule : "30m",
  };

  const pub0 = manifest.config.publishers[0];
  const pubOpts = (pub0?.options ?? {}) as Record<string, unknown>;
  const publisher: StudioStateModel["publisher"] = !pub0
    ? { mode: "none", repo: detected.githubRepo ?? "" }
    : pub0.driver === "notify"
      ? {
          mode: "notify",
          repo: detected.githubRepo ?? "",
          webhookUrl: typeof pubOpts.webhookUrl === "string" ? pubOpts.webhookUrl : "",
        }
      : pubOpts.dryRun === false && typeof pubOpts.repo === "string"
        ? { mode: "live", repo: pubOpts.repo }
        : {
            mode: "dry-run",
            repo: typeof pubOpts.repo === "string" ? pubOpts.repo : (detected.githubRepo ?? ""),
          };

  let gateEngine: "builtin" | "opa-wasm" | "none" =
    pub0 && pub0.requireGates.length > 0 ? "builtin" : "none";
  const gateFile = path.join(baseDir, "gates", "release-gate.yaml");
  if (existsSync(gateFile)) {
    const rawGate = await readFile(gateFile, "utf8");
    if (rawGate.includes("engine: opa-wasm")) gateEngine = "opa-wasm";
  }

  let lifecycleWebhookUrl = "";
  const hooksCfg = manifest.config.hooks;
  if (hooksCfg) {
    for (const list of Object.values(hooksCfg)) {
      const wh = list.find((a) => typeof a.webhook === "string" && a.webhook.length > 0);
      if (wh?.webhook) {
        lifecycleWebhookUrl = wh.webhook;
        break;
      }
    }
  }

  return {
    name: manifest.metadata.name,
    factoryDir: baseDir,
    trigger,
    agent: agent === "codex" || agent === "gemini" ? agent : "claude",
    sandbox: sandbox === "docker" || sandbox === "firecracker" ? sandbox : "local",
    maxCostUsd: manifest.config.workflow.budget?.maxCostUsd ?? 5,
    enforceProxy: manifest.config.workflow.budget?.enforceProxyMetering ?? true,
    steps: await workflowStepsToStudioSteps(manifest.config.workflow.steps, baseDir),
    holdoutRunner,
    holdoutTestCode,
    gateEngine,
    lifecycleWebhookUrl,
    publisher,
    secrets: {},
    secretsConfigured,
    detected,
    defaultRepoPath,
  };
}

async function workflowStepsToStudioSteps(
  steps: WorkflowStep[],
  baseDir: string,
): Promise<StudioStepModel[]> {
  const out: StudioStepModel[] = [];
  for (const s of steps) {
    if (s.kind === "approve") {
      out.push({
        id: s.id,
        kind: s.worker === "slack-approval" ? "slack-approval" : "manual-approval",
        prompt: s.prompt ?? "Review upstream artifacts and approve or reply with answers",
        loopTo: s.onReject?.loopTo,
        maxIterations: s.onReject?.maxIterations ?? 3,
      });
    } else if (s.kind === "verify") {
      out.push({
        id: s.id,
        kind: "verify",
        maxIterations: s.onFailure?.maxIterations ?? 3,
      });
    } else if (s.kind === "factory") {
      out.push({
        id: s.id,
        kind: "factory",
        uses: s.uses,
        outputs: s.outputs.join(", "),
      });
    } else {
      let promptText = s.prompt ?? "";
      if (promptText.startsWith("./") || promptText.startsWith("../")) {
        const p = path.resolve(baseDir, promptText);
        if (existsSync(p)) promptText = await readFile(p, "utf8");
      }
      const cmd = s.command ?? [];
      const promptIdx = cmd.indexOf("--prompt-file");
      if (!promptText && promptIdx >= 0 && cmd[promptIdx + 1]) {
        const p = path.resolve(baseDir, cmd[promptIdx + 1]!);
        if (existsSync(p)) promptText = await readFile(p, "utf8");
      }
      const out0 = s.outputs[0] ?? "changes";
      const kind: StudioStepModel["kind"] =
        out0 === "spec"
          ? "spec"
          : out0 === "plan"
            ? "plan"
            : out0 === "review"
              ? "review"
              : "implement";
      out.push({ id: s.id, kind, prompt: promptText });
    }
  }
  return out;
}

async function saveStudioModel(
  factoryPath: string,
  model: StudioStateModel,
): Promise<{ yaml: string; files: string[]; lockCount: number }> {
  const baseDir = path.dirname(factoryPath);
  await mkdir(baseDir, { recursive: true });
  const files: string[] = [];

  const steps: WorkflowStep[] = [];
  let verifyIdx = 0;

  for (const st of model.steps) {
    const id = slugify(st.id);
    if (st.kind === "slack-approval" || st.kind === "manual-approval") {
      const lastWork = [...steps].reverse().find((s): s is WorkStep => s.kind === "work");
      const loopTarget =
        st.loopTo && steps.some((prev) => prev.id === st.loopTo) ? st.loopTo : undefined;
      steps.push({
        id,
        kind: "approve",
        worker: st.kind,
        prompt: st.prompt || "Review upstream artifacts and approve or reply with answers",
        inputs: ["task", ...(lastWork && lastWork.outputs[0] ? [`${lastWork.id}.${lastWork.outputs[0]}`] : [])],
        ...(loopTarget
          ? { onReject: { loopTo: loopTarget, maxIterations: Math.max(1, st.maxIterations ?? 3) } }
          : {}),
      });
    } else if (st.kind === "factory") {
      const inputs: string[] = ["task", "repo"];
      for (const prev of steps) {
        if (prev.kind === "work" || prev.kind === "factory") {
          for (const o of prev.outputs) inputs.push(`${prev.id}.${o}`);
        } else if (prev.kind === "approve") {
          inputs.push(`${prev.id}.answers`);
        }
      }
      const outs = (st.outputs ?? "output")
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
      steps.push({
        id,
        kind: "factory",
        uses: st.uses?.trim() || "oci://ghcr.io/my-org/sub-factory:v1",
        inputs: Array.from(new Set(inputs)),
        outputs: outs.length > 0 ? outs : ["output"],
      });
    } else if (st.kind === "verify") {
      const holdoutRel = verifyIdx === 0 ? "./holdout" : `./holdout-${id}`;
      verifyIdx += 1;
      const absHoldout = path.join(baseDir, holdoutRel);
      await mkdir(absHoldout, { recursive: true });
      const tpl = holdoutTemplates(model.holdoutRunner);
      await writeFile(
        path.join(absHoldout, "holdout.json"),
        JSON.stringify(tpl.manifest, null, 2) + "\n",
        "utf8",
      );
      await writeFile(
        path.join(absHoldout, tpl.testFile.name),
        model.holdoutTestCode || tpl.testFile.content,
        "utf8",
      );
      files.push(path.join(holdoutRel.replace(/^\.\//, ""), "holdout.json"));
      files.push(path.join(holdoutRel.replace(/^\.\//, ""), tpl.testFile.name));

      const lastImpl =
        [...steps]
          .reverse()
          .find((s): s is WorkStep => s.kind === "work" && s.outputs.includes("changes")) ??
        [...steps].reverse().find((s): s is WorkStep => s.kind === "work");
      steps.push({
        id,
        kind: "verify",
        verifier: "testcontainers",
        holdoutSuite: holdoutRel,
        inputs: ["repo", ...(lastImpl && lastImpl.outputs[0] ? [`${lastImpl.id}.${lastImpl.outputs[0]}`] : [])],
        outputs: [],
        ...(lastImpl
          ? { onFailure: { loopTo: lastImpl.id, maxIterations: Math.max(1, st.maxIterations ?? 3) } }
          : {}),
      });
    } else {
      // AI work step (zero --mode: driven cleanly by prompt + outputs!)
      let stepPrompt: string | undefined;
      if (st.prompt && st.prompt.trim().length > 0) {
        const promptRel = `./prompts/${id}.md`;
        await mkdir(path.join(baseDir, "prompts"), { recursive: true });
        await writeFile(path.join(baseDir, promptRel), st.prompt.trim() + "\n", "utf8");
        stepPrompt = promptRel;
        files.push(`prompts/${id}.md`);
      }

      const inputs: string[] = ["task", "repo"];
      for (const prev of steps) {
        if (prev.kind === "work" || prev.kind === "factory") {
          for (const o of prev.outputs) inputs.push(`${prev.id}.${o}`);
        } else if (prev.kind === "approve") {
          inputs.push(`${prev.id}.answers`);
        }
      }
      const outName = st.kind === "implement" ? "changes" : st.kind;
      steps.push({
        id,
        kind: "work",
        sandbox: "default",
        worker: "open-factory-coding-agent",
        ...(stepPrompt ? { prompt: stepPrompt } : {}),
        inputs: Array.from(new Set(inputs)),
        outputs: [outName],
      });
    }
  }

  const trigger: TriggerConfig =
    model.trigger.type === "github-issue-labeled"
      ? {
          type: "github-issue-labeled",
          match: {
            label: model.trigger.label || "ai-ready",
            ...(model.trigger.repo ? { repo: model.trigger.repo } : {}),
          },
        }
      : model.trigger.type === "webhook"
        ? { type: "webhook", match: { path: model.trigger.path || "/trigger" } }
        : model.trigger.type === "cron"
          ? { type: "cron", match: { schedule: model.trigger.schedule || "30m" } }
          : { type: "manual" };

  const hasVerify = steps.some((s) => s.kind === "verify");
  const gateName = "release-gate";
  if (model.gateEngine !== "none") {
    const gate = defaultReleaseGate(
      gateName,
      model.gateEngine,
      hasVerify,
      model.sandbox === "docker" || model.sandbox === "firecracker",
    );
    await mkdir(path.join(baseDir, "gates"), { recursive: true });
    await writeFile(path.join(baseDir, "gates", `${gateName}.yaml`), stringifyYaml(gate), "utf8");
    files.push(`gates/${gateName}.yaml`);
  }

  let hooks: HooksConfig | undefined;
  if (model.lifecycleWebhookUrl?.trim()) {
    const url = model.lifecycleWebhookUrl.trim();
    hooks = {
      beforeRun: [],
      afterRun: [{ name: "afterRun-webhook", webhook: url, continueOnError: true }],
      beforeStep: [],
      afterStep: [],
      onRetry: [],
      onAwaitingHuman: [{ name: "onAwaitingHuman-webhook", webhook: url, continueOnError: true }],
      onGateDeny: [{ name: "onGateDeny-webhook", webhook: url, continueOnError: true }],
      onFailure: [{ name: "onFailure-webhook", webhook: url, continueOnError: true }],
    };
  }

  const manifest: FactoryManifest = {
    apiVersion: API_VERSION,
    kind: "Factory",
    metadata: {
      name: slugify(model.name),
      labels: { managedBy: "open-factory-studio" },
    },
    config: {
      ...(hooks ? { hooks } : {}),
      sandboxes: {
        default: makeSandboxConfig(model.sandbox, model.agent),
      },
      workflow: {
        budget: {
          maxDuration: "20m",
          maxCostUsd: Math.max(0.1, Number(model.maxCostUsd) || 5),
          enforceProxyMetering: Boolean(model.enforceProxy),
        },
        steps,
      },
      triggers: [trigger],
      publishers:
        model.publisher.mode === "none"
          ? []
          : model.publisher.mode === "notify"
            ? [
                {
                  name: "notify",
                  driver: "notify",
                  requireGates: model.gateEngine !== "none" ? [gateName] : [],
                  options: model.publisher.webhookUrl
                    ? { webhookUrl: model.publisher.webhookUrl }
                    : {},
                },
              ]
            : [
                {
                  name: "github-pr",
                  driver: "github-pr",
                  requireGates: model.gateEngine !== "none" ? [gateName] : [],
                  options:
                    model.publisher.mode === "live" && model.publisher.repo
                      ? { repo: model.publisher.repo, base: "main", dryRun: false }
                      : { dryRun: true },
                },
              ],
    },
  };

  const errors = validateWorkflowGraph(manifest);
  if (errors.length > 0) {
    throw new Error(`Invalid workflow: ${errors.join("; ")}`);
  }

  const yamlText = stringifyYaml(sanitizeManifestForYaml(manifest));
  await writeFile(factoryPath, yamlText, "utf8");
  files.unshift("factory.yaml");

  const taskPath = path.join(baseDir, "task.json");
  if (!existsSync(taskPath)) {
    await writeFile(
      taskPath,
      JSON.stringify(
        {
          id: "task-001",
          type: "feature",
          title: `Task for ${manifest.metadata.name}`,
          description: "Describe the requirement or bugfix here.",
          payload: {},
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    files.push("task.json");
  }

  // Save any secrets to gitignored .env (never factory.yaml!)
  const envEntries: Record<string, string> = {};
  if (model.secrets?.slackWebhookUrl?.trim()) {
    envEntries.SLACK_WEBHOOK_URL = model.secrets.slackWebhookUrl.trim();
    process.env.SLACK_WEBHOOK_URL = envEntries.SLACK_WEBHOOK_URL;
  }
  if (model.secrets?.slackBotToken?.trim()) {
    envEntries.SLACK_BOT_TOKEN = model.secrets.slackBotToken.trim();
    process.env.SLACK_BOT_TOKEN = envEntries.SLACK_BOT_TOKEN;
  }
  if (model.secrets?.slackChannel?.trim()) {
    envEntries.SLACK_CHANNEL = model.secrets.slackChannel.trim();
    process.env.SLACK_CHANNEL = envEntries.SLACK_CHANNEL;
  }
  if (Object.keys(envEntries).length > 0) {
    await upsertDotEnv(baseDir, envEntries);
    files.push(".env");
  }

  await writeDotEnvExample(baseDir, [
    {
      key:
        model.agent === "codex"
          ? "OPENAI_API_KEY"
          : model.agent === "gemini"
            ? "GEMINI_API_KEY"
            : "ANTHROPIC_API_KEY",
      hint: `API key for ${model.agent} (injected out-of-band by Control-Plane Proxy)`,
    },
    ...(steps.some((s) => s.kind === "approve" && s.worker === "slack-approval")
      ? [{ key: "SLACK_WEBHOOK_URL", hint: "Slack Incoming Webhook URL for approvals" }]
      : []),
  ]);

  const lock = await generateLockfile(manifest, { baseDir });
  await writeLockfile(path.join(baseDir, "factory.lock"), lock);
  files.push("factory.lock");

  return { yaml: yamlText, files, lockCount: Object.keys(lock.entries).length };
}

export interface StudioServerOptions {
  factoryPath: string;
  stateDir: string;
  defaultRepoPath?: string;
  port?: number;
  createEngine: (baseDir: string) => WorkflowEngine;
}

export interface StudioServerHandle {
  url: string;
  port: number;
  stop: () => Promise<void>;
}

/**
 * Starts the local Visual Web Studio (`factory studio`) on 127.0.0.1:<port>.
 */
export async function startStudioServer(opts: StudioServerOptions): Promise<StudioServerHandle> {
  const baseDir = path.dirname(opts.factoryPath);
  await loadDotEnv(baseDir);

  const runs = new Map<string, LiveRunTracker>();

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    const sendJson = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(data));
    };

    try {
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(STUDIO_HTML);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/state") {
        const state = await manifestToStudioState(opts.factoryPath, opts.defaultRepoPath ?? "");
        const yaml = existsSync(opts.factoryPath) ? await readFile(opts.factoryPath, "utf8") : "";
        sendJson(200, { state, yaml });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/save") {
        const body = JSON.parse(await readBody(req)) as StudioStateModel;
        const result = await saveStudioModel(opts.factoryPath, body);
        sendJson(200, { ok: true, ...result });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/test-slack") {
        const body = JSON.parse(await readBody(req)) as {
          webhookUrl?: string;
          botToken?: string;
          channel?: string;
          factoryName?: string;
        };
        const envMap = await readDotEnvMap(baseDir);
        const ping = await sendTestSlackPing({
          webhookUrl: body.webhookUrl || envMap.SLACK_WEBHOOK_URL || process.env.SLACK_WEBHOOK_URL,
          botToken: body.botToken || envMap.SLACK_BOT_TOKEN || process.env.SLACK_BOT_TOKEN,
          channel: body.channel || envMap.SLACK_CHANNEL || process.env.SLACK_CHANNEL,
          factoryName: body.factoryName || "open-factory",
        });
        sendJson(ping.ok ? 200 : 400, ping);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/run") {
        const body = JSON.parse(await readBody(req)) as {
          prompt?: string;
          repoPath?: string;
          enableProxy?: boolean;
        };
        await loadDotEnv(baseDir);
        const { factory, gates } = await resolveFactoryWithInheritance(opts.factoryPath, {
          cacheDir: path.join(opts.stateDir, "packs"),
        });
        const lock = await generateLockfile(factory, { baseDir });
        const ir = compileToCanonicalIR(factory, gates, lock);
        const task = TaskSchema.parse({
          id: `studio_${randomUUID().slice(0, 8)}`,
          type: "studio-run",
          title: (body.prompt?.trim() || `Run ${factory.metadata.name}`).slice(0, 80),
          description: body.prompt?.trim() || "Triggered from Open Factory Visual Studio",
          payload: {},
          createdAt: new Date().toISOString(),
        });

        const engine = opts.createEngine(baseDir);
        const trackerId = `pending_${randomUUID().slice(0, 8)}`;
        const tracker: LiveRunTracker = {
          runId: trackerId,
          status: "RUNNING",
          logs: [`Started "${factory.metadata.name}"...`],
          artifacts: [],
          publications: [],
        };
        runs.set(trackerId, tracker);

        const repoPath = body.repoPath?.trim()
          ? path.resolve(process.cwd(), body.repoPath.trim())
          : opts.defaultRepoPath;

        const runPromise = engine
          .run(ir, task, {
            repoPath,
            enableProxy: body.enableProxy,
            onEvent: (ev: EngineEvent) => {
              if (tracker.runId === trackerId) {
                tracker.runId = ev.runId;
                runs.set(ev.runId, tracker);
              }
              if (ev.stepId) tracker.currentStepId = ev.stepId;
              tracker.logs.push(`[${ev.stepId ?? "run"}] ${ev.message}`);
            },
          })
          .then(async (summary) => {
            tracker.runId = summary.run.id;
            runs.set(summary.run.id, tracker);
            tracker.status = summary.run.status;
            tracker.resumeToken = summary.run.resumeToken;
            tracker.error = summary.run.errorMessage;
            tracker.publications = summary.publications;
            tracker.artifacts = [];
            for (const [key, ref] of Object.entries(summary.artifacts)) {
              let preview: string | undefined;
              if (/\.(md|txt|json|patch)$/i.test(ref.name) && (ref.sizeBytes ?? 0) < 60_000) {
                preview = await engine.cas
                  .get(ref)
                  .then((b) => b.toString("utf8"))
                  .catch(() => undefined);
              }
              tracker.artifacts.push({ key, name: ref.name, preview });
            }
          })
          .catch((err) => {
            tracker.status = "FAILED";
            tracker.error = err instanceof Error ? err.message : String(err);
            tracker.logs.push(`[error] ${tracker.error}`);
          })
          .finally(() => {
            engine.store.close();
          });

        // Wait briefly so runId is usually assigned immediately before returning
        await Promise.race([runPromise, new Promise((r) => setTimeout(r, 80))]);
        sendJson(200, { runId: tracker.runId, status: tracker.status });
        return;
      }

      if (req.method === "GET" && url.pathname.startsWith("/api/runs/")) {
        const runId = url.pathname.slice("/api/runs/".length);
        const tracker = runs.get(runId);
        if (!tracker) {
          sendJson(404, { error: "Run not found" });
          return;
        }
        sendJson(200, tracker);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/resume") {
        const body = JSON.parse(await readBody(req)) as {
          runId: string;
          token: string;
          approved?: boolean;
          revise?: boolean;
          feedback?: string;
          answer?: string;
        };
        await loadDotEnv(baseDir);
        const engine = opts.createEngine(baseDir);
        const tracker = runs.get(body.runId) ?? {
          runId: body.runId,
          status: "RUNNING",
          logs: [],
          artifacts: [],
          publications: [],
        };
        tracker.status = "RUNNING";
        tracker.resumeToken = undefined;
        tracker.logs.push(
          body.revise
            ? `[human] Requested revision: ${body.feedback || body.answer || "(no notes)"}`
            : body.approved === false
              ? "[human] Rejected approval"
              : `[human] Approved${body.answer ? ` with answer: ${body.answer}` : ""}`,
        );
        runs.set(body.runId, tracker);

        void engine
          .resume(body.runId, body.token, body.approved !== false, {
            responsePayload: body.answer?.trim() || undefined,
            revise: Boolean(body.revise),
            feedback: body.feedback?.trim() || body.answer?.trim() || undefined,
            onEvent: (ev: EngineEvent) => {
              if (ev.stepId) tracker.currentStepId = ev.stepId;
              tracker.logs.push(`[${ev.stepId ?? "run"}] ${ev.message}`);
            },
          })
          .then(async (summary) => {
            tracker.status = summary.run.status;
            tracker.resumeToken = summary.run.resumeToken;
            tracker.error = summary.run.errorMessage;
            tracker.publications = summary.publications;
          })
          .catch((err) => {
            tracker.status = "FAILED";
            tracker.error = err instanceof Error ? err.message : String(err);
            tracker.logs.push(`[error] ${tracker.error}`);
          })
          .finally(() => {
            engine.store.close();
          });

        sendJson(200, { ok: true, runId: body.runId });
        return;
      }

      sendJson(404, { error: "Not found" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(500, { error: msg });
    }
  });

  let actualPort = opts.port ?? 4321;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(actualPort, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") actualPort = addr.port;
      resolve();
    });
  });

  return {
    url: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    stop: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const STUDIO_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Open Factory Studio</title>
<style>
  :root {
    --bg: #0b0f19; --panel: #111827; --card: #161f33; --border: #26324d;
    --text: #e2e8f0; --muted: #94a3b8; --accent: #38bdf8; --green: #34d399;
    --amber: #fbbf24; --purple: #a78bfa; --red: #f87171;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif; background: var(--bg); color: var(--text); height: 100vh; display: flex; flex-direction: column; overflow: hidden; }
  header { display: flex; align-items: center; gap: 12px; padding: 12px 18px; background: var(--panel); border-bottom: 1px solid var(--border); }
  header .brand { font-weight: 700; font-size: 16px; display: flex; align-items: center; gap: 8px; white-space: nowrap; }
  header input.name { background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 6px 10px; font-weight: 600; width: 200px; }
  .presets { display: flex; gap: 6px; margin-left: 8px; }
  .spacer { flex: 1; }
  button { cursor: pointer; font: inherit; border-radius: 7px; border: 1px solid var(--border); background: var(--card); color: var(--text); padding: 6px 12px; font-size: 13px; transition: all .12s; }
  button:hover { border-color: var(--accent); background: #1c2842; }
  button.primary { background: #0284c7; border-color: #0ea5e9; color: #fff; font-weight: 600; }
  button.primary:hover { background: #0369a1; }
  button.success { background: #059669; border-color: #10b981; color: #fff; font-weight: 600; }
  button.success:hover { background: #047857; }
  button.danger { border-color: #7f1d1d; color: var(--red); }
  button.pill { border-radius: 999px; font-size: 12px; padding: 5px 11px; }
  button.pill.active { background: var(--accent); color: #06131f; border-color: var(--accent); font-weight: 600; }

  main { flex: 1; display: grid; grid-template-columns: 1fr 370px; overflow: hidden; }
  .workspace { display: flex; flex-direction: column; overflow: hidden; }

  .canvas-wrap { padding: 22px; overflow: auto; flex: 1; background: radial-gradient(circle at 20% 20%, #131d33 0%, var(--bg) 70%); }
  .canvas-title { font-size: 12px; text-transform: uppercase; letter-spacing: .08em; color: var(--muted); margin-bottom: 14px; display: flex; justify-content: space-between; align-items: center; }
  .pipeline { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 12px 0 18px; }
  .node { width: 158px; min-height: 92px; padding: 12px; border-radius: 12px; background: var(--card); border: 1.5px solid var(--border); cursor: pointer; position: relative; transition: all .12s; display: flex; flex-direction: column; justify-content: space-between; }
  .node:hover { border-color: #4b618f; transform: translateY(-1px); }
  .node.selected { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(56,189,248,.18); }
  .node.status-active { border-color: var(--accent); box-shadow: 0 0 16px rgba(56,189,248,.35); }
  .node.status-paused { border-color: var(--amber); box-shadow: 0 0 16px rgba(251,191,36,.35); }
  .node.status-done { border-color: var(--green); }
  .node .n-head { display: flex; align-items: center; justify-content: space-between; font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: .05em; }
  .node .n-title { font-weight: 650; font-size: 14px; margin: 6px 0 4px; display: flex; align-items: center; gap: 6px; }
  .node .n-sub { font-size: 11px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .node.trigger { border-left: 4px solid var(--accent); }
  .node.work { border-left: 4px solid var(--green); }
  .node.approve { border-left: 4px solid var(--purple); }
  .node.verify { border-left: 4px solid var(--amber); }
  .node.ship { border-left: 4px solid #60a5fa; }
  .arrow { color: #475569; font-size: 18px; font-weight: 700; user-select: none; }

  .add-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 12px 14px; background: rgba(17,24,39,.85); border: 1px dashed var(--border); border-radius: 10px; }
  .add-bar span { font-size: 12px; color: var(--muted); margin-right: 4px; }

  .drawer { border-top: 1px solid var(--border); background: var(--panel); height: 245px; display: flex; flex-direction: column; }
  .drawer-tabs { display: flex; align-items: center; gap: 8px; padding: 8px 16px; border-bottom: 1px solid var(--border); }
  .drawer-body { flex: 1; overflow: auto; padding: 12px 16px; font-size: 13px; }
  pre.code { margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: #cbd5e1; white-space: pre-wrap; }

  aside { background: var(--panel); border-left: 1px solid var(--border); padding: 18px; overflow-y: auto; display: flex; flex-direction: column; gap: 14px; }
  aside h2 { margin: 0; font-size: 15px; display: flex; align-items: center; gap: 8px; }
  .field { display: flex; flex-direction: column; gap: 5px; }
  .field label { font-size: 12px; color: var(--muted); font-weight: 500; }
  .field input, .field textarea, .field select { background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 7px; padding: 8px 10px; font: inherit; font-size: 13px; width: 100%; }
  .field textarea { min-height: 110px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; resize: vertical; }
  .pills-row { display: flex; gap: 6px; flex-wrap: wrap; }
  .hint { font-size: 11px; color: var(--muted); line-height: 1.45; }
  .badge { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; padding: 2px 8px; border-radius: 999px; background: #1e293b; color: var(--muted); }
  .badge.ok { background: rgba(52,211,153,.15); color: var(--green); }
  .badge.warn { background: rgba(251,191,36,.15); color: var(--amber); }
  .run-bar { display: flex; gap: 8px; margin-bottom: 10px; }
  .run-bar input { flex: 1; background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 7px; padding: 7px 10px; font-size: 13px; }
  .qa-box { background: rgba(251,191,36,.1); border: 1px solid var(--amber); border-radius: 8px; padding: 10px; margin-bottom: 10px; display: flex; gap: 8px; align-items: center; }
  .toast { position: fixed; bottom: 16px; right: 16px; background: #0f172a; border: 1px solid var(--accent); color: var(--text); padding: 10px 14px; border-radius: 8px; font-size: 13px; box-shadow: 0 8px 24px rgba(0,0,0,.45); display: none; z-index: 99; }
</style>
</head>
<body>
<header>
  <div class="brand">🏭 Open Factory Studio</div>
  <input id="factoryName" class="name" placeholder="factory-name" />
  <div class="presets">
    <button class="pill" onclick="applyPreset('spec-to-pr')">📄 Spec → PR</button>
    <button class="pill" onclick="applyPreset('bugfix')">🐛 Bugfix</button>
    <button class="pill" onclick="applyPreset('code-review')">🔍 Review</button>
  </div>
  <div class="spacer"></div>
  <span id="saveStatus" class="badge">Unsaved</span>
  <button class="primary" onclick="saveFactory()">💾 Save</button>
  <button class="success" onclick="focusRun()">▶ Run</button>
</header>

<main>
  <section class="workspace">
    <div class="canvas-wrap">
      <div class="canvas-title">
        <span>Visual Factory Pipeline — click any block to configure</span>
        <span id="runtimeMeta" class="badge"></span>
      </div>
      <div id="pipeline" class="pipeline"></div>
      <div class="add-bar">
        <span>+ Add step:</span>
        <button class="pill" onclick="addStep('spec')">📄 Spec</button>
        <button class="pill" onclick="addStep('slack-approval')">💬 Slack Q&amp;A</button>
        <button class="pill" onclick="addStep('manual-approval')">✋ CLI Approve</button>
        <button class="pill" onclick="addStep('plan')">📋 Plan</button>
        <button class="pill" onclick="addStep('implement')">🤖 Code</button>
        <button class="pill" onclick="addStep('review')">🔍 Review</button>
        <button class="pill" onclick="addStep('verify')">🧪 Holdout Tests</button>
        <button class="pill" onclick="addStep('factory')">🧩 Sub-Factory</button>
      </div>
    </div>

    <div class="drawer">
      <div class="drawer-tabs">
        <button id="tabRun" class="pill active" onclick="setTab('run')">▶ Run &amp; Live Logs</button>
        <button id="tabYaml" class="pill" onclick="setTab('yaml')">📄 factory.yaml</button>
        <div class="spacer"></div>
        <span id="runBadge" class="badge">Idle</span>
      </div>
      <div id="drawerRun" class="drawer-body">
        <div class="run-bar">
          <input id="runPrompt" placeholder="Task prompt (e.g. Add OAuth2 login endpoint)" />
          <input id="runRepo" style="max-width:260px" placeholder="Local git repo path (optional for spec)" />
          <button class="success" onclick="startRun()">▶ Run Factory</button>
        </div>
        <div id="qaBox" class="qa-box" style="display:none">
          <span>⏸️ <strong>Awaiting Human:</strong></span>
          <input id="qaAnswer" style="flex:1;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:6px;padding:6px 8px" placeholder="Type clarifying answer or revision feedback..." />
          <button class="success" onclick="resumeRun('approve')">✅ Approve</button>
          <button onclick="resumeRun('revise')">🔄 Revise</button>
          <button class="danger" onclick="resumeRun('reject')">✖ Reject</button>
        </div>
        <pre id="runLogs" class="code">Click "Save" then "Run Factory" to watch your pipeline execute live.</pre>
      </div>
      <div id="drawerYaml" class="drawer-body" style="display:none">
        <pre id="yamlPreview" class="code">Click Save to generate factory.yaml...</pre>
      </div>
    </div>
  </section>

  <aside id="inspector"></aside>
</main>

<div id="toast" class="toast"></div>

<script>
let state = null;
let selected = { area: 'trigger', index: -1 };
let lastYaml = '';
let activeRun = null;
let pollTimer = null;

const STEP_META = {
  spec: { icon: '📄', label: 'Spec Generation', cls: 'work', desc: 'Read-only AI writes spec.md + open clarifying questions.' },
  plan: { icon: '📋', label: 'Technical Plan', cls: 'work', desc: 'Read-only AI writes file-by-file plan.md using upstream spec & answers.' },
  implement: { icon: '🤖', label: 'Implement Code', cls: 'work', desc: 'AI edits repo workspace and exports unified changes.patch.' },
  review: { icon: '🔍', label: 'Code Review', cls: 'work', desc: 'Read-only AI security & correctness audit (review.md).' },
  'slack-approval': { icon: '💬', label: 'Slack Approval / Q&A', cls: 'approve', desc: 'Posts Slack card & pauses at zero compute until human replies.' },
  'manual-approval': { icon: '✋', label: 'CLI Approval / Q&A', cls: 'approve', desc: 'Pauses at zero compute until approved via CLI or Studio.' },
  verify: { icon: '🧪', label: 'Holdout Verifier', cls: 'verify', desc: 'Out-of-band hidden tests in isolated clone + bounded retry loop.' },
  factory: { icon: '🧩', label: 'Sub-Factory (OCI / Local)', cls: 'work', desc: 'Invoke another published OCI or local factory under shared budget & Ledger.' },
};

function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.style.display = 'block';
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.style.display = 'none'; }, 3200);
}

function markDirty() {
  const b = document.getElementById('saveStatus');
  b.textContent = 'Unsaved changes';
  b.className = 'badge warn';
}

async function init() {
  const res = await fetch('/api/state');
  const data = await res.json();
  state = data.state;
  lastYaml = data.yaml || '';
  document.getElementById('factoryName').value = state.name;
  document.getElementById('factoryName').oninput = (e) => { state.name = e.target.value; markDirty(); render(); };
  document.getElementById('runRepo').value = state.defaultRepoPath || '';
  if (lastYaml) document.getElementById('yamlPreview').textContent = lastYaml;
  render();
}

function applyPreset(p) {
  if (p === 'spec-to-pr') {
    state.steps = [
      { id: 'spec', kind: 'spec', prompt: '' },
      { id: 'clarify', kind: 'slack-approval', prompt: 'Review spec.md and reply with answers to any clarifying questions' },
      { id: 'plan', kind: 'plan', prompt: '' },
      { id: 'implement', kind: 'implement', prompt: '' },
      { id: 'grade-holdout', kind: 'verify', maxIterations: 3 },
    ];
  } else if (p === 'bugfix') {
    state.steps = [
      { id: 'implement', kind: 'implement', prompt: '' },
      { id: 'grade-holdout', kind: 'verify', maxIterations: 3 },
    ];
  } else if (p === 'code-review') {
    state.steps = [{ id: 'review', kind: 'review', prompt: '' }];
  }
  selected = { area: 'step', index: 0 };
  markDirty();
  render();
}

function addStep(kind) {
  const base = kind === 'slack-approval' ? 'clarify' : kind === 'manual-approval' ? 'approve' : kind === 'verify' ? 'grade-holdout' : kind;
  let id = base, n = 2;
  while (state.steps.some(s => s.id === id)) id = base + '-' + (n++);
  state.steps.push({ id, kind, prompt: kind.includes('approval') ? 'Review upstream output & reply to continue' : '', maxIterations: 3 });
  selected = { area: 'step', index: state.steps.length - 1 };
  markDirty();
  render();
}

function moveStep(idx, delta) {
  const next = idx + delta;
  if (next < 0 || next >= state.steps.length) return;
  const [item] = state.steps.splice(idx, 1);
  state.steps.splice(next, 0, item);
  selected = { area: 'step', index: next };
  markDirty();
  render();
}

function removeStep(idx) {
  state.steps.splice(idx, 1);
  selected = state.steps.length ? { area: 'step', index: Math.max(0, idx - 1) } : { area: 'trigger', index: -1 };
  markDirty();
  render();
}

function render() {
  if (!state) return;
  document.getElementById('runtimeMeta').textContent =
    (state.sandbox === 'docker' ? '🐳 docker' : state.sandbox === 'firecracker' ? '🔥 firecracker' : '💻 local') +
    ' · 🤖 ' + state.agent +
    ' · 💰 $' + state.maxCostUsd + (state.enforceProxy ? ' Proxy' : '');

  const pipe = document.getElementById('pipeline');
  pipe.innerHTML = '';

  const trigSub = state.trigger.type === 'github-issue-labeled'
    ? 'label: ' + (state.trigger.label || 'ai-ready')
    : state.trigger.type === 'webhook'
      ? 'POST ' + (state.trigger.path || '/trigger')
      : state.trigger.type === 'cron'
        ? 'every ' + (state.trigger.schedule || '30m')
        : 'CLI / Studio';

  pipe.appendChild(makeNode({
    cls: 'trigger',
    badge: 'Trigger',
    title: '⚡ ' + state.trigger.type,
    sub: trigSub,
    isSel: selected.area === 'trigger',
    onClick: () => { selected = { area: 'trigger', index: -1 }; render(); },
  }));

  state.steps.forEach((s, idx) => {
    pipe.appendChild(makeArrow());
    const meta = STEP_META[s.kind];
    let statusCls = '';
    if (activeRun && activeRun.currentStepId === s.id) {
      statusCls = activeRun.status === 'AWAITING_HUMAN' ? 'status-paused' : activeRun.status === 'RUNNING' ? 'status-active' : '';
    }
    const sub = s.kind === 'verify'
      ? state.holdoutRunner + ' · max ' + (s.maxIterations || 3) + ' retries'
      : s.kind === 'factory'
        ? (s.uses || 'oci://...')
        : s.kind === 'slack-approval'
          ? (s.loopTo ? '🔄 loop→' + s.loopTo : state.secretsConfigured.slackWebhook || state.secrets.slackWebhookUrl ? 'Slack connected ✔' : 'Dry-run (add webhook)')
          : s.kind === 'manual-approval' && s.loopTo
            ? '🔄 loop→' + s.loopTo
            : s.prompt ? 'Custom prompt ✓' : meta.label;

    pipe.appendChild(makeNode({
      cls: meta.cls + ' ' + statusCls,
      badge: 'Step ' + (idx + 1),
      title: meta.icon + ' ' + s.id,
      sub,
      isSel: selected.area === 'step' && selected.index === idx,
      onClick: () => { selected = { area: 'step', index: idx }; render(); },
    }));
  });

  pipe.appendChild(makeArrow());
  pipe.appendChild(makeNode({
    cls: 'ship',
    badge: 'Gate & Ship',
    title: (state.gateEngine === 'none' ? '🚀 ' : '🛡️ ') + (state.publisher.mode === 'live' ? 'Live PR' : state.publisher.mode === 'dry-run' ? 'Dry-Run PR' : state.publisher.mode === 'notify' ? 'Notify' : 'No End'),
    sub: (state.gateEngine === 'none' ? 'No gate' : state.gateEngine + ' gate') + ' · $' + state.maxCostUsd + ' cap',
    isSel: selected.area === 'ship',
    onClick: () => { selected = { area: 'ship', index: -1 }; render(); },
  }));

  renderInspector();
}

function makeArrow() {
  const d = document.createElement('div');
  d.className = 'arrow';
  d.textContent = '→';
  return d;
}

function makeNode({ cls, badge, title, sub, isSel, onClick }) {
  const el = document.createElement('div');
  el.className = 'node ' + cls + (isSel ? ' selected' : '');
  el.onclick = onClick;
  el.innerHTML = '<div class="n-head"><span>' + badge + '</span></div>'
    + '<div class="n-title">' + escapeHtml(title) + '</div>'
    + '<div class="n-sub">' + escapeHtml(sub) + '</div>';
  return el;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' }[c]));
}

function renderInspector() {
  const el = document.getElementById('inspector');
  if (selected.area === 'trigger') {
    el.innerHTML = \`
      <h2>⚡ Trigger (How Factory Starts)</h2>
      <div class="field"><label>Trigger Type</label>
        <div class="pills-row">
          \${['manual','github-issue-labeled','webhook','cron'].map(t =>
            '<button class="pill ' + (state.trigger.type===t?'active':'') + '" onclick="setTriggerType(\\''+t+'\\')">' + t + '</button>'
          ).join('')}
        </div>
      </div>
      \${state.trigger.type === 'github-issue-labeled' ? \`
        <div class="field"><label>GitHub Label</label><input value="\${escapeHtml(state.trigger.label||'ai-ready')}" oninput="state.trigger.label=this.value;markDirty()" /></div>
        <div class="field"><label>GitHub Repo (org/name)</label><input value="\${escapeHtml(state.trigger.repo||'')}" oninput="state.trigger.repo=this.value;markDirty()" /></div>
      \` : ''}
      \${state.trigger.type === 'webhook' ? \`
        <div class="field"><label>Webhook Path</label><input value="\${escapeHtml(state.trigger.path||'/trigger')}" oninput="state.trigger.path=this.value;markDirty()" /></div>
        <div class="hint">Run <code>factory watch -f factory.yaml --prevent-sleep</code> to listen locally on HTTP.</div>
      \` : ''}
      \${state.trigger.type === 'cron' ? \`
        <div class="field"><label>Schedule Interval (e.g. 15m, 1h, */30 * * * *)</label><input value="\${escapeHtml(state.trigger.schedule||'30m')}" oninput="state.trigger.schedule=this.value;markDirty()" /></div>
      \` : ''}
      <hr style="border:0;border-top:1px solid var(--border);width:100%" />
      <h2>🤖 AI Runtime</h2>
      <div class="field"><label>Coding Agent</label>
        <div class="pills-row">
          \${['claude','codex','gemini'].map(a =>
            '<button class="pill ' + (state.agent===a?'active':'') + '" onclick="state.agent=\\''+a+'\\';markDirty();render()">' + a + '</button>'
          ).join('')}
        </div>
      </div>
      <div class="field"><label>Sandbox Isolation</label>
        <div class="pills-row">
          \${['local','docker','firecracker'].map(s =>
            '<button class="pill ' + (state.sandbox===s?'active':'') + '" onclick="state.sandbox=\\''+s+'\\';markDirty();render()">' + s + '</button>'
          ).join('')}
        </div>
      </div>
    \`;
    return;
  }

  if (selected.area === 'ship') {
    el.innerHTML = \`
      <h2>🛡️ Guardrails, Hooks &amp; Ship</h2>
      <div class="field"><label>Control-Plane LLM Proxy Hard Cap (USD)</label>
        <input type="number" step="0.5" min="0.5" value="\${state.maxCostUsd}" oninput="state.maxCostUsd=parseFloat(this.value)||5;markDirty();render()" />
        <div class="pills-row" style="margin-top:4px">
          <button class="pill \${state.enforceProxy?'active':''}" onclick="state.enforceProxy=true;markDirty();render()">💰 Proxy Cap ON (Zero Sandbox Keys)</button>
          <button class="pill \${!state.enforceProxy?'active':''}" onclick="state.enforceProxy=false;markDirty();render()">Advisory Only</button>
        </div>
      </div>
      <div class="field"><label>Security Policy Gate</label>
        <div class="pills-row">
          \${['builtin','opa-wasm','none'].map(g =>
            '<button class="pill ' + (state.gateEngine===g?'active':'') + '" onclick="state.gateEngine=\\''+g+'\\';markDirty();render()">' + g + '</button>'
          ).join('')}
        </div>
      </div>
      <div class="field"><label>Publisher</label>
        <div class="pills-row">
          \${[['dry-run','📝 Dry-Run PR'],['live','🚀 Live GitHub PR'],['notify','💬 Notify (Slack/Webhook)'],['none','None']].map(([v,l]) =>
            '<button class="pill ' + (state.publisher.mode===v?'active':'') + '" onclick="state.publisher.mode=\\''+v+'\\';markDirty();render()">' + l + '</button>'
          ).join('')}
        </div>
      </div>
      \${state.publisher.mode === 'live' ? \`
        <div class="field"><label>GitHub Repo (org/name)</label><input value="\${escapeHtml(state.publisher.repo||'')}" oninput="state.publisher.repo=this.value;markDirty()" /></div>
      \` : ''}
      \${state.publisher.mode === 'notify' ? \`
        <div class="field"><label>Notify Webhook URL (optional — defaults to SLACK_WEBHOOK_URL or dry-run)</label><input placeholder="https://hooks.slack.com/..." value="\${escapeHtml(state.publisher.webhookUrl||'')}" oninput="state.publisher.webhookUrl=this.value;markDirty()" /></div>
      \` : ''}
      <div class="field"><label>Lifecycle Webhook URL (optional)</label>
        <input placeholder="https://hooks.slack.com/..." value="\${escapeHtml(state.lifecycleWebhookUrl||'')}" oninput="state.lifecycleWebhookUrl=this.value;markDirty()" />
        <div class="hint">Receives JSON alerts on <code>onAwaitingHuman</code>, <code>onGateDeny</code>, <code>onFailure</code>, and <code>afterRun</code>.</div>
      </div>
    \`;
    return;
  }

  const idx = selected.index;
  const s = state.steps[idx];
  if (!s) return;
  const meta = STEP_META[s.kind];

  el.innerHTML = \`
    <h2>\${meta.icon} \${meta.label}</h2>
    <div class="hint">\${meta.desc}</div>
    <div class="pills-row">
      <button onclick="moveStep(\${idx},-1)">← Move Left</button>
      <button onclick="moveStep(\${idx},1)">Move Right →</button>
      <button class="danger" onclick="removeStep(\${idx})">🗑 Delete</button>
    </div>
    <div class="field"><label>Step ID</label><input value="\${escapeHtml(s.id)}" oninput="state.steps[\${idx}].id=this.value;markDirty();render()" /></div>

    \${(s.kind === 'spec' || s.kind === 'plan' || s.kind === 'implement' || s.kind === 'review') ? \`
      <div class="field">
        <label>Step Instructions (optional — saved to prompts/\${escapeHtml(s.id)}.md)</label>
        <textarea placeholder="Leave blank to use Open Factory's built-in \${s.kind} prompt, or write custom instructions here..." oninput="state.steps[\${idx}].prompt=this.value;markDirty()">\${escapeHtml(s.prompt||'')}</textarea>
        <div class="hint">Automatically receives all upstream artifacts (<code>spec.md</code>, <code>answers.json</code>, <code>plan.md</code>, <code>feedback.txt</code>).</div>
      </div>
    \` : ''}

    \${s.kind === 'slack-approval' ? \`
      <div class="field"><label>Question / Prompt sent to Slack</label>
        <textarea style="min-height:70px" oninput="state.steps[\${idx}].prompt=this.value;markDirty()">\${escapeHtml(s.prompt||'')}</textarea>
      </div>
      <div class="field"><label>SLACK_WEBHOOK_URL (saved safely in .env, never factory.yaml)</label>
        <input type="password" placeholder="\${state.secretsConfigured.slackWebhook ? '•••••••• (already configured in .env)' : 'https://hooks.slack.com/services/...'}" value="\${escapeHtml(state.secrets.slackWebhookUrl||'')}" oninput="state.secrets.slackWebhookUrl=this.value;markDirty()" />
        <div class="hint">Create at <strong>api.slack.com/apps → Incoming Webhooks</strong>.</div>
      </div>
      <button onclick="testSlack()">📨 Send Test Slack Message</button>
    \` : ''}

    \${s.kind === 'manual-approval' ? \`
      <div class="field"><label>Reviewer Prompt</label>
        <textarea style="min-height:70px" oninput="state.steps[\${idx}].prompt=this.value;markDirty()">\${escapeHtml(s.prompt||'')}</textarea>
      </div>
    \` : ''}

    \${(s.kind === 'slack-approval' || s.kind === 'manual-approval') ? \`
      <div class="field"><label>On Revise — Loop back to earlier Node (optional)</label>
        <select onchange="state.steps[\${idx}].loopTo=this.value||undefined;markDirty();render()">
          <option value="">None (reject stops run)</option>
          \${state.steps.slice(0, idx).map(prev =>
            '<option value="' + escapeHtml(prev.id) + '" ' + (s.loopTo === prev.id ? 'selected' : '') + '>🔄 ' + escapeHtml(prev.id) + '</option>'
          ).join('')}
        </select>
      </div>
    \` : ''}

    \${s.kind === 'factory' ? \`
      <div class="field"><label>Sub-Factory Reference (<code>oci://...</code> or local path)</label>
        <input placeholder="oci://ghcr.io/my-org/spec-flow:v1 or ./sub/factory.yaml" value="\${escapeHtml(s.uses||'')}" oninput="state.steps[\${idx}].uses=this.value;markDirty();render()" />
      </div>
      <div class="field"><label>Exported Output Artifact(s) (comma-separated)</label>
        <input placeholder="spec, changes" value="\${escapeHtml(s.outputs||'output')}" oninput="state.steps[\${idx}].outputs=this.value;markDirty()" />
      </div>
    \` : ''}

    \${s.kind === 'verify' ? \`
      <div class="field"><label>Holdout Test Runner</label>
        <div class="pills-row">
          \${['node','pytest','go','cargo'].map(r =>
            '<button class="pill ' + (state.holdoutRunner===r?'active':'') + '" onclick="state.holdoutRunner=\\''+r+'\\';markDirty();render()">' + r + '</button>'
          ).join('')}
        </div>
      </div>
      <div class="field"><label>Max Retry Loops on Failure</label>
        <input type="number" min="1" max="10" value="\${s.maxIterations||3}" oninput="state.steps[\${idx}].maxIterations=parseInt(this.value)||3;markDirty();render()" />
      </div>
      <div class="field"><label>Hidden Holdout Test (holdout/)</label>
        <textarea oninput="state.holdoutTestCode=this.value;markDirty()">\${escapeHtml(state.holdoutTestCode||'')}</textarea>
      </div>
    \` : ''}
  \`;
}

function setTriggerType(t) { state.trigger.type = t; markDirty(); render(); }

function setTab(t) {
  document.getElementById('tabRun').className = 'pill ' + (t==='run'?'active':'');
  document.getElementById('tabYaml').className = 'pill ' + (t==='yaml'?'active':'');
  document.getElementById('drawerRun').style.display = t==='run'?'block':'none';
  document.getElementById('drawerYaml').style.display = t==='yaml'?'block':'none';
}

function focusRun() { setTab('run'); document.getElementById('runPrompt').focus(); }

async function saveFactory() {
  const res = await fetch('/api/save', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify(state) });
  const data = await res.json();
  if (!res.ok) { toast('Save failed: ' + data.error); return false; }
  lastYaml = data.yaml;
  document.getElementById('yamlPreview').textContent = lastYaml;
  const b = document.getElementById('saveStatus');
  b.textContent = 'Saved ✔ (' + data.lockCount + ' locked)';
  b.className = 'badge ok';
  if (state.secrets.slackWebhookUrl) state.secretsConfigured.slackWebhook = true;
  toast('Saved factory.yaml + factory.lock (' + data.files.length + ' files)');
  return true;
}

async function testSlack() {
  const res = await fetch('/api/test-slack', {
    method: 'POST',
    headers: {'content-type':'application/json'},
    body: JSON.stringify({ webhookUrl: state.secrets.slackWebhookUrl, factoryName: state.name }),
  });
  const data = await res.json();
  toast((data.ok ? '✅ ' : '⚠️ ') + data.message);
}

async function startRun() {
  const ok = await saveFactory();
  if (!ok) return;
  const prompt = document.getElementById('runPrompt').value;
  const repoPath = document.getElementById('runRepo').value;
  document.getElementById('runLogs').textContent = 'Starting workflow run...';
  const res = await fetch('/api/run', {
    method: 'POST',
    headers: {'content-type':'application/json'},
    body: JSON.stringify({ prompt, repoPath, enableProxy: state.enforceProxy }),
  });
  const data = await res.json();
  if (!res.ok) { toast('Run failed: ' + data.error); return; }
  pollRun(data.runId);
}

function pollRun(runId) {
  clearInterval(pollTimer);
  const fetchStatus = async () => {
    const res = await fetch('/api/runs/' + encodeURIComponent(runId));
    if (!res.ok) return;
    activeRun = await res.json();
    const badge = document.getElementById('runBadge');
    badge.textContent = activeRun.runId + ' · ' + activeRun.status;
    badge.className = 'badge ' + (activeRun.status === 'SUCCEEDED' ? 'ok' : activeRun.status === 'AWAITING_HUMAN' ? 'warn' : '');
    let out = activeRun.logs.join('\\n');
    if (activeRun.error) out += '\\n\\nERROR: ' + activeRun.error;
    for (const a of (activeRun.artifacts || [])) {
      if (a.preview) out += '\\n\\n--- ' + a.name + ' ---\\n' + a.preview.slice(0, 1200);
    }
    document.getElementById('runLogs').textContent = out;
    document.getElementById('qaBox').style.display = activeRun.status === 'AWAITING_HUMAN' ? 'flex' : 'none';
    render();
    if (activeRun.status !== 'RUNNING') clearInterval(pollTimer);
  };
  fetchStatus();
  pollTimer = setInterval(fetchStatus, 600);
}

async function resumeRun(mode) {
  if (!activeRun || !activeRun.resumeToken) return;
  const text = document.getElementById('qaAnswer').value;
  await fetch('/api/resume', {
    method: 'POST',
    headers: {'content-type':'application/json'},
    body: JSON.stringify({
      runId: activeRun.runId,
      token: activeRun.resumeToken,
      approved: mode === 'approve',
      revise: mode === 'revise',
      answer: mode === 'approve' ? text : undefined,
      feedback: mode === 'revise' ? text : undefined,
    }),
  });
  document.getElementById('qaAnswer').value = '';
  document.getElementById('qaBox').style.display = 'none';
  pollRun(activeRun.runId);
}

init();
</script>
</body>
</html>`;
