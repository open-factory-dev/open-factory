import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { McpStdioClient, interpolateTaskArgs, runMcpWorker } from "./index.js";

describe("@open-factory/worker-mcp (MCP stdio bridge)", () => {
  it("interpolates {{task.*}} placeholders and executes a real MCP stdio server tool into /factory/out", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-mcp-test-"));
    const inputDir = path.join(tmpDir, "in");
    const outputDir = path.join(tmpDir, "out");
    const serverScript = path.join(tmpDir, "mock-mcp-server.mjs");

    try {
      await writeFile(
        serverScript,
        `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2024-11-05", serverInfo: { name: "mock-confluence-mcp", version: "1.0.0" } } }) + "\\n");
  } else if (req.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { tools: [{ name: "get_page", description: "Fetch doc page" }] } }) + "\\n");
  } else if (req.method === "tools/call") {
    const args = req.params?.arguments ?? {};
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: "# Page " + args.pageId + "\\nTitle: " + args.title }] } }) + "\\n");
  }
});
`,
        "utf8",
      );

      // 1. Direct McpStdioClient check
      const client = new McpStdioClient([process.execPath, serverScript]);
      try {
        const init = await client.initialize();
        assert.equal(init.serverInfo?.name, "mock-confluence-mcp");
        const tools = await client.listTools();
        assert.equal(tools.length, 1);
        assert.equal(tools[0]!.name, "get_page");
      } finally {
        await client.close();
      }

      // 2. Full runMcpWorker with task.json placeholder interpolation
      const { mkdir } = await import("node:fs/promises");
      await mkdir(inputDir, { recursive: true });
      await writeFile(
        path.join(inputDir, "task.json"),
        JSON.stringify({
          id: "t1",
          type: "confluence",
          title: "SSO Login Requirement",
          description: "Fetch page",
          payload: { pageId: "PAGE-42" },
          createdAt: new Date().toISOString(),
        }),
        "utf8",
      );

      const interpolated = interpolateTaskArgs(
        { pageId: "{{task.payload.pageId}}", title: "{{task.title}}" },
        {
          id: "t1",
          type: "confluence",
          title: "SSO Login Requirement",
          description: "",
          payload: { pageId: "PAGE-42" },
          createdAt: new Date().toISOString(),
        },
      );
      assert.deepEqual(interpolated, { pageId: "PAGE-42", title: "SSO Login Requirement" });

      const res = await runMcpWorker({
        inputDir,
        outputDir,
        serverCommand: [process.execPath, serverScript],
        toolName: "get_page",
        toolArgs: { pageId: "{{task.payload.pageId}}", title: "{{task.title}}" },
        outputFile: "requirement.md",
      });

      const outText = await readFile(res.outputPath, "utf8");
      assert.equal(outText, "# Page PAGE-42\nTitle: SSO Login Requirement");
      const trace = JSON.parse(await readFile(res.tracePath, "utf8")) as {
        workerId: string;
        toolCalls: number;
      };
      assert.equal(trace.workerId, "mcp:mock-confluence-mcp:get_page");
      assert.equal(trace.toolCalls, 1);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
