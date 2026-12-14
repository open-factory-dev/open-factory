import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { TaskSchema, type CanonicalIR } from "@open-factory/spec";
import {
  buildOtlpTracePayload,
  exportOtlpTraceHttp,
  type EngineEvent,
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
  return auth === `Bearer ${apiToken}`;
}

function renderDashboardHtml(factoryName: string, authRequired: boolean): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Open Factory — ${factoryName}</title>
<style>
  :root { color-scheme: dark; --bg:#0d1117; --panel:#161b22; --border:#30363d; --fg:#e6edf3; --muted:#8b949e; --accent:#58a6ff; --ok:#3fb950; --warn:#d29922; --err:#f85149; }
  * { box-sizing:border-box; }
  body { margin:0; font:14px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; background:var(--bg); color:var(--fg); padding:24px; }
  header { display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid var(--border); padding-bottom:16px; margin-bottom:20px; }
  h1 { margin:0; font-size:18px; }
  .badge { font-size:12px; padding:2px 8px; border-radius:4px; border:1px solid var(--border); color:var(--muted); }
  .grid { display:grid; grid-template-columns:360px 1fr; gap:16px; }
  @media (max-width:960px) { .grid { grid-template-columns:1fr; } }
  .card { background:var(--panel); border:1px solid var(--border); border-radius:6px; padding:16px; margin-bottom:16px; }
  .card h2 { margin:0 0 12px; font-size:13px; text-transform:uppercase; color:var(--muted); letter-spacing:0.06em; }
  .row { display:flex; gap:8px; margin-bottom:12px; }
  input, textarea, button { font:inherit; background:var(--bg); color:var(--fg); border:1px solid var(--border); border-radius:4px; padding:6px 10px; }
  input, textarea { flex:1; width:100%; }
  textarea { min-height:72px; resize:vertical; }
  button { cursor:pointer; }
  button.primary { border-color:var(--accent); color:var(--accent); }
  button.ok { border-color:var(--ok); color:var(--ok); }
  button.warn { border-color:var(--warn); color:var(--warn); }
  button.err { border-color:var(--err); color:var(--err); }
  .run { border:1px solid var(--border); border-radius:4px; padding:10px; margin-bottom:8px; cursor:pointer; }
  .run:hover, .run.active { border-color:var(--accent); background:#1c2330; }
  .run-head { display:flex; justify-content:space-between; gap:8px; }
  .status-SUCCEEDED { color:var(--ok); }
  .status-AWAITING_HUMAN { color:var(--warn); }
  .status-FAILED, .status-GATE_DENIED { color:var(--err); }
  .status-RUNNING { color:var(--accent); }
  .artifact-box { border:1px solid var(--border); border-radius:4px; margin:12px 0; background:var(--bg); }
  .artifact-head { padding:6px 10px; border-bottom:1px solid var(--border); color:var(--accent); font-size:12px; font-weight:600; }
  .artifact-body { margin:0; padding:12px; max-height:420px; overflow:auto; font-size:12px; color:var(--fg); white-space:pre-wrap; word-break:break-word; }
  .meta { color:var(--muted); font-size:12px; margin-bottom:8px; }
  pre.stream { margin:8px 0 0; max-height:240px; overflow:auto; font-size:12px; color:var(--muted); white-space:pre-wrap; }
</style>
</head>
<body>
  <header>
    <div>
      <h1>◆ Open Factory Control Plane · ${factoryName}</h1>
    </div>
    <div class="badge">${authRequired ? "Bearer Auth Enabled" : "Local Mode"}</div>
  </header>
  <div class="grid">
    <div>
      <div class="card">
        <h2>Trigger &amp; Runs</h2>
        <div class="row">
          <input id="prompt" placeholder="Describe task prompt to run..." />
          <button class="primary" onclick="startRun()">Run</button>
        </div>
        ${authRequired ? '<div class="row"><input id="token" type="password" placeholder="Bearer API token" /></div>' : ""}
        <div id="runs">Loading...</div>
      </div>
    </div>
    <div>
      <div class="card">
        <h2>Review &amp; Approval Inspector</h2>
        <div id="inspector" class="meta">Select a run on the left to inspect artifacts, Ledger attestations, and approve/revise.</div>
      </div>
      <div class="card">
        <h2>Live Event Stream (SSE)</h2>
        <pre id="events" class="stream">Connected...\n</pre>
      </div>
    </div>
  </div>
<script>
let selectedRunId = null;
function esc(s) {
  return String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}
function headers() {
  const h = { "content-type": "application/json" };
  const t = document.getElementById("token")?.value;
  if (t) h["authorization"] = "Bearer " + t;
  return h;
}
async function selectRun(id) {
  selectedRunId = id;
  const res = await fetch("/api/runs/" + encodeURIComponent(id));
  if (!res.ok) return;
  const data = await res.json();
  renderInspector(data);
  highlightSelected();
}
function highlightSelected() {
  for (const el of document.querySelectorAll(".run")) {
    el.classList.toggle("active", el.dataset.id === selectedRunId);
  }
}
function renderInspector(data) {
  const el = document.getElementById("inspector");
  const r = data.run;
  const pausedStep = (r.ir?.factory?.config?.workflow?.steps || []).find(s => s.id === r.currentStepId);
  const promptText = pausedStep?.prompt || "";
  const loopTo = pausedStep?.onReject?.loopTo;

  const stepsHtml = (data.steps || []).map(s =>
    \`<div class="meta">• <strong>\${esc(s.stepId)}</strong> [\${esc(s.stepKind)}] iter=\${s.iteration} — <span class="status-\${esc(s.status)}">\${esc(s.status)}</span></div>\`
  ).join("");

  const previewEntries = Object.entries(data.previews || {});
  const artifactsHtml = previewEntries.length
    ? previewEntries.map(([name, text]) => \`
        <div class="artifact-box">
          <div class="artifact-head">Artifact: \${esc(name)}</div>
          <pre class="artifact-body">\${esc(text)}</pre>
        </div>\`).join("")
    : '<div class="meta">No text artifacts produced yet.</div>';

  const decisionHtml = r.status === "AWAITING_HUMAN" ? \`
    <div style="margin-top:12px;border-top:1px solid var(--border);padding-top:12px">
      <div class="meta"><strong>Paused at "\${esc(r.currentStepId || "approve")}"</strong>\${promptText ? " — " + esc(promptText) : ""}</div>
      <textarea id="review-text" placeholder="Optional clarifying answers (for Approve + Answer) or revision feedback (for Revise)..."></textarea>
      <div class="row" style="margin-top:8px;margin-bottom:0">
        <button class="ok" onclick="resumeRun('\${esc(r.id)}','approve')">Approve</button>
        \${loopTo ? \`<button class="warn" onclick="resumeRun('\${esc(r.id)}','revise')">Revise (↺ \${esc(loopTo)})</button>\` : ""}
        <button class="err" onclick="resumeRun('\${esc(r.id)}','reject')">Reject</button>
      </div>
    </div>\` : "";

  const pubsHtml = (data.publications || []).length
    ? '<div class="meta" style="margin-top:8px"><strong>Published:</strong> ' + data.publications.map(p => esc(p.result?.url || p.result?.summary)).join(", ") + "</div>"
    : "";

  el.innerHTML = \`
    <div class="run-head" style="margin-bottom:8px">
      <strong>\${esc(r.id)} · \${esc(r.task?.title)}</strong>
      <span class="status-\${esc(r.status)}">\${esc(r.status)}</span>
    </div>
    <div class="meta">SLSA L\${data.ledger?.slsaBuildLevel ?? 0} · \${data.ledger?.verifiedSignerCount ?? 0} verified Ed25519 attestation(s) · $\${(r.totalCostUsd||0).toFixed(4)}</div>
    \${stepsHtml}
    \${artifactsHtml}
    \${pubsHtml}
    \${decisionHtml}
  \`;
}
async function refresh() {
  const res = await fetch("/api/runs");
  const { runs } = await res.json();
  const el = document.getElementById("runs");
  if (!runs.length) { el.innerHTML = '<div class="meta">No runs yet.</div>'; return; }
  el.innerHTML = runs.map(r => \`
    <div class="run \${r.id === selectedRunId ? "active" : ""}" data-id="\${esc(r.id)}" onclick="selectRun('\${esc(r.id)}')">
      <div class="run-head">
        <strong>\${esc(r.id)}</strong>
        <span class="status-\${esc(r.status)}">\${esc(r.status)}</span>
      </div>
      <div class="meta" style="margin:4px 0 0">\${esc(r.task.title)} · $\${(r.totalCostUsd||0).toFixed(4)}</div>
    </div>\`).join("");

  // Auto-open the selected run, or the most recent paused run waiting for approval
  const target = selectedRunId || (runs.find(r => r.status === "AWAITING_HUMAN") || runs[0]).id;
  if (target) await selectRun(target);
}
async function startRun() {
  const prompt = document.getElementById("prompt").value.trim();
  if (!prompt) return;
  await fetch("/api/runs", { method:"POST", headers:headers(), body:JSON.stringify({ prompt, sync: false }) });
  document.getElementById("prompt").value = "";
  setTimeout(refresh, 300);
}
async function resumeRun(id, decision) {
  const text = document.getElementById("review-text")?.value?.trim() || undefined;
  const payload = decision === "revise"
    ? { decision: "revise", feedback: text || "Please revise" }
    : decision === "approve"
      ? { decision: "approve", ...(text ? { answer: text } : {}) }
      : { decision: "reject" };
  await fetch("/api/runs/" + encodeURIComponent(id) + "/resume", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(payload),
  });
  setTimeout(refresh, 250);
}
const es = new EventSource("/api/events");
es.onmessage = (e) => {
  const pre = document.getElementById("events");
  pre.textContent += e.data + "\\n";
  pre.scrollTop = pre.scrollHeight;
  refresh();
};
refresh();
</script>
</body>
</html>`;
}

/**
 * Shared Team Control Plane Server (`factory serve`, v1.0).
 * Exposes REST APIs, real-time SSE event streaming, OTLP trace export, optional Bearer auth,
 * and a minimalist zero-dependency team dashboard.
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

    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(renderDashboardHtml(factoryName, Boolean(opts.apiToken)));
      return;
    }

    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { ok: true, factory: factoryName, version: "1.0.0" });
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
      const runs = opts.engine.store.listRuns(limit);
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
      sendJson(res, 200, { run, steps, ledger, gates, publications, previews });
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
            resumeToken: summary.run.resumeToken,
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
          onEvent: (ev) => {
            broadcast(ev);
            log(`[serve | ${ev.runId}] ${ev.message}`);
          },
        });
        await maybeExportOtlp(summary.run.id);
        sendJson(res, 200, {
          runId: summary.run.id,
          status: summary.run.status,
          resumeToken: summary.run.resumeToken,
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
