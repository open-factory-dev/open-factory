import { randomBytes } from "node:crypto";
import { chmod, mkdir, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";

export interface ModelPricing {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
}

export const DEFAULT_MODEL_PRICING: Record<string, ModelPricing> = {
  "claude-opus-4-6": { inputPerMillionUsd: 15, outputPerMillionUsd: 75 },
  "claude-opus-4-5": { inputPerMillionUsd: 5, outputPerMillionUsd: 25 },
  "claude-opus-4": { inputPerMillionUsd: 15, outputPerMillionUsd: 75 },
  "claude-sonnet-4-6": { inputPerMillionUsd: 3, outputPerMillionUsd: 15 },
  "claude-sonnet-4-5": { inputPerMillionUsd: 3, outputPerMillionUsd: 15 },
  "claude-sonnet-4": { inputPerMillionUsd: 3, outputPerMillionUsd: 15 },
  "claude-haiku-4-5": { inputPerMillionUsd: 1, outputPerMillionUsd: 5 },
  "claude-haiku-4": { inputPerMillionUsd: 0.8, outputPerMillionUsd: 4 },
  "gpt-5-mini": { inputPerMillionUsd: 0.25, outputPerMillionUsd: 2 },
  "gpt-5": { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10 },
  "o4-mini": { inputPerMillionUsd: 1.1, outputPerMillionUsd: 4.4 },
  "o3": { inputPerMillionUsd: 2, outputPerMillionUsd: 8 },
  "gpt-4.1": { inputPerMillionUsd: 2, outputPerMillionUsd: 8 },
  "gpt-4o": { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10 },
  "gemini-2.5-pro": { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10 },
  "gemini-2.5-flash": { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 },
  default: { inputPerMillionUsd: 3, outputPerMillionUsd: 15 },
};

export interface ProxyUsageStats {
  requestCount: number;
  inputTokens: number;
  outputTokens: number;
  totalCostUsd: number;
  lastModel?: string;
  budgetExceeded: boolean;
}

export interface LlmProxyCredentials {
  anthropicApiKey?: string;
  openaiApiKey?: string;
  geminiApiKey?: string;
}

export interface LlmProxyUpstreams {
  anthropic?: string;
  openai?: string;
  gemini?: string;
}

export interface LlmCredentialProxyOptions {
  maxCostUsd?: number;
  credentials?: LlmProxyCredentials;
  upstreams?: LlmProxyUpstreams;
  pricing?: Record<string, ModelPricing>;
  fetchImpl?: typeof fetch;
  onBudgetExceeded?: (stats: ProxyUsageStats) => void;
}

export function lookupPricing(
  model: string | undefined,
  table: Record<string, ModelPricing>,
): ModelPricing {
  if (model) {
    const lower = model.toLowerCase();
    for (const [prefix, price] of Object.entries(table)) {
      if (prefix !== "default" && lower.includes(prefix)) {
        return price;
      }
    }
  }
  return table.default ?? DEFAULT_MODEL_PRICING.default!;
}

export function extractTokenUsageFromBody(bodyText: string): {
  model?: string;
  inputTokens: number;
  outputTokens: number;
} {
  let model: string | undefined;
  let inputTokens = 0;
  let outputTokens = 0;

  const parseJsonObj = (obj: Record<string, unknown>): void => {
    if (typeof obj.model === "string") model = obj.model;

    // Anthropic / OpenAI JSON usage
    const usage = obj.usage as Record<string, unknown> | undefined;
    if (usage) {
      if (typeof usage.input_tokens === "number") inputTokens = Math.max(inputTokens, usage.input_tokens);
      if (typeof usage.output_tokens === "number") outputTokens = Math.max(outputTokens, usage.output_tokens);
      if (typeof usage.prompt_tokens === "number") inputTokens = Math.max(inputTokens, usage.prompt_tokens);
      if (typeof usage.completion_tokens === "number") outputTokens = Math.max(outputTokens, usage.completion_tokens);
    }

    // Anthropic SSE message_start nests usage under message.usage
    const message = obj.message as Record<string, unknown> | undefined;
    if (message) {
      if (typeof message.model === "string") model = message.model;
      const mUsage = message.usage as Record<string, unknown> | undefined;
      if (mUsage) {
        if (typeof mUsage.input_tokens === "number") inputTokens = Math.max(inputTokens, mUsage.input_tokens);
        if (typeof mUsage.output_tokens === "number") outputTokens = Math.max(outputTokens, mUsage.output_tokens);
      }
    }

    // Gemini usageMetadata
    const meta = obj.usageMetadata as Record<string, unknown> | undefined;
    if (meta) {
      if (typeof meta.promptTokenCount === "number") inputTokens = Math.max(inputTokens, meta.promptTokenCount);
      if (typeof meta.candidatesTokenCount === "number") outputTokens = Math.max(outputTokens, meta.candidatesTokenCount);
    }
  };

  const trimmed = bodyText.trim();
  if (trimmed.startsWith("{")) {
    try {
      parseJsonObj(JSON.parse(trimmed) as Record<string, unknown>);
      return { model, inputTokens, outputTokens };
    } catch {
      // fall through to SSE parsing
    }
  }

  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice("data:".length).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      parseJsonObj(JSON.parse(payload) as Record<string, unknown>);
    } catch {
      // ignore non-JSON SSE chunks
    }
  }

  return { model, inputTokens, outputTokens };
}

