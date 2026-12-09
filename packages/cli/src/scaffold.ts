import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  API_VERSION,
  type FactoryManifest,
  type GateManifest,
  type HookAction,
  type HooksConfig,
  type SandboxConfig,
  type TriggerConfig,
  type WorkStep,
  type WorkflowStep,
} from "@open-factory/spec";
import {
  generateLockfile,
  loadFactoryFile,
  stringifyYaml,
  validateWorkflowGraph,
  writeLockfile,
} from "@open-factory/pack";
import {
  detectLocalContext,
  sendTestSlackPing,
  upsertDotEnv,
  writeDotEnvExample,
} from "./env.js";
import {
  PromptCancelledError,
  askConfirm,
  askHorizontal,
  askText,
  askVertical,
  renderBox,
  ui,
} from "./prompts.js";

const execFileAsync = promisify(execFile);

export type SandboxDriverChoice = "local" | "docker" | "firecracker";
export type CodingAgentChoice = "claude" | "codex" | "gemini";
export type TestRunnerChoice = "node" | "pytest" | "go" | "cargo";
export type PresetChoice = "spec-to-pr" | "bugfix" | "code-review" | "plan-to-pr" | "minimal";
export type TriggerKindChoice = "manual" | "github-issue-labeled" | "webhook" | "cron";

function slugify(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "my-factory"
  );
}

function uniqueStepId(base: string, steps: WorkflowStep[]): string {
  if (!steps.some((s) => s.id === base)) return base;
  let n = 2;
  while (steps.some((s) => s.id === `${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

function formatTriggers(triggers: TriggerConfig[]): string {
  if (triggers.length === 0) return "⚡ manual";
  return triggers
    .map((t) => {
      if (t.type === "github-issue-labeled") {
        const lbl = typeof t.match?.label === "string" ? t.match.label : "ai-ready";
        return `🏷️ issue:${lbl}`;
      }
      if (t.type === "webhook") {
        const route = typeof t.match?.path === "string" ? t.match.path : "/trigger";
        return `🌐 ${route}`;
      }
      if (t.type === "cron") {
        const sched = typeof t.match?.schedule === "string" ? t.match.schedule : "30m";
        return `⏰ ${sched}`;
      }
      return "⚡ manual";
    })
    .join(" + ");
}

export function formatPipeline(steps: WorkflowStep[], triggers: TriggerConfig[] = []): string {
  const parts: string[] = [formatTriggers(triggers)];
  if (steps.length === 0) {
    parts.push(ui.dim("(empty)"));
    return parts.join(" → ");
  }
  for (const step of steps) {
    if (step.kind === "work") {
      const icon = step.command?.includes("spec")
        ? "📄"
        : step.command?.includes("plan")
          ? "📋"
          : step.command?.includes("review")
            ? "🔍"
            : "🤖";
      parts.push(`${icon} ${ui.bold(step.id)}`);
    } else if (step.kind === "approve") {
      const icon = step.worker === "slack-approval" ? "💬" : "✋";
      parts.push(`${icon} ${ui.magenta(step.id)}`);
    } else if (step.kind === "verify") {
      const retry = step.onFailure ? ui.yellow(` ↺ ${step.onFailure.loopTo}`) : "";
      parts.push(`🧪 ${ui.bold(step.id)}${retry}`);
    }
  }
  return parts.join(" → ");
}

function autoInputsForStep(
  kind: "spec" | "plan" | "implement" | "review" | "approve" | "verify",
  steps: WorkflowStep[],
): string[] {
  const inputs: string[] = [];
  if (kind === "spec" || kind === "plan" || kind === "implement" || kind === "review") {
    inputs.push("task", "repo");
    for (const s of steps) {
      if (s.kind === "work") {
        for (const o of s.outputs) {
          inputs.push(`${s.id}.${o}`);
        }
      } else if (s.kind === "approve") {
        inputs.push(`${s.id}.answers`);
      }
    }
    return Array.from(new Set(inputs));
  }

  if (kind === "approve") {
    inputs.push("task");
    const lastWork = [...steps].reverse().find((s): s is WorkStep => s.kind === "work");
    if (lastWork && lastWork.outputs[0]) {
      inputs.push(`${lastWork.id}.${lastWork.outputs[0]}`);
    }
    return inputs;
  }

  inputs.push("repo");
  const lastImpl =
    [...steps]
      .reverse()
      .find((s): s is WorkStep => s.kind === "work" && s.outputs.includes("changes")) ??
    [...steps].reverse().find((s): s is WorkStep => s.kind === "work");
  if (lastImpl && lastImpl.outputs[0]) {
    inputs.push(`${lastImpl.id}.${lastImpl.outputs[0]}`);
  }
  return inputs;
}

export function holdoutTemplates(runner: TestRunnerChoice): {
  manifest: { command: string[]; copyTo: string };
  testFile: { name: string; content: string };
} {
  if (runner === "pytest") {
    return {
      manifest: { command: ["pytest", "-q", ".holdout-tests"], copyTo: ".holdout-tests" },
      testFile: {
        name: "test_acceptance.py",
        content: `def test_acceptance():\n    # Hidden acceptance check run out-of-band by Open Factory Verifier\n    assert True\n`,
      },
    };
  }
  if (runner === "go") {
    return {
      manifest: { command: ["go", "test", "./..."], copyTo: "holdout_test" },
      testFile: {
        name: "acceptance_test.go",
        content: `package holdout_test\n\nimport "testing"\n\nfunc TestAcceptance(t *testing.T) {}\n`,
      },
    };
  }
  if (runner === "cargo") {
    return {
      manifest: { command: ["cargo", "test"], copyTo: "tests" },
      testFile: {
        name: "holdout_acceptance.rs",
        content: `#[test]\nfn holdout_acceptance() {\n    assert!(true);\n}\n`,
      },
    };
  }
  return {
    manifest: {
      command: ["node", "--test", ".holdout-tests/acceptance.test.mjs"],
      copyTo: ".holdout-tests",
    },
    testFile: {
      name: "acceptance.test.mjs",
      content: `import assert from "node:assert/strict";\nimport { test } from "node:test";\n\ntest("hidden holdout acceptance check", () => {\n  assert.equal(1 + 1, 2);\n});\n`,
    },
  };
}

