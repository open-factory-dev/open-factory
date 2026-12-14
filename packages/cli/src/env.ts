import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Loads KEY=VALUE pairs from `<dir>/.env` into `process.env` without overwriting
 * variables already set in the user's shell.
 */
export async function loadDotEnv(dir: string): Promise<string[]> {
  const envPath = path.join(dir, ".env");
  if (!existsSync(envPath)) return [];
  const raw = await readFile(envPath, "utf8");
  const loaded: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined && val.length > 0) {
      process.env[key] = val;
      loaded.push(key);
    }
  }
  return loaded;
}

export async function readDotEnvMap(dir: string): Promise<Record<string, string>> {
  const envPath = path.join(dir, ".env");
  const map: Record<string, string> = {};
  if (!existsSync(envPath)) return map;
  const raw = await readFile(envPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key) map[key] = val;
  }
  return map;
}

export async function upsertDotEnv(dir: string, entries: Record<string, string>): Promise<void> {
  const existing = await readDotEnvMap(dir);
  const merged = { ...existing };
  for (const [k, v] of Object.entries(entries)) {
    if (v.trim().length > 0) merged[k] = v.trim();
  }
  if (Object.keys(merged).length === 0) return;

  const lines = [
    "# Auto-loaded by Open Factory (`factory run`, `factory watch`, `factory studio`).",
    "# Never commit this file — listed in .gitignore.",
    ...Object.entries(merged).map(([k, v]) => `${k}=${JSON.stringify(v)}`),
    "",
  ];
  await writeFile(path.join(dir, ".env"), lines.join("\n"), "utf8");

  // Ensure .gitignore blocks .env and .factory/
  const gitignorePath = path.join(dir, ".gitignore");
  const currentIgnore = existsSync(gitignorePath) ? await readFile(gitignorePath, "utf8") : "";
  const needed = [".env", ".factory/"];
  const toAppend = needed.filter((n) => !currentIgnore.split(/\r?\n/).includes(n));
  if (toAppend.length > 0) {
    const next = (currentIgnore ? currentIgnore.trimEnd() + "\n" : "") + toAppend.join("\n") + "\n";
    await writeFile(gitignorePath, next, "utf8");
  }
}

export async function writeDotEnvExample(dir: string, keys: Array<{ key: string; hint: string }>): Promise<void> {
  const lines = [
    "# Copy to .env (or configure inside `factory studio`) — auto-loaded by Open Factory",
    ...keys.map((k) => `# ${k.hint}\n${k.key}=`),
    "",
  ];
  await writeFile(path.join(dir, ".env.example"), lines.join("\n"), "utf8");
}

/**
 * Inspects `<dir>/.env.example` (if present) and returns which declared environment
 * variables are currently unset in `process.env`.
 */
export async function checkMissingEnvFromExample(
  dir: string,
): Promise<{ declared: string[]; missing: string[] }> {
  const examplePath = path.join(dir, ".env.example");
  if (!existsSync(examplePath)) return { declared: [], missing: [] };
  const raw = await readFile(examplePath, "utf8");
  const declared: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (/^[A-Z0-9_]+$/.test(key) && !declared.includes(key)) {
      declared.push(key);
    }
  }
  const missing = declared.filter((k) => !process.env[k]);
  return { declared, missing };
}

export interface DetectedContext {
  agent: "claude" | "codex" | "gemini";
  agentInstalled: boolean;
  githubRepo?: string;
  testRunner: "node" | "pytest" | "go" | "cargo";
  hasSlackEnv: boolean;
}

async function hasBin(bin: string): Promise<boolean> {
  try {
    await execFileAsync(bin, ["--version"], { timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

export async function detectLocalContext(cwd = process.cwd()): Promise<DetectedContext> {
  let agent: "claude" | "codex" | "gemini" = "claude";
  let agentInstalled = false;
  if (await hasBin("claude")) {
    agent = "claude";
    agentInstalled = true;
  } else if (await hasBin("codex")) {
    agent = "codex";
    agentInstalled = true;
  } else if (await hasBin("gemini")) {
    agent = "gemini";
    agentInstalled = true;
  }

  // Try to infer GitHub org/repo from local git origin
  let githubRepo: string | undefined;
  try {
    const { stdout } = await execFileAsync("git", ["remote", "get-url", "origin"], {
      cwd,
      timeout: 2000,
    });
    const m = /github\.com[:/]([^/]+\/[^/.]+)(?:\.git)?/i.exec(stdout.trim());
    if (m?.[1]) githubRepo = m[1];
  } catch {
    // not inside a git repo
  }

  // Infer test runner from project files
  let testRunner: "node" | "pytest" | "go" | "cargo" = "node";
  if (existsSync(path.join(cwd, "pyproject.toml")) || existsSync(path.join(cwd, "pytest.ini"))) {
    testRunner = "pytest";
  } else if (existsSync(path.join(cwd, "go.mod"))) {
    testRunner = "go";
  } else if (existsSync(path.join(cwd, "Cargo.toml"))) {
    testRunner = "cargo";
  }

  const hasSlackEnv = Boolean(
    process.env.SLACK_WEBHOOK_URL || (process.env.SLACK_BOT_TOKEN && process.env.SLACK_CHANNEL),
  );

  return { agent, agentInstalled, githubRepo, testRunner, hasSlackEnv };
}

export async function sendTestSlackPing(params: {
  webhookUrl?: string;
  botToken?: string;
  channel?: string;
  factoryName: string;
}): Promise<{ ok: boolean; message: string }> {
  const text = `🏭 Open Factory connected! "${params.factoryName}" will post approval & clarification cards here.`;
  try {
    if (params.webhookUrl) {
      const res = await fetch(params.webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (!res.ok) {
        return { ok: false, message: `Slack webhook returned HTTP ${res.status}` };
      }
      return { ok: true, message: "Test message delivered to Slack!" };
    }
    if (params.botToken && params.channel) {
      const res = await fetch("https://slack.com/api/chat.postMessage", {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          authorization: `Bearer ${params.botToken}`,
        },
        body: JSON.stringify({ channel: params.channel, text }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        return { ok: false, message: `Slack API error: ${json.error ?? res.statusText}` };
      }
      return { ok: true, message: `Test message delivered to channel ${params.channel}!` };
    }
    return { ok: false, message: "Provide a SLACK_WEBHOOK_URL or SLACK_BOT_TOKEN + SLACK_CHANNEL." };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}