function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * Control-Plane LLM & Credential Proxy (v0.5).
 * - Sandboxes receive only a short-lived dummy session token and loopback proxy URLs (zero raw API keys).
 * - Proxy injects real provider credentials out-of-band, meters actual token/USD spend from responses,
 *   and enforces hard circuit-breaker rejection (HTTP 429) the instant maxCostUsd is breached.
 */
export class LlmCredentialProxy {
  readonly sessionToken: string;
  private readonly maxCostUsd?: number;
  private readonly credentials: LlmProxyCredentials;
  private readonly upstreams: Required<LlmProxyUpstreams>;
  private readonly pricing: Record<string, ModelPricing>;
  private readonly fetchImpl: typeof fetch;
  private readonly onBudgetExceeded?: (stats: ProxyUsageStats) => void;

  private server?: Server;
  private udsServer?: Server;
  private udsPath?: string;
  private port = 0;
  private stats: ProxyUsageStats = {
    requestCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalCostUsd: 0,
    budgetExceeded: false,
  };

  constructor(opts: LlmCredentialProxyOptions = {}) {
    this.sessionToken = `of_proxy_${randomBytes(16).toString("hex")}`;
    this.maxCostUsd = opts.maxCostUsd;
    this.credentials = {
      anthropicApiKey: opts.credentials?.anthropicApiKey ?? process.env.ANTHROPIC_API_KEY,
      openaiApiKey: opts.credentials?.openaiApiKey ?? process.env.OPENAI_API_KEY,
      geminiApiKey: opts.credentials?.geminiApiKey ?? process.env.GEMINI_API_KEY,
    };
    this.upstreams = {
      anthropic: opts.upstreams?.anthropic ?? "https://api.anthropic.com",
      openai: opts.upstreams?.openai ?? "https://api.openai.com",
      gemini: opts.upstreams?.gemini ?? "https://generativelanguage.googleapis.com",
    };
    this.pricing = { ...DEFAULT_MODEL_PRICING, ...opts.pricing };
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.onBudgetExceeded = opts.onBudgetExceeded;
  }

  getStats(): ProxyUsageStats {
    return { ...this.stats };
  }

  getBaseUrl(): string {
    if (!this.port) throw new Error("LlmCredentialProxy is not started");
    return `http://127.0.0.1:${this.port}`;
  }

  /** Host Unix Domain Socket path mountable into `--network=none` Docker containers. */
  getSocketPath(): string | undefined {
    return this.udsPath;
  }

  /**
   * Environment variables passed into a Sandbox: zero real secrets, all LLM traffic routed here.
   * For `--network=none` Docker containers, sets `FACTORY_PROXY_UDS=/run/open-factory/proxy.sock`
   * so the in-container loopback bridge forwards LLM traffic to the host proxy with zero direct egress.
   */
  getSandboxEnv(opts: { containerUds?: boolean } = {}): Record<string, string> {
    if (opts.containerUds) {
      return {
        FACTORY_PROXY_ACTIVE: "1",
        FACTORY_PROXY_UDS: "/run/open-factory/proxy.sock",
        ANTHROPIC_API_KEY: this.sessionToken,
        OPENAI_API_KEY: this.sessionToken,
        GEMINI_API_KEY: this.sessionToken,
      };
    }
    const base = this.getBaseUrl();
    return {
      FACTORY_PROXY_ACTIVE: "1",
      ANTHROPIC_BASE_URL: `${base}/anthropic`,
      ANTHROPIC_API_KEY: this.sessionToken,
      OPENAI_BASE_URL: `${base}/openai/v1`,
      OPENAI_API_KEY: this.sessionToken,
      GEMINI_API_BASE: `${base}/gemini`,
      GEMINI_API_KEY: this.sessionToken,
    };
  }

