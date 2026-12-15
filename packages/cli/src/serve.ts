import { randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { TaskSchema, type CanonicalIR } from "@open-factory/spec";
import {
  buildOtlpTracePayload,
  exportOtlpTraceHttp,
  type EngineEvent,
  type RunRecord,
  type WorkflowEngine,
} from "@open-factory/core";

export interface TeamServerOptions {
  ir: CanonicalIR;
  engine: WorkflowEngine;
  defaultRepoPath?: string;
  host?: string;
  port?: number;
  apiToken?: string;
  otlpEndpoint?: string;
  allowUnsafeLocal?: boolean;
  requireIsolatedRuntime?: boolean;
  requireGates?: boolean;
  onLog?: (msg: string) => void;
}

export interface TeamServerHandle {
  url: string;
  port: number;
  stop: () => Promise<void>;
}

function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolve((text ? JSON.parse(text) : {}) as T);
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function isAuthorized(req: IncomingMessage, apiToken?: string): boolean {
  if (!apiToken) return true;
  const auth = req.headers.authorization ?? "";
  const expected = `Bearer ${apiToken}`;
  const a = Buffer.from(auth, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Never expose approval credentials (`resumeToken`) over API responses. */
function sanitizeRunForApi(run: RunRecord): Omit<RunRecord, "resumeToken"> {
  const { resumeToken: _omit, ...safe } = run;
  return safe;
}

/**
 * Headless Shared Team Control Plane Server (`factory serve`, v1.0).
 * Exposes JSON REST APIs, real-time SSE event streaming, OTLP trace export, and optional Bearer auth.
 */
export async function startTeamServer(opts: TeamServerOptions): Promise<TeamServerHandle> {
  const log = opts.onLog ?? ((m: string) => console.log(m));
  const factoryName = opts.ir.factory.metadata.name;
  const host = opts.host ?? "127.0.0.1";
  const sseClients = new Set<ServerResponse>();

  const broadcast = (ev: EngineEvent | { type: string; runId?: string; message: string }) => {
    const line = `data: ${JSON.stringify(ev)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(line);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const maybeExportOtlp = async (runId: string) => {
    const endpoint = opts.otlpEndpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    if (!endpoint) return;
    const run = opts.engine.store.getRun(runId);
    if (!run) return;
    const steps = opts.engine.store.getStepExecutions(runId);
    const gates = opts.engine.store.getGateDecisions(runId);
    const attestations = opts.engine.store.getAttestations(runId);
    const ledger = opts.engine.ledger.buildSummaryView(runId, attestations);
    const payload = buildOtlpTracePayload({ run, steps, gates, ledger });
    await exportOtlpTraceHttp({ endpoint, payload }).catch(() => undefined);
  };

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${host}`);

    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { ok: true, factory: factoryName, version: "1.0.0" });
      return;
    }

    // Require Bearer auth on EVERY route (GET and POST) whenever apiToken is configured.
    if (!isAuthorized(req, opts.apiToken)) {
      sendJson(res, 401, { error: "Unauthorized: missing or invalid Bearer token" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/") {
      sendJson(res, 200, {
        service: "open-factory",
        version: "1.0.0",
        factory: factoryName,
        authRequired: Boolean(opts.apiToken),
        endpoints: [
          "GET /health",
          "GET /api/runs",
          "GET /api/runs/:id",
          "GET /api/runs/:id/otlp",
          "POST /api/runs",
          "POST /api/runs/:id/resume",
          "GET /api/events",
        ],
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(`data: ${JSON.stringify({ type: "connected", factory: factoryName })}\n\n`);
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/runs") {
      const limit = Number.parseInt(url.searchParams.get("limit") ?? "50", 10) || 50;
      const runs = opts.engine.store.listRuns(limit).map(sanitizeRunForApi);
      sendJson(res, 200, { runs });
      return;
    }

    const otlpMatch = /^\/api\/runs\/([^/]+)\/otlp$/.exec(url.pathname);
    if (req.method === "GET" && otlpMatch) {
      const runId = otlpMatch[1]!;
      const run = opts.engine.store.getRun(runId);
      if (!run) {
        sendJson(res, 404, { error: `Run "${runId}" not found` });
        return;
      }
      const steps = opts.engine.store.getStepExecutions(runId);
      const gates = opts.engine.store.getGateDecisions(runId);
      const attestations = opts.engine.store.getAttestations(runId);
      const ledger = opts.engine.ledger.buildSummaryView(runId, attestations);
      sendJson(res, 200, buildOtlpTracePayload({ run, steps, gates, ledger }));
      return;
    }

    const runDetailMatch = /^\/api\/runs\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && runDetailMatch) {
      const runId = runDetailMatch[1]!;
      const run = opts.engine.store.getRun(runId);
      if (!run) {
        sendJson(res, 404, { error: `Run "${runId}" not found` });
        return;
      }
      const steps = opts.engine.store.getStepExecutions(runId);
      const attestations = opts.engine.store.getAttestations(runId);
      const ledger = opts.engine.ledger.buildSummaryView(runId, attestations);
      const gates = opts.engine.store.getGateDecisions(runId);
      const publications = opts.engine.store.getPublications(runId);
      const previews: Record<string, string> = {};
      for (const s of steps) {
        for (const ref of Object.values(s.outputs)) {
          if (ref.name === "task.json" || ref.name === "repo.bundle") continue;
          const p = opts.engine.cas.resolveLocalPath(ref);
          if (existsSync(p) && !previews[ref.name]) {
            const text = await readFile(p, "utf8").catch(() => undefined);
            if (text !== undefined) previews[ref.name] = text.slice(0, 64_000);
          }
        }
      }
      sendJson(res, 200, { run: sanitizeRunForApi(run), steps, ledger, gates, publications, previews });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/runs") {
      if (!isAuthorized(req, opts.apiToken)) {
        sendJson(res, 401, { error: "Unauthorized: missing or invalid Bearer token" });
        return;
      }
      try {
        const body = await readJsonBody<{
          prompt?: string;
          title?: string;
          repo?: string;
          channel?: string;
          enableProxy?: boolean;
          sync?: boolean;
        }>(req);
        const promptText = (body.prompt ?? "").trim();
        if (!promptText) {
          sendJson(res, 400, { error: "Missing required 'prompt' field" });
          return;
        }
        const task = TaskSchema.parse({
          id: `srv_${randomUUID().slice(0, 10)}`,
          type: "api",
          title: body.title?.trim() || promptText.split(/\r?\n/)[0]!.slice(0, 80),
          description: promptText,
          payload: {},
          createdAt: new Date().toISOString(),
        });

        const runPromise = opts.engine
          .run(opts.ir, task, {
            repoPath: body.repo ?? opts.defaultRepoPath,
            channelOverride: body.channel,
            enableProxy: body.enableProxy,
            allowUnsafeLocal: opts.allowUnsafeLocal,
            requireIsolatedRuntime: opts.requireIsolatedRuntime,
            requireGates: opts.requireGates,
            onEvent: (ev) => {
              broadcast(ev);
              log(`[serve | ${ev.runId}] ${ev.message}`);
            },
          })
          .then(async (summary) => {
            await maybeExportOtlp(summary.run.id);
            return summary;
          });

        if (body.sync !== false) {
          const summary = await runPromise;
          sendJson(res, 200, {
            runId: summary.run.id,
            status: summary.run.status,
            gateVerdict: summary.gateVerdict,
          });
        } else {
          void runPromise.catch((err) => {
            broadcast({ type: "run:error", message: err instanceof Error ? err.message : String(err) });
          });
          sendJson(res, 202, { accepted: true, taskId: task.id });
        }
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    const resumeMatch = /^\/api\/runs\/([^/]+)\/resume$/.exec(url.pathname);
    if (req.method === "POST" && resumeMatch) {
      if (!isAuthorized(req, opts.apiToken)) {
        sendJson(res, 401, { error: "Unauthorized: missing or invalid Bearer token" });
        return;
      }
      const runId = resumeMatch[1]!;
      try {
        const body = await readJsonBody<{
          token?: string;
          decision?: "approve" | "revise" | "reject";
          approved?: boolean;
          answer?: string;
          feedback?: string;
          response?: Record<string, unknown>;
        }>(req);
        const existing = opts.engine.store.getRun(runId);
        if (!existing) {
          sendJson(res, 404, { error: `Run "${runId}" not found` });
          return;
        }
        const token = body.token ?? existing.resumeToken;
        if (!token) {
          sendJson(res, 400, { error: `Run "${runId}" has no active resume token` });
          return;
        }
        const decision = body.decision ?? (body.approved === false ? "reject" : "approve");
        const summary = await opts.engine.resume(runId, token, decision === "approve", {
          revise: decision === "revise",
          feedback: body.feedback,
          responsePayload: body.response ?? body.answer,
          allowUnsafeLocal: opts.allowUnsafeLocal,
          requireIsolatedRuntime: opts.requireIsolatedRuntime,
          requireGates: opts.requireGates,
          onEvent: (ev) => {
            broadcast(ev);
            log(`[serve | ${ev.runId}] ${ev.message}`);
          },
        });
        await maybeExportOtlp(summary.run.id);
        sendJson(res, 200, {
          runId: summary.run.id,
          status: summary.run.status,
          gateVerdict: summary.gateVerdict,
        });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  });

  const listeningPort = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 8080, host, () => {
      const addr = server.address();
      resolve(addr && typeof addr === "object" ? addr.port : (opts.port ?? 8080));
    });
  });

  const url = `http://${host}:${listeningPort}`;
  return {
    url,
    port: listeningPort,
    stop: async () => {
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