export function makeSandboxConfig(driver: SandboxDriverChoice, agent: CodingAgentChoice): SandboxConfig {
  if (driver === "docker") {
    return {
      driver: "docker",
      image: "node:22-slim",
      egress: "deny-all",
      env: { FACTORY_AGENT: agent },
    };
  }
  if (driver === "firecracker") {
    return {
      driver: "firecracker",
      image: "/var/lib/open-factory/rootfs.ext4",
      egress: "deny-all",
      env: { FACTORY_AGENT: agent },
    };
  }
  return {
    driver: "local",
    image: "local:node",
    egress: "allowlist",
    env: { FACTORY_AGENT: agent },
  };
}

export function defaultReleaseGate(
  name: string,
  engine: "builtin" | "opa-wasm",
  hasVerify: boolean,
  requireSlsaL3 = false,
): GateManifest {
  if (engine === "opa-wasm") {
    return {
      apiVersion: API_VERSION,
      kind: "Gate",
      metadata: { name, labels: {} },
      spec: {
        selector: { matchPublisher: "github-pr" },
        engine: "opa-wasm",
        wasmPath: "./policy.wasm",
        requiredPredicates: [
          "https://slsa.dev/provenance/v1",
          ...(hasVerify ? ["https://factory.oss/eval-summary/v1"] : []),
        ],
        rules: [],
      },
    };
  }

  return {
    apiVersion: API_VERSION,
    kind: "Gate",
    metadata: { name, labels: {} },
    spec: {
      selector: { matchPublisher: "github-pr" },
      engine: "builtin",
      requiredPredicates: [
        "https://slsa.dev/provenance/v1",
        ...(hasVerify ? ["https://factory.oss/eval-summary/v1"] : []),
      ],
      rules: [
        {
          id: "verified-ledger",
          field: "ledger.verifiedSignerCount",
          op: ">=",
          value: 1,
          message: "At least one cryptographically signed Control Plane attestation is required",
          onFail: "DENY",
        },
        ...(requireSlsaL3
          ? [
              {
                id: "slsa-level-3",
                field: "ledger.slsaBuildLevel",
                op: ">=" as const,
                value: 3,
                message: "Hermetic SLSA Build Level 3 isolation (--network=none) is required",
                onFail: "DENY" as const,
              },
            ]
          : []),
        ...(hasVerify
          ? [
              {
                id: "holdout-pass",
                field: "ledger.evalPassRate",
                op: ">=" as const,
                value: 1,
                message: "Out-of-band holdout verifier must achieve 100% pass rate",
                onFail: "DENY" as const,
              },
            ]
          : []),
      ],
    },
  };
}

function emptyHooksConfig(): HooksConfig {
  return {
    beforeRun: [],
    afterRun: [],
    beforeStep: [],
    afterStep: [],
    onRetry: [],
    onAwaitingHuman: [],
    onGateDeny: [],
    onFailure: [],
  };
}

function pruneEmptyHooks(hooks: HooksConfig | undefined): HooksConfig | undefined {
  if (!hooks) return undefined;
  const hasAny = Object.values(hooks).some((arr) => arr.length > 0);
  return hasAny ? hooks : undefined;
}

export async function createHoldoutFiles(
  baseDir: string,
  holdoutRelDir: string,
  runner: TestRunnerChoice,
): Promise<string[]> {
  const absDir = path.join(baseDir, holdoutRelDir);
  await mkdir(absDir, { recursive: true });
  const tpl = holdoutTemplates(runner);
  await writeFile(
    path.join(absDir, "holdout.json"),
    JSON.stringify(tpl.manifest, null, 2) + "\n",
    "utf8",
  );
  await writeFile(path.join(absDir, tpl.testFile.name), tpl.testFile.content, "utf8");
  return [path.join(holdoutRelDir, "holdout.json"), path.join(holdoutRelDir, tpl.testFile.name)];
}