  async start(): Promise<string> {
    if (this.server) return this.getBaseUrl();
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", () => {
        const addr = this.server!.address();
        if (addr && typeof addr === "object") {
          this.port = addr.port;
        }
        resolve();
      });
    });

    // Also expose a Unix Domain Socket listener so `--network=none` Docker sandboxes
    // can reach the Control-Plane LLM proxy without any TCP/internet access (closes N3).
    if (process.platform !== "win32") {
      try {
        const sockDir = path.join(os.tmpdir(), "open-factory-proxy");
        await mkdir(sockDir, { recursive: true });
        const sockPath = path.join(sockDir, `p-${randomBytes(8).toString("hex")}.sock`);
        const uds = createServer((req, res) => {
          void this.handleRequest(req, res);
        });
        await new Promise<void>((resolve, reject) => {
          uds.once("error", reject);
          uds.listen(sockPath, () => resolve());
        });
        await chmod(sockPath, 0o666).catch(() => undefined);
        this.udsServer = uds;
        this.udsPath = sockPath;
      } catch {
        // Best-effort UDS listener (e.g. if tmpfs disallows sockets in restricted sandboxes)
      }
    }

    return this.getBaseUrl();
  }

  async stop(): Promise<void> {
    if (this.udsServer) {
      const uds = this.udsServer;
      const sock = this.udsPath;
      this.udsServer = undefined;
      this.udsPath = undefined;
      await new Promise<void>((resolve) => uds.close(() => resolve()));
      if (sock) await rm(sock, { force: true }).catch(() => undefined);
    }
    if (!this.server) return;
    const srv = this.server;
    this.server = undefined;
    this.port = 0;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  /**
   * Direct programmatic request handler (also used for zero-port-binding unit tests).
   */
  async forwardRequest(params: {
    provider: "anthropic" | "openai" | "gemini";
    upstreamPath: string;
    method: string;
    headers: Record<string, string>;
    body?: Buffer;
    presentedToken?: string;
  }): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
    if (params.presentedToken !== this.sessionToken) {
      return {
        status: 401,
        headers: { "content-type": "application/json" },
        body: Buffer.from(JSON.stringify({ error: "Invalid Control Plane proxy token" }), "utf8"),
      };
    }

    if (this.maxCostUsd !== undefined && this.stats.totalCostUsd >= this.maxCostUsd) {
      this.stats.budgetExceeded = true;
      this.onBudgetExceeded?.(this.getStats());
      return {
        status: 429,
        headers: { "content-type": "application/json" },
        body: Buffer.from(
          JSON.stringify({
            error: `Control Plane budget exceeded ($${this.stats.totalCostUsd.toFixed(4)} >= $${this.maxCostUsd.toFixed(4)})`,
          }),
          "utf8",
        ),
      };
    }

    const upstreamBase = this.upstreams[params.provider].replace(/\/$/, "");
    const targetUrl = `${upstreamBase}${params.upstreamPath}`;
    const outHeaders: Record<string, string> = {};

    for (const [k, v] of Object.entries(params.headers)) {
      const lower = k.toLowerCase();
      if (
        lower === "host" ||
        lower === "content-length" ||
        lower === "authorization" ||
        lower === "x-api-key" ||
        lower === "x-goog-api-key"
      ) {
        continue;
      }
      outHeaders[k] = v;
    }

    // Inject real provider credentials strictly inside the Control Plane
    if (params.provider === "anthropic") {
      if (!this.credentials.anthropicApiKey) {
        return {
          status: 503,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              error:
                "ANTHROPIC_API_KEY is not set for Control-Plane LLM Proxy. Add it to .env/shell or disable enforceProxyMetering to use CLI OAuth login.",
            }),
            "utf8",
          ),
        };
      }
      outHeaders["x-api-key"] = this.credentials.anthropicApiKey;
    } else if (params.provider === "openai") {
      if (!this.credentials.openaiApiKey) {
        return {
          status: 503,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              error:
                "OPENAI_API_KEY is not set for Control-Plane LLM Proxy. Add it to .env/shell or disable enforceProxyMetering.",
            }),
            "utf8",
          ),
        };
      }
      outHeaders["authorization"] = `Bearer ${this.credentials.openaiApiKey}`;
    } else if (params.provider === "gemini") {
      if (!this.credentials.geminiApiKey) {
        return {
          status: 503,
          headers: { "content-type": "application/json" },
          body: Buffer.from(
            JSON.stringify({
              error:
                "GEMINI_API_KEY is not set for Control-Plane LLM Proxy. Add it to .env/shell or disable enforceProxyMetering.",
            }),
            "utf8",
          ),
        };
      }
      outHeaders["x-goog-api-key"] = this.credentials.geminiApiKey;
    }

    const upstreamRes = await this.fetchImpl(targetUrl, {
      method: params.method,
      headers: outHeaders,
      body:
        params.method !== "GET" && params.method !== "HEAD" && params.body && params.body.length > 0
          ? new Uint8Array(params.body)
          : undefined,
    });

    const resBuf = Buffer.from(await upstreamRes.arrayBuffer());
    const usage = extractTokenUsageFromBody(resBuf.toString("utf8"));
    const price = lookupPricing(usage.model, this.pricing);
    const reqCost =
      (usage.inputTokens / 1_000_000) * price.inputPerMillionUsd +
      (usage.outputTokens / 1_000_000) * price.outputPerMillionUsd;

    this.stats.requestCount += 1;
    this.stats.inputTokens += usage.inputTokens;
    this.stats.outputTokens += usage.outputTokens;
    this.stats.totalCostUsd += reqCost;
    if (usage.model) this.stats.lastModel = usage.model;

    if (this.maxCostUsd !== undefined && this.stats.totalCostUsd > this.maxCostUsd) {
      this.stats.budgetExceeded = true;
      this.onBudgetExceeded?.(this.getStats());
    }

    const respHeaders: Record<string, string> = {};
    upstreamRes.headers.forEach((v, k) => {
      if (k.toLowerCase() !== "transfer-encoding" && k.toLowerCase() !== "content-encoding") {
        respHeaders[k] = v;
      }
    });

    return {
      status: upstreamRes.status,
      headers: respHeaders,
      body: resBuf,
    };
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const urlPath = req.url ?? "/";
      const match = /^\/(anthropic|openai|gemini)(\/.*)?$/.exec(urlPath);
      if (!match) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unknown proxy provider route" }));
        return;
      }

      const provider = match[1] as "anthropic" | "openai" | "gemini";
      const upstreamPath = match[2] ?? "/";
      const body = await readRequestBody(req);

      const flatHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") flatHeaders[k] = v;
        else if (Array.isArray(v)) flatHeaders[k] = v.join(", ");
      }

      const authHeader = flatHeaders["authorization"];
      const presentedToken =
        flatHeaders["x-api-key"] ??
        flatHeaders["x-goog-api-key"] ??
        (authHeader?.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : undefined);

      const forwarded = await this.forwardRequest({
        provider,
        upstreamPath,
        method: req.method ?? "POST",
        headers: flatHeaders,
        body,
        presentedToken,
      });

      res.writeHead(forwarded.status, forwarded.headers);
      res.end(forwarded.body);
    } catch (err) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: `Control Plane proxy error: ${err instanceof Error ? err.message : String(err)}`,
        }),
      );
    }
  }
}

/**
 * Lightweight local `127.0.0.1` HTTP server that forwards requests over a Unix Domain Socket
 * to the host Control-Plane `LlmCredentialProxy`. Used inside `--network=none` containers.
 */
export async function startUdsLoopbackBridge(
  socketPath: string,
  port = 0,
): Promise<{ baseUrl: string; port: number; stop: () => Promise<void> }> {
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

  const listeningPort = await new Promise<number>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(port, "127.0.0.1", () => {
      const addr = srv.address();
      resolve(addr && typeof addr === "object" ? addr.port : port);
    });
  });

  return {
    baseUrl: `http://127.0.0.1:${listeningPort}`,
    port: listeningPort,
    stop: async () => {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    },
  };
}
