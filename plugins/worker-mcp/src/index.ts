import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Digest, Task } from "@open-factory/spec";

export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpToolCallResult {
  content: Array<{ type: string; text?: string; [k: string]: unknown }>;
  isError?: boolean;
}

/**
 * Lightweight, zero-dependency Model Context Protocol (MCP) JSON-RPC 2.0 stdio client.
 * Lets Open Factory execute tools from any standard MCP stdio server as a hermetic `work` step.
 */
export class McpStdioClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private buffer = "";
  private closed = false;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();

  constructor(command: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
    const [cmd, ...args] = command;
    if (!cmd) throw new Error("MCP server command cannot be empty");
    this.child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.stdout.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      let nl: number;
      while ((nl = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        this.handleLine(line);
      }
    });

    this.child.on("error", (err) => this.rejectAll(err));
    this.child.on("exit", (code) => {
      this.closed = true;
      if (this.pending.size > 0) {
        this.rejectAll(new Error(`MCP server exited unexpectedly (code=${String(code)})`));
      }
    });
  }

  private handleLine(line: string): void {
    let msg: { id?: number; result?: unknown; error?: { code: number; message: string } };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      return;
    }
    if (msg.id === undefined) return;
    const waiter = this.pending.get(msg.id);
    if (!waiter) return;
    this.pending.delete(msg.id);
    if (msg.error) {
      waiter.reject(new Error(`MCP error (${msg.error.code}): ${msg.error.message}`));
    } else {
      waiter.resolve(msg.result);
    }
  }

  private rejectAll(err: Error): void {
    for (const [, w] of this.pending) w.reject(err);
    this.pending.clear();
  }

  async request<T>(method: string, params?: unknown, timeoutMs = 30_000): Promise<T> {
    if (this.closed) throw new Error(`MCP server already closed before calling "${method}"`);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      this.child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }) + "\n",
      );
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    this.child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }) + "\n",
    );
  }

  async initialize(): Promise<{ protocolVersion: string; serverInfo?: { name: string; version?: string } }> {
    const res = await this.request<{
      protocolVersion: string;
      serverInfo?: { name: string; version?: string };
    }>("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "open-factory-mcp-worker", version: "0.1.0" },
    });
    this.notify("notifications/initialized");
    return res;
  }

  async listTools(): Promise<McpToolDefinition[]> {
    const res = await this.request<{ tools?: McpToolDefinition[] }>("tools/list", {});
    return res.tools ?? [];
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolCallResult> {
    return this.request<McpToolCallResult>("tools/call", { name, arguments: args });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.child.stdin.end();
      this.child.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
}

function getNestedValue(obj: unknown, dotPath: string): unknown {
  let cur: unknown = obj;
  for (const part of dotPath.split(".")) {
    if (cur && typeof cur === "object" && part in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

/**
 * Interpolates `{{task.title}}`, `{{task.description}}`, or `{{task.payload.key}}`
 * placeholders inside MCP tool argument strings.
 */
export function interpolateTaskArgs(
  value: unknown,
  task?: Task,
): unknown {
  if (!task) return value;
  if (typeof value === "string") {
    return value.replace(/\{\{\s*task\.([A-Za-z0-9_.-]+)\s*\}\}/g, (_m, pathExpr: string) => {
      const found = getNestedValue(task, pathExpr);
      return found !== undefined && found !== null ? String(found) : "";
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateTaskArgs(item, task));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = interpolateTaskArgs(v, task);
    }
    return out;
  }
  return value;
}

export async function runMcpWorker(params: {
  inputDir: string;
  outputDir: string;
  serverCommand: string[];
  toolName: string;
  toolArgs?: Record<string, unknown>;
  outputFile?: string;
  cwd?: string;
}): Promise<{ outputPath: string; tracePath: string; text: string }> {
  const taskPath = path.join(params.inputDir, "task.json");
  const task: Task | undefined = existsSync(taskPath)
    ? (JSON.parse(await readFile(taskPath, "utf8")) as Task)
    : undefined;

  const resolvedArgs = interpolateTaskArgs(params.toolArgs ?? {}, task) as Record<string, unknown>;
  const client = new McpStdioClient(params.serverCommand, { cwd: params.cwd });

  try {
    const init = await client.initialize();
    const result = await client.callTool(params.toolName, resolvedArgs);
    if (result.isError) {
      const errText = result.content.map((c) => c.text ?? JSON.stringify(c)).join("\n");
      throw new Error(`MCP tool "${params.toolName}" returned error: ${errText}`);
    }

    const text = result.content
      .map((c) => (typeof c.text === "string" ? c.text : JSON.stringify(c, null, 2)))
      .join("\n\n");

    const declaredOut = (process.env.FACTORY_STEP_OUTPUTS ?? "").split(",")[0]?.trim();
    const outName =
      params.outputFile ??
      (declaredOut ? (declaredOut.includes(".") ? declaredOut : `${declaredOut}.md`) : "mcp-output.md");

    await mkdir(params.outputDir, { recursive: true });
    const outputPath = path.join(params.outputDir, outName);
    await writeFile(outputPath, text, "utf8");

    const promptHash = `sha256:${createHash("sha256")
      .update(JSON.stringify({ tool: params.toolName, args: resolvedArgs }))
      .digest("hex")}` as Digest;

    const tracePath = path.join(params.outputDir, "trace.json");
    await writeFile(
      tracePath,
      JSON.stringify(
        {
          workerId: `mcp:${init.serverInfo?.name ?? params.serverCommand[0]}:${params.toolName}`,
          promptHash,
          toolCalls: 1,
          costUsd: 0,
        },
        null,
        2,
      ),
      "utf8",
    );

    console.log(`[mcp:${params.toolName}] wrote ${outName} (${Buffer.byteLength(text)} bytes)`);
    return { outputPath, tracePath, text };
  } finally {
    await client.close();
  }
}