export function sanitizeManifestForYaml(manifest: FactoryManifest): Record<string, unknown> {
  const cfg = manifest.config;
  const hooks = pruneEmptyHooks(cfg.hooks);
  const compactHooks: Record<string, HookAction[]> = {};
  if (hooks) {
    for (const [k, v] of Object.entries(hooks)) {
      if (v.length > 0) compactHooks[k] = v;
    }
  }

  return {
    apiVersion: manifest.apiVersion,
    kind: manifest.kind,
    metadata: manifest.metadata,
    config: {
      ...(cfg.extends ? { extends: cfg.extends } : {}),
      ...(cfg.plugins && cfg.plugins.length > 0 ? { plugins: cfg.plugins } : {}),
      ...(Object.keys(compactHooks).length > 0 ? { hooks: compactHooks } : {}),
      sandboxes: cfg.sandboxes,
      workflow: cfg.workflow,
      ...(cfg.triggers.length > 0 ? { triggers: cfg.triggers } : {}),
      publishers: cfg.publishers,
    },
  };
}

export function buildPresetSteps(preset: PresetChoice, approver = "manual-approval"): WorkflowStep[] {
  if (preset === "spec-to-pr") {
    return [
      {
        id: "spec",
        kind: "work",
        sandbox: "default",
        worker: "open-factory-coding-agent",
        command: ["--mode", "spec"],
        inputs: ["task", "repo"],
        outputs: ["spec"],
      },
      {
        id: "clarify",
        kind: "approve",
        worker: approver,
        prompt: "Review spec.md and reply with answers to any clarifying questions",
        inputs: ["task", "spec.spec"],
      },
      {
        id: "plan",
        kind: "work",
        sandbox: "default",
        worker: "open-factory-coding-agent",
        command: ["--mode", "plan"],
        inputs: ["task", "repo", "spec.spec", "clarify.answers"],
        outputs: ["plan"],
      },
      {
        id: "implement",
        kind: "work",
        sandbox: "default",
        worker: "open-factory-coding-agent",
        command: ["--mode", "implement"],
        inputs: ["task", "repo", "spec.spec", "clarify.answers", "plan.plan"],
        outputs: ["changes"],
      },
      {
        id: "grade-holdout",
        kind: "verify",
        verifier: "testcontainers",
        holdoutSuite: "./holdout",
        inputs: ["repo", "implement.changes"],
        outputs: [],
        onFailure: { loopTo: "implement", maxIterations: 3 },
      },
    ];
  }

  if (preset === "plan-to-pr") {
    return [
      {
        id: "plan",
        kind: "work",
        sandbox: "default",
        worker: "open-factory-coding-agent",
        command: ["--mode", "plan"],
        inputs: ["task", "repo"],
        outputs: ["plan"],
      },
      {
        id: "approve-plan",
        kind: "approve",
        worker: approver,
        prompt: "Review plan.md and approve or reply with adjustments",
        inputs: ["task", "plan.plan"],
      },
      {
        id: "implement",
        kind: "work",
        sandbox: "default",
        worker: "open-factory-coding-agent",
        command: ["--mode", "implement"],
        inputs: ["task", "repo", "plan.plan", "approve-plan.answers"],
        outputs: ["changes"],
      },
      {
        id: "grade-holdout",
        kind: "verify",
        verifier: "testcontainers",
        holdoutSuite: "./holdout",
        inputs: ["repo", "implement.changes"],
        outputs: [],
        onFailure: { loopTo: "implement", maxIterations: 3 },
      },
    ];
  }

  if (preset === "code-review") {
    return [
      {
        id: "review",
        kind: "work",
        sandbox: "default",
        worker: "open-factory-coding-agent",
        command: ["--mode", "review"],
        inputs: ["task", "repo"],
        outputs: ["review"],
      },
    ];
  }

  if (preset === "minimal") {
    return [
      {
        id: "spec",
        kind: "work",
        sandbox: "default",
        worker: "open-factory-coding-agent",
        command: ["--mode", "spec"],
        inputs: ["task", "repo"],
        outputs: ["spec"],
      },
    ];
  }

  // bugfix
  return [
    {
      id: "implement",
      kind: "work",
      sandbox: "default",
      worker: "open-factory-coding-agent",
      command: ["--mode", "implement"],
      inputs: ["task", "repo"],
      outputs: ["changes"],
    },
    {
      id: "grade-holdout",
      kind: "verify",
      verifier: "testcontainers",
      holdoutSuite: "./holdout",
      inputs: ["repo", "implement.changes"],
      outputs: [],
      onFailure: { loopTo: "implement", maxIterations: 3 },
    },
  ];
}

async function promptForTrigger(
  nonInteractive: boolean,
  triggerFlag?: TriggerKindChoice,
  flags: Record<string, string | boolean> = {},
  detectedGithubRepo?: string,
): Promise<TriggerConfig> {
  const kind: TriggerKindChoice =
    triggerFlag ??
    (nonInteractive
      ? "manual"
      : await askVertical<TriggerKindChoice>("2. How should this factory start?", [
          {
            value: "manual",
            label: "⚡ Run manually from CLI",
            hint: "Pass --prompt, --issue, or task.json whenever you want",
          },
          {
            value: "github-issue-labeled",
            label: "🏷️ Watch GitHub issues with a label",
            hint: "Auto-triggers whenever an issue gets labeled (via `factory watch`)",
          },
          {
            value: "webhook",
            label: "🌐 Receive a webhook (Confluence / Jira / Slack)",
            hint: "Starts a local HTTP endpoint (`POST /trigger` via `factory watch`)",
          },
          {
            value: "cron",
            label: "⏰ Run on a recurring schedule",
            hint: "Runs automatically every N minutes/hours (via `factory watch`)",
          },
        ]));

  if (kind === "github-issue-labeled") {
    const label =
      typeof flags.label === "string"
        ? flags.label
        : nonInteractive
          ? "ai-ready"
          : await askText("   GitHub label to watch", "ai-ready");
    const repo =
      typeof flags["gh-repo"] === "string"
        ? flags["gh-repo"]
        : detectedGithubRepo ?? "";
    return {
      type: "github-issue-labeled",
      match: { label, ...(repo ? { repo } : {}) },
    };
  }

  if (kind === "webhook") {
    const route =
      typeof flags.path === "string"
        ? flags.path
        : nonInteractive
          ? "/trigger"
          : await askText("   Webhook endpoint path", "/trigger");
    return { type: "webhook", match: { path: route } };
  }

  if (kind === "cron") {
    const schedule =
      typeof flags.schedule === "string"
        ? flags.schedule
        : nonInteractive
          ? "30m"
          : await askText("   Schedule interval (e.g. 15m, 1h)", "30m");
    return { type: "cron", match: { schedule } };
  }

  return { type: "manual" };
}

/**
 * `factory init [dir]` — Dead-simple 3-question setup that auto-detects your repo, agent, and test runner.
 * For visual editing & tweaking any block/prompt/Slack webhook, run `factory studio`.
 */
export async function runInitCommand(
  positionals: string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  const nonInteractive = Boolean(flags.yes || flags.y);
  const targetArg = positionals[0];

  try {
    const detected = await detectLocalContext(process.cwd());
    const factoryName = slugify(
      typeof flags.name === "string"
        ? flags.name
        : targetArg
          ? path.basename(targetArg)
          : detected.githubRepo
            ? `${detected.githubRepo.split("/")[1]}-factory`
            : "my-factory",
    );
    const outDir = path.resolve(process.cwd(), targetArg ?? factoryName);

    console.log(`\n${ui.bold("🏭 Open Factory")} ${ui.dim("— 3-step setup")}`);
    console.log(
      ui.dim(
        `Detected: ${detected.agent} CLI ${detected.agentInstalled ? "✔" : "(not found)"} · tests: ${detected.testRunner}${detected.githubRepo ? ` · repo: ${detected.githubRepo}` : ""}\n`,
      ),
    );

    // Question 1: What should this factory do? (Vertical — descriptive!)
    const presetFlag = typeof flags.preset === "string" ? (flags.preset as PresetChoice) : undefined;
    const preset: PresetChoice =
      presetFlag ??
      (nonInteractive
        ? "spec-to-pr"
        : await askVertical<PresetChoice>("1. What should this factory do?", [
            {
              value: "spec-to-pr",
              label: "📄 Spec → Questions → Plan → Code → Tests → PR",
              hint: "Full feature flow: drafts spec, pauses for your answers, plans, codes & verifies",
            },
            {
              value: "bugfix",
              label: "🐛 Bugfix → Tests → PR",
              hint: "Fast autonomous loop: edits repo, runs hidden tests (up to 3 retries), opens PR",
            },
            {
              value: "code-review",
              label: "🔍 Code & Security Review",
              hint: "Read-only AI audit producing a signed review report",
            },
          ]));

    // Question 2: How should it start? (Vertical — descriptive!)
    const triggerFlag =
      typeof flags.trigger === "string" ? (flags.trigger as TriggerKindChoice) : undefined;
    const primaryTrigger = await promptForTrigger(
      nonInteractive,
      triggerFlag,
      flags,
      detected.githubRepo,
    );
    const triggers: TriggerConfig[] = [primaryTrigger];

    // Question 3: Where should it ask questions / approvals? (Horizontal — 2 quick pills!)
    let approver: "manual-approval" | "slack-approval" =
      flags.approver === "slack-approval" || flags.approver === "slack"
        ? "slack-approval"
        : "manual-approval";
    const envToSave: Record<string, string> = {};
    let slackTested = false;

    const needsApproval = preset === "spec-to-pr" || preset === "plan-to-pr";
    if (needsApproval && !nonInteractive && !flags.approver) {
      const channel = await askHorizontal<"cli" | "slack">(
        "3. Ask questions via",
        [
          { value: "cli", label: "✋ Terminal (CLI)", hint: "Pause & resume with `factory resume --answer`" },
          { value: "slack", label: "💬 Slack", hint: "Posts a Slack card when it has questions, pauses at zero compute" },
        ],
      );
      if (channel === "slack") {
        approver = "slack-approval";
        const slackMode = await askHorizontal<"webhook" | "bot" | "later">(
          "   Slack setup",
          [
            {
              value: "webhook",
              label: "🔗 Webhook URL",
              hint: "Fastest: api.slack.com/apps → Incoming Webhooks → Add to Channel",
            },
            { value: "bot", label: "🤖 Bot Token", hint: "SLACK_BOT_TOKEN (xoxb-...) + channel ID" },
            { value: "later", label: "🧪 Dry-run for now", hint: "Configure later in `.env` or `factory studio`" },
          ],
        );

        if (slackMode === "webhook") {
          const url = await askText("   Paste SLACK_WEBHOOK_URL (or Enter to skip)", "");
          if (url) {
            envToSave.SLACK_WEBHOOK_URL = url;
            const testNow = await askConfirm("   Send a test message to Slack now?", true);
            if (testNow) {
              const ping = await sendTestSlackPing({ webhookUrl: url, factoryName });
              console.log(
                `   ${ping.ok ? ui.green("✔") : ui.yellow("!")} ${ping.message}`,
              );
              slackTested = ping.ok;
            }
          }
        } else if (slackMode === "bot") {
          const token = await askText("   SLACK_BOT_TOKEN (xoxb-...)", "");
          const chan = await askText("   SLACK_CHANNEL (e.g. C0123456)", "");
          if (token) envToSave.SLACK_BOT_TOKEN = token;
          if (chan) envToSave.SLACK_CHANNEL = chan;
          if (token && chan) {
            const testNow = await askConfirm("   Send a test message to Slack now?", true);
            if (testNow) {
              const ping = await sendTestSlackPing({
                botToken: token,
                channel: chan,
                factoryName,
              });
              console.log(`   ${ping.ok ? ui.green("✔") : ui.yellow("!")} ${ping.message}`);
              slackTested = ping.ok;
            }
          }
        }
      }
    }

    // Smart defaults (zero jargon questions — editable anytime in `factory studio`)
    const agent: CodingAgentChoice =
      typeof flags.agent === "string" ? (flags.agent as CodingAgentChoice) : detected.agent;
    const sandboxDriver: SandboxDriverChoice =
      typeof flags.sandbox === "string" ? (flags.sandbox as SandboxDriverChoice) : "local";
    const maxCostUsd =
      typeof flags["max-cost"] === "string" ? Number.parseFloat(flags["max-cost"]) || 5.0 : 5.0;
    const enforceProxy = flags["no-proxy"] !== true;
    const steps = buildPresetSteps(preset, approver);

    await mkdir(outDir, { recursive: true });
    const createdFiles: string[] = [];

    for (const s of steps) {
      if (s.kind === "verify") {
        createdFiles.push(
          ...(await createHoldoutFiles(outDir, s.holdoutSuite.replace(/^\.\//, ""), detected.testRunner)),
        );
      }
    }

    const hasVerify = steps.some((s) => s.kind === "verify");
    const gateName = "release-gate";
    const gateManifest = defaultReleaseGate(
      gateName,
      "builtin",
      hasVerify,
      sandboxDriver === "docker" || sandboxDriver === "firecracker",
    );
    await mkdir(path.join(outDir, "gates"), { recursive: true });
    await writeFile(
      path.join(outDir, "gates", `${gateName}.yaml`),
      stringifyYaml(gateManifest),
      "utf8",
    );
    createdFiles.push(`gates/${gateName}.yaml`);

    const manifest: FactoryManifest = {
      apiVersion: API_VERSION,
      kind: "Factory",
      metadata: {
        name: factoryName,
        labels: { managedBy: "open-factory" },
      },
      config: {
        sandboxes: {
          default: makeSandboxConfig(sandboxDriver, agent),
        },
        workflow: {
          budget: {
            maxDuration: "20m",
            maxCostUsd,
            enforceProxyMetering: enforceProxy,
          },
          steps,
        },
        triggers,
        publishers: [
          {
            name: "github-pr",
            driver: "github-pr",
            requireGates: [gateName],
            options: { dryRun: true },
          },
        ],
      },
    };

    const factoryYamlPath = path.join(outDir, "factory.yaml");
    await writeFile(factoryYamlPath, stringifyYaml(sanitizeManifestForYaml(manifest)), "utf8");
    createdFiles.unshift("factory.yaml");

    await writeFile(
      path.join(outDir, "task.json"),
      JSON.stringify(
        {
          id: "task-001",
          type: "feature",
          title: `Starter task for ${factoryName}`,
          description: "Describe what you want built or fixed (or pass --prompt / --issue).",
          payload: {},
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    createdFiles.push("task.json");

    // Tailored .env.example + safe .env (gitignored!)
    const envKeys: Array<{ key: string; hint: string }> = [
      {
        key:
          agent === "codex"
            ? "OPENAI_API_KEY"
            : agent === "gemini"
              ? "GEMINI_API_KEY"
              : "ANTHROPIC_API_KEY",
        hint: `Used by Control-Plane LLM Proxy (--proxy) for ${agent} (hard $${maxCostUsd} cap)`,
      },
    ];
    if (approver === "slack-approval") {
      envKeys.push({
        key: "SLACK_WEBHOOK_URL",
        hint: "Slack Incoming Webhook URL for human approval & Q&A cards",
      });
    }
    await writeDotEnvExample(outDir, envKeys);
    createdFiles.push(".env.example");
    if (Object.keys(envToSave).length > 0) {
      await upsertDotEnv(outDir, envToSave);
      createdFiles.push(".env (gitignored)");
    }

    const errors = validateWorkflowGraph(manifest);
    if (errors.length > 0) {
      console.error(ui.red("\nValidation error:"));
      for (const e of errors) console.error(`  - ${e}`);
      return 1;
    }

    const lock = await generateLockfile(manifest, { baseDir: outDir });
    await writeLockfile(path.join(outDir, "factory.lock"), lock);
    createdFiles.push("factory.lock");

    const relOut = path.relative(process.cwd(), outDir) || ".";
    const relYaml = path.join(relOut, "factory.yaml");

    console.log(
      "\n" +
        renderBox([
          `${ui.green("✅ Ready!")} ${ui.bold(relOut + "/")} ${ui.dim(`(${agent} · ${sandboxDriver} · $${maxCostUsd} proxy cap)`)}`,
          "",
          formatPipeline(steps, triggers),
        ]).join("\n"),
    );

    console.log(`\n${ui.bold("Readiness checklist:")}`);
    console.log(
      `  ${detected.agentInstalled ? ui.green("✔") : ui.yellow("○")} ${agent} CLI ${detected.agentInstalled ? "detected" : "not found on PATH"}`,
    );
    if (approver === "slack-approval") {
      const hasSlack = Boolean(envToSave.SLACK_WEBHOOK_URL || envToSave.SLACK_BOT_TOKEN || detected.hasSlackEnv);
      console.log(
        `  ${hasSlack ? ui.green("✔") : ui.yellow("○")} Slack approval ${slackTested ? "connected & tested" : hasSlack ? "configured in .env" : "dry-run (add SLACK_WEBHOOK_URL in .env or Studio)"}`,
      );
    }
    console.log(`  ${ui.green("✔")} Validated & locked (${createdFiles.join(", ")})`);

    console.log(`\n${ui.bold("Next:")}`);
    console.log(`  ${ui.cyan(`npm run factory -- studio -f ${relYaml}`)}   ${ui.dim("# open Visual Studio in browser")}`);
    console.log(
      `  ${ui.cyan(`npm run factory -- run -f ${relYaml} --prompt "Your task" --repo <git-repo>`)}`,
    );
    if (primaryTrigger.type !== "manual") {
      console.log(
        `  ${ui.cyan(`npm run factory -- watch -f ${relYaml} --repo <git-repo> --prevent-sleep`)}`,
      );
    }
    console.log("");

    return 0;
  } catch (err) {
    if (err instanceof PromptCancelledError) {
      console.log(ui.yellow("\nCancelled."));
      return 130;
    }
    throw err;
  }
}

/**
 * `factory add [trigger|step|approve|verifier|gate|hook] [name] [-f factory.yaml]`
 */
export async function runAddCommand(
  positionals: string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  const nonInteractive = Boolean(flags.yes || flags.y);
  const file = typeof flags.file === "string" ? flags.file : "factory.yaml";
  const factoryPath = path.resolve(process.cwd(), file);
  const baseDir = path.dirname(factoryPath);

  if (!existsSync(factoryPath)) {
    console.error(
      ui.red(`Factory manifest not found at ${factoryPath}. Run \`factory init\` first or pass -f <path>.`),
    );
    return 1;
  }

  try {
    const manifest = await loadFactoryFile(factoryPath);
    const steps = manifest.config.workflow.steps;
    const triggers = manifest.config.triggers;
    const defaultSandboxKey = Object.keys(manifest.config.sandboxes)[0] ?? "default";
    if (!manifest.config.sandboxes[defaultSandboxKey]) {
      manifest.config.sandboxes[defaultSandboxKey] = makeSandboxConfig("local", "claude");
    }

    console.log(`\n${ui.dim("Current:")} ${formatPipeline(steps, triggers)}\n`);

    let sub = positionals[0];
    if (!sub) {
      if (nonInteractive) {
        console.error("Usage: factory add <trigger|step|approve|verifier|gate|hook> [name] -f <factory.yaml>");
        return 1;
      }
      sub = await askHorizontal("Add", [
        { value: "trigger", label: "⚡ Trigger", hint: "github-issue-labeled, webhook, cron, manual" },
        { value: "step", label: "🤖 AI Step", hint: "spec, plan, implement, or review" },
        { value: "approve", label: "💬 Approve", hint: "slack-approval or manual-approval pause" },
        { value: "verifier", label: "🧪 Holdout", hint: "out-of-band test verifier + retry loop" },
        { value: "gate", label: "🛡️ Gate", hint: "builtin or opa-wasm policy" },
        { value: "hook", label: "🪝 Webhook", hint: "lifecycle webhook notification" },
      ]);
    }

    const nameArg = positionals[1];

    if (sub === "trigger") {
      const validTriggers: TriggerKindChoice[] = ["manual", "github-issue-labeled", "webhook", "cron"];
      const triggerFlag =
        nameArg && validTriggers.includes(nameArg as TriggerKindChoice)
          ? (nameArg as TriggerKindChoice)
          : undefined;
      triggers.push(await promptForTrigger(nonInteractive, triggerFlag, flags));
    } else if (sub === "step") {
      type StepRole = "spec" | "plan" | "implement" | "review";
      const validRoles: StepRole[] = ["spec", "plan", "implement", "review"];
      const role: StepRole =
        typeof flags.mode === "string" && validRoles.includes(flags.mode as StepRole)
          ? (flags.mode as StepRole)
          : nonInteractive
            ? "implement"
            : await askHorizontal<StepRole>("AI Role", [
                { value: "spec", label: "📄 Spec", hint: "drafts spec.md + clarifying questions" },
                { value: "plan", label: "📋 Plan", hint: "read-only file-by-file plan.md" },
                { value: "implement", label: "🤖 Implement", hint: "edits repo → changes.patch" },
                { value: "review", label: "🔍 Review", hint: "read-only code & security review.md" },
              ]);
      const id = slugify(nameArg ?? uniqueStepId(role, steps));
      const outName = role === "implement" ? "changes" : role;
      steps.push({
        id,
        kind: "work",
        sandbox: defaultSandboxKey,
        worker: "open-factory-coding-agent",
        command: ["--mode", role],
        inputs: autoInputsForStep(role, steps),
        outputs: [outName],
      });
    } else if (sub === "approve") {
      const channel: "slack-approval" | "manual-approval" =
        flags.channel === "slack" || flags.channel === "slack-approval"
          ? "slack-approval"
          : flags.channel === "manual" || flags.channel === "manual-approval"
            ? "manual-approval"
            : nonInteractive
              ? "slack-approval"
              : await askHorizontal("Channel", [
                  { value: "slack-approval", label: "💬 Slack", hint: "Slack Block Kit card + Q&A resume" },
                  { value: "manual-approval", label: "✋ CLI", hint: "`factory resume --answer`" },
                ]);
      const id = slugify(nameArg ?? uniqueStepId("approve-plan", steps));
      const prompt =
        typeof flags.prompt === "string"
          ? flags.prompt
          : "Review upstream artifacts and reply with approval or answers";
      steps.push({
        id,
        kind: "approve",
        worker: channel,
        prompt,
        inputs: autoInputsForStep("approve", steps),
      });
    } else if (sub === "verifier") {
      const runner: TestRunnerChoice =
        typeof flags.runner === "string"
          ? (flags.runner as TestRunnerChoice)
          : nonInteractive
            ? "node"
            : await askHorizontal<TestRunnerChoice>("Runner", [
                { value: "node", label: "node --test" },
                { value: "pytest", label: "pytest" },
                { value: "go", label: "go test" },
                { value: "cargo", label: "cargo test" },
              ]);
      const id = slugify(nameArg ?? uniqueStepId("grade-holdout", steps));
      const holdoutRel = existsSync(path.join(baseDir, "holdout")) ? `./holdout-${id}` : "./holdout";
      await createHoldoutFiles(baseDir, holdoutRel, runner);
      const lastWork = [...steps].reverse().find((s) => s.kind === "work");
      steps.push({
        id,
        kind: "verify",
        verifier: "testcontainers",
        holdoutSuite: holdoutRel,
        inputs: autoInputsForStep("verify", steps),
        outputs: [],
        ...(lastWork ? { onFailure: { loopTo: lastWork.id, maxIterations: 3 } } : {}),
      });
    } else if (sub === "gate") {
      const engine: "builtin" | "opa-wasm" =
        flags.engine === "opa-wasm"
          ? "opa-wasm"
          : flags.engine === "builtin" || nonInteractive
            ? "builtin"
            : await askHorizontal("Gate", [
                { value: "builtin", label: "🛡️ Builtin YAML", hint: "declarative rules" },
                { value: "opa-wasm", label: "🛡️ OPA WASM", hint: "compiled Rego policy" },
              ]);
      const gateName = slugify(nameArg ?? "security-gate");
      const gateManifest = defaultReleaseGate(
        gateName,
        engine,
        steps.some((s) => s.kind === "verify"),
      );
      await mkdir(path.join(baseDir, "gates"), { recursive: true });
      await writeFile(
        path.join(baseDir, "gates", `${gateName}.yaml`),
        stringifyYaml(gateManifest),
        "utf8",
      );
      for (const pub of manifest.config.publishers) {
        if (!pub.requireGates.includes(gateName)) pub.requireGates.push(gateName);
      }
    } else if (sub === "hook") {
      const validEvents: Array<keyof HooksConfig> = [
        "onAwaitingHuman",
        "onGateDeny",
        "onFailure",
        "afterRun",
        "beforeStep",
        "afterStep",
        "onRetry",
        "beforeRun",
      ];
      const ev: keyof HooksConfig =
        nameArg && validEvents.includes(nameArg as keyof HooksConfig)
          ? (nameArg as keyof HooksConfig)
          : nonInteractive
            ? "onAwaitingHuman"
            : await askHorizontal("Event", [
                { value: "onAwaitingHuman", label: "⏸️ onAwaitingHuman" },
                { value: "onGateDeny", label: "🛡️ onGateDeny" },
                { value: "onFailure", label: "❌ onFailure" },
                { value: "afterRun", label: "✅ afterRun" },
                { value: "onRetry", label: "🔁 onRetry" },
              ]);
      const url =
        typeof flags.webhook === "string"
          ? flags.webhook
          : nonInteractive
            ? "https://hooks.slack.com/services/REPLACE/ME/HERE"
            : await askText("Webhook URL", "https://hooks.slack.com/services/REPLACE/ME/HERE");
      const hookName = slugify(typeof flags.name === "string" ? flags.name : `${ev}-webhook`);
      if (!manifest.config.hooks) manifest.config.hooks = emptyHooksConfig();
      manifest.config.hooks[ev].push({ name: hookName, webhook: url, continueOnError: true });
    } else {
      console.error(`Unknown \`factory add\` target "${sub}". Expected: trigger, step, approve, verifier, gate, or hook.`);
      return 1;
    }

    const errors = validateWorkflowGraph(manifest);
    if (errors.length > 0) {
      console.error(ui.red("Refusing to write invalid factory.yaml:"));
      for (const e of errors) console.error(`  - ${e}`);
      return 1;
    }

    await writeFile(factoryPath, stringifyYaml(sanitizeManifestForYaml(manifest)), "utf8");
    const lockPath = path.join(baseDir, "factory.lock");
    if (existsSync(lockPath)) {
      const lock = await generateLockfile(manifest, { baseDir });
      await writeLockfile(lockPath, lock);
    }

    console.log(
      "\n" +
        renderBox([
          `${ui.green("✔ Updated")} ${ui.bold(path.relative(process.cwd(), factoryPath) || "factory.yaml")}`,
          formatPipeline(manifest.config.workflow.steps, triggers),
        ]).join("\n") +
        "\n",
    );
    return 0;
  } catch (err) {
    if (err instanceof PromptCancelledError) {
      console.log(ui.yellow("\nCancelled."));
      return 130;
    }
    throw err;
  }
}

async function checkBinary(bin: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, { timeout: 3000 });
    return (stdout || stderr).trim().split(/\r?\n/)[0];
  } catch {
    return undefined;
  }
}

/**
 * `factory doctor` — inspects local runtimes, coding agent CLIs, Docker, GitHub CLI, and v0.5 env vars.
 */
export async function runDoctorCommand(): Promise<number> {
  console.log(`\n${ui.bold("🩺 Open Factory Doctor")} ${ui.dim("(environment check)")}\n`);

  const row = (ok: boolean, name: string, detail: string) => {
    const icon = ok ? ui.green("✔") : ui.yellow("○");
    console.log(`  ${icon} ${name.padEnd(22)} ${ok ? detail : ui.dim(detail)}`);
  };

  const nodeMajor = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
  row(
    nodeMajor >= 22,
    "Node.js",
    `v${process.versions.node} ${nodeMajor >= 22 ? "(required >= 22)" : "(upgrade to >= 22!)"}`,
  );

  const gitVer = await checkBinary("git", ["--version"]);
  row(Boolean(gitVer), "git", gitVer ?? "not found");

  const dockerVer = await checkBinary("docker", ["info", "--format", "{{.ServerVersion}}"]);
  row(
    Boolean(dockerVer),
    "Docker daemon",
    dockerVer ? `v${dockerVer} (SLSA L3 ready)` : "not running (local sandbox still works)",
  );

  const ghVer = await checkBinary("gh", ["--version"]);
  row(
    Boolean(ghVer),
    "GitHub CLI (gh)",
    ghVer ?? "not installed (PR publisher uses dry-run or GITHUB_TOKEN)",
  );

  const claudeVer = await checkBinary("claude", ["--version"]);
  row(Boolean(claudeVer), "Claude Code CLI", claudeVer ?? "not installed");

  const codexVer = await checkBinary("codex", ["--version"]);
  row(Boolean(codexVer), "Codex CLI", codexVer ?? "not installed");

  const geminiVer = await checkBinary("gemini", ["--version"]);
  row(Boolean(geminiVer), "Gemini CLI", geminiVer ?? "not installed");

  const cosignVer = await checkBinary("cosign", ["version"]);
  row(Boolean(cosignVer), "Cosign CLI", cosignVer ? "installed" : "not installed (optional: --verify-cosign)");

  if (process.platform === "darwin") {
    const caffeinateOk = Boolean(await checkBinary("which", ["caffeinate"]));
    row(caffeinateOk, "macOS caffeinate", caffeinateOk ? "available (`factory watch --prevent-sleep`)" : "not found");
  }

  console.log(`\n${ui.bold("  Optional Integrations (env):")}`);
  row(Boolean(process.env.ANTHROPIC_API_KEY), "ANTHROPIC_API_KEY", process.env.ANTHROPIC_API_KEY ? "set (used by --proxy)" : "not set");
  row(Boolean(process.env.OPENAI_API_KEY), "OPENAI_API_KEY", process.env.OPENAI_API_KEY ? "set (used by --proxy)" : "not set");
  row(Boolean(process.env.GEMINI_API_KEY), "GEMINI_API_KEY", process.env.GEMINI_API_KEY ? "set (used by --proxy)" : "not set");
  row(
    Boolean(process.env.SLACK_WEBHOOK_URL || (process.env.SLACK_BOT_TOKEN && process.env.SLACK_CHANNEL)),
    "Slack Approval",
    process.env.SLACK_WEBHOOK_URL
      ? "SLACK_WEBHOOK_URL set"
      : process.env.SLACK_BOT_TOKEN
        ? "SLACK_BOT_TOKEN set"
        : "not set (uses dry-run preview)",
  );
  row(
    Boolean(process.env.FACTORY_CAS_S3_BUCKET),
    "S3 Remote CAS",
    process.env.FACTORY_CAS_S3_BUCKET
      ? `bucket=${process.env.FACTORY_CAS_S3_BUCKET}`
      : "not set (uses local .factory/cas)",
  );
  console.log("");
  return 0;
}
