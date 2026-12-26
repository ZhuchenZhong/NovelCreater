import { createHash } from "node:crypto";
import { applicationVersion } from "../version.js";
import { spawn } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { Worker } from "node:worker_threads";
import {
  Client, StreamableHTTPClientTransport,
  type CallToolResult, type JsonSchemaType, type JsonSchemaValidator, type RequestOptions, type Tool,
} from "@modelcontextprotocol/client";
import { StdioClientTransport, DEFAULT_INHERITED_ENV_VARS } from "@modelcontextprotocol/client/stdio";

export type McpFailureCode = "invalid-config" | "not-allowed" | "invalid-arguments" | "invalid-schema"
  | "invalid-result" | "too-large" | "timeout" | "cancelled" | "auth-required" | "unavailable" | "closed" | "cleanup-unconfirmed";

export class McpClientError extends Error {
  constructor(readonly code: McpFailureCode) {
    // Never expose SDK errors: remote error bodies can echo headers or process env.
    super(`MCP ${code}`);
    this.name = "McpClientError";
  }
}

export interface McpLimits {
  timeoutMs?: number;
  maxMessageBytes?: number;
  maxResultBytes?: number;
  maxArgumentBytes?: number;
  maxSchemaBytes?: number;
  maxTools?: number;
  maxPages?: number;
}

/** Host-only resolved config. Never send this object to a model or browser. */
export interface ResolvedMcpConnection {
  id: string;
  transport: { type: "stdio"; command: string; args: string[]; cwd?: string }
    | { type: "http"; url: string };
  env?: Record<string, string>;
  headers?: Record<string, string>;
  allowedTools: string[];
  limits?: McpLimits;
}

export interface McpOperationOptions {
  signal?: AbortSignal;
  /** Absolute Unix epoch milliseconds, not an idle timeout renewed by progress. */
  deadlineMs?: number;
}

export interface McpDiscoveredTool {
  id: string;
  name: string;
  description: string;
  inputSchema: JsonSchemaType;
  outputSchema?: JsonSchemaType;
  annotations?: Tool["annotations"];
}

export interface McpSession {
  readonly protocolEra: "legacy" | "modern" | undefined;
  /** Registration UI inventory only; it does not authorize any of these tools. */
  discoverTools(options?: McpOperationOptions): Promise<McpDiscoveredTool[]>;
  listTools(options?: McpOperationOptions): Promise<McpDiscoveredTool[]>;
  call(toolName: string, args: Record<string, unknown>, options?: McpOperationOptions): Promise<CallToolResult>;
  close(): Promise<void>;
}

type Limits = Required<McpLimits>;
const DEFAULTS: Limits = {
  timeoutMs: 15_000, maxMessageBytes: 1_048_576, maxResultBytes: 262_144,
  maxArgumentBytes: 32_768, maxSchemaBytes: 32_768, maxTools: 64, maxPages: 16,
};
const MAXIMA: Limits = {
  timeoutMs: 120_000, maxMessageBytes: 8_388_608, maxResultBytes: 1_048_576,
  maxArgumentBytes: 262_144, maxSchemaBytes: 131_072, maxTools: 256, maxPages: 64,
};
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function fail(code: McpFailureCode): never { throw new McpClientError(code); }

function jsonBytes(value: unknown, limit: number, code: McpFailureCode = "too-large"): void {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined || Buffer.byteLength(serialized) > limit) fail(code);
  } catch (error) {
    if (error instanceof McpClientError) throw error;
    fail(code);
  }
}

function resolveLimits(input?: McpLimits): Limits {
  const limits = { ...DEFAULTS, ...input };
  for (const key of Object.keys(limits) as (keyof Limits)[]) {
    if (!(key in DEFAULTS) || !Number.isSafeInteger(limits[key]) || limits[key] <= 0 || limits[key] > MAXIMA[key]) {
      fail("invalid-config");
    }
  }
  return limits;
}

function validateConfig(config: ResolvedMcpConnection): void {
  if (!object(config) || !/^[A-Za-z0-9_-]{1,128}$/.test(config.id)
    || !Array.isArray(config.allowedTools) || config.allowedTools.length > 256
    || config.allowedTools.some((name) => typeof name !== "string" || name.length < 1 || name.length > 128)
    || new Set(config.allowedTools).size !== config.allowedTools.length || !object(config.transport)) fail("invalid-config");
  for (const record of [config.env, config.headers]) {
    if (record !== undefined && (!object(record) || Object.entries(record).some(([key, value]) =>
      typeof value !== "string" || key.includes("\0") || value.includes("\0") || key.length > 256 || value.length > 16_384))) fail("invalid-config");
    jsonBytes(record ?? {}, 65_536, "invalid-config");
  }
  const transport = config.transport;
  if (transport.type === "stdio") {
    if (typeof transport.command !== "string" || !isAbsolute(transport.command) || /\.(?:cmd|bat|ps1)$/i.test(transport.command) || transport.command.includes("\0")
      || !Array.isArray(transport.args) || transport.args.length > 256
      || transport.args.some((arg) => typeof arg !== "string" || arg.includes("\0") || arg.length > 16_384)
      || (transport.cwd !== undefined && (typeof transport.cwd !== "string" || !isAbsolute(transport.cwd) || transport.cwd.includes("\0")))
      || config.headers !== undefined) fail("invalid-config");
  } else if (transport.type === "http") {
    let url: URL;
    try { url = new URL(transport.url); } catch { fail("invalid-config"); }
    if (url.username || url.password || url.hash || (url.protocol !== "https:"
      && !(url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)))
      || config.env !== undefined) fail("invalid-config");
    try {
      const headers = new Headers(config.headers);
      for (const name of headers.keys()) {
        if (["host", "content-length", "connection", "transfer-encoding", "mcp-session-id", "mcp-protocol-version", "mcp-method", "mcp-name"].includes(name)) fail("invalid-config");
      }
    } catch { fail("invalid-config"); }
  } else fail("invalid-config");
}

function schemaGuard(schema: JsonSchemaType, maxBytes: number): void {
  jsonBytes(schema, maxBytes, "invalid-schema");
  let nodes = 0;
  function visit(value: unknown, depth: number): void {
    if (++nodes > 2_048 || depth > 32) fail("invalid-schema");
    if (Array.isArray(value)) { for (const entry of value) visit(entry, depth + 1); return; }
    if (!object(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (["$ref", "$dynamicRef", "$recursiveRef"].includes(key)
        && (typeof child !== "string" || !child.startsWith("#"))) fail("invalid-schema");
      // External URL loading and user code are never part of schema validation.
      if (["$async", "x-mcp-header"].includes(key)) fail("invalid-schema");
      visit(child, depth + 1);
    }
  }
  if (typeof schema !== "boolean" && !object(schema)) fail("invalid-schema");
  visit(schema, 0);
}

async function checkSchemas(schemas: JsonSchemaType[], signal: AbortSignal, value?: unknown, validate = false): Promise<boolean> {
  if (signal.aborted) fail("cancelled");
  const worker = new Worker(new URL("./mcp-schema-worker.js", import.meta.url), {
    resourceLimits: { maxOldGenerationSizeMb: 64, stackSizeMb: 4 },
  });
  try {
    return await new Promise<boolean>((resolve, reject) => {
      const cleanup = () => signal.removeEventListener("abort", abort);
      const abort = () => { cleanup(); reject(new McpClientError("cancelled")); };
      signal.addEventListener("abort", abort, { once: true });
      worker.once("message", (message: unknown) => {
        cleanup();
        if (!object(message) || message.ok !== true) reject(new McpClientError("invalid-schema"));
        else resolve(message.valid === true);
      });
      worker.once("error", () => { cleanup(); reject(new McpClientError("invalid-schema")); });
      worker.once("exit", (code) => { cleanup(); if (code !== 0) reject(new McpClientError("invalid-schema")); });
      worker.postMessage({ schemas, value, validate });
    });
  } finally { await worker.terminate(); }
}

/** SDK stdio merges its own defaults. Empty values shadow them explicitly:
 * Windows restores USERPROFILE when it is omitted, even with env: {}.
 * Retain only OS execution essentials, then host-provided env. This is not a sandbox. */
function isolatedEnv(supplied: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of DEFAULT_INHERITED_ENV_VARS) env[name] = "";
  env.HOME = "";
  const basics = process.platform === "win32" ? ["SYSTEMROOT", "WINDIR", "TEMP", "TMP"] : ["TMPDIR"];
  for (const name of basics) if (process.env[name] !== undefined) env[name] = process.env[name];
  for (const [name, value] of Object.entries(supplied)) env[process.platform === "win32" ? name.toUpperCase() : name] = value;
  return env;
}

function terminateOwnedWindowsTree(pid: number): void {
  const systemRoot = process.env.SystemRoot;
  if (process.platform !== "win32" || !systemRoot || !Number.isSafeInteger(pid) || pid < 1) return;
  const child = spawn(join(systemRoot, "System32", "taskkill.exe"), ["/pid", String(pid), "/T", "/F"], {
    windowsHide: true, stdio: "ignore", shell: false,
  });
  child.on("error", () => {});
}

async function confirmProcessExit(pid: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  do {
    try { process.kill(pid, 0); }
    catch (error) {
      if (object(error) && error.code === "ESRCH") return;
      fail("cleanup-unconfirmed");
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  fail("cleanup-unconfirmed");
}

function stableToolId(serverId: string, remoteName: string): string {
  return `mcp_${createHash("sha256").update(JSON.stringify([serverId, remoteName])).digest("hex").slice(0, 32)}`;
}

class Session implements McpSession {
  private readonly limits: Limits;
  private readonly config: ResolvedMcpConnection;
  private readonly client: Client;
  private readonly transport: StdioClientTransport | StreamableHTTPClientTransport;
  private readonly lifetime = new AbortController();
  private readonly catalog = new Map<string, McpDiscoveredTool>();
  private active = false;
  private closed = false;
  private closePromise?: Promise<void>;
  private transportFailure?: McpFailureCode;
  private launchedPid?: number;

  constructor(config: ResolvedMcpConnection) {
    validateConfig(config);
    this.config = structuredClone(config);
    this.limits = resolveLimits(config.limits);
    this.client = new Client({ name: "novelcreater", version: applicationVersion }, {
      capabilities: {}, versionNegotiation: { mode: "auto", probe: { maxRetries: 0 } },
      // The host performs real schema compilation/validation in a terminable worker.
      // Avoid the SDK synchronously compiling an untrusted output regex on the UI thread.
      jsonSchemaValidator: { getValidator<T>(_schema: JsonSchemaType): JsonSchemaValidator<T> {
        return (data: unknown) => ({ valid: true, data: data as T, errorMessage: undefined });
      } },
    });
    if (config.transport.type === "stdio") {
      this.transport = new StdioClientTransport({
        command: config.transport.command, args: [...config.transport.args], cwd: config.transport.cwd,
        env: isolatedEnv(config.env), stderr: "ignore", maxBufferSize: this.limits.maxMessageBytes,
      });
      const transport = this.transport;
      const start = transport.start.bind(transport);
      transport.start = async () => {
        await start();
        this.launchedPid = transport.pid ?? undefined;
      };
    } else {
      const endpoint = new URL(config.transport.url).href;
      this.transport = new StreamableHTTPClientTransport(new URL(endpoint), {
        requestInit: { headers: config.headers, redirect: "error" },
        redirectPolicy: "follow", // honor redirect:error rather than SDK same-origin follow.
        onInsufficientScope: "throw", reconnectionOptions: { maxRetries: 0, maxReconnectionDelay: 1_000, initialReconnectionDelay: 100, reconnectionDelayGrowFactor: 1 },
        fetch: async (input, init) => {
          const target = input instanceof Request ? input.url : String(input);
          if (new URL(target).href !== endpoint) fail("not-allowed");
          const signal = AbortSignal.any([...(init?.method === "DELETE" ? [] : [this.lifetime.signal]), ...(init?.signal ? [init.signal] : []), AbortSignal.timeout(init?.method === "DELETE" ? 1_000 : this.limits.timeoutMs)]);
          let response: Response;
          try { response = await fetch(input, { ...init, redirect: "error", signal }); }
          catch { if (signal.aborted) fail("timeout"); fail("unavailable"); }
          if (response.status === 401 || response.status === 403) { await response.body?.cancel(); this.transportFailure = "auth-required"; fail("auth-required"); }
          if (response.status >= 300 && response.status < 400) { await response.body?.cancel(); fail("unavailable"); }
          const length = response.headers.get("content-length");
          if (length !== null && Number(length) > this.limits.maxMessageBytes) { await response.body?.cancel(); this.transportFailure = "too-large"; fail("too-large"); }
          if (!response.body) return response;
          const reader = response.body.getReader();
          let total = 0;
          const body = new ReadableStream<Uint8Array>({
            pull: async (controller) => {
              try {
                const { value, done } = await reader.read();
                if (done) { controller.close(); return; }
                total += value.byteLength;
                if (total > this.limits.maxMessageBytes) {
                  this.transportFailure = "too-large";
                  await reader.cancel(); controller.error(new McpClientError("too-large"));
                  void this.close().catch(() => {}); return;
                }
                controller.enqueue(value);
              } catch { controller.error(new McpClientError("unavailable")); }
            },
            cancel: () => reader.cancel(),
          });
          return new Response(body, { status: response.status, headers: response.headers });
        },
      });
    }
    this.client.onerror = () => {};
  }

  get protocolEra(): "legacy" | "modern" | undefined { return this.client.getProtocolEra(); }

  async connect(options: McpOperationOptions): Promise<void> {
    await this.operation(options, (request) => this.client.connect(this.transport, request));
  }

  private async operation<T>(options: McpOperationOptions, run: (request: RequestOptions) => Promise<T>): Promise<T> {
    if (this.closed) fail("closed");
    if (this.active) fail("unavailable");
    if (options.signal?.aborted) fail("cancelled");
    const deadline = options.deadlineMs ?? Date.now() + this.limits.timeoutMs;
    if (!Number.isFinite(deadline)) fail("invalid-config");
    const duration = Math.min(this.limits.timeoutMs, deadline - Date.now());
    if (duration <= 0) fail("timeout");
    this.active = true;
    const controller = new AbortController();
    let timeout = false;
    const abort = () => controller.abort();
    const timer = setTimeout(() => { timeout = true; controller.abort(); }, duration);
    options.signal?.addEventListener("abort", abort, { once: true });
    this.lifetime.signal.addEventListener("abort", abort, { once: true });
    const closeOnAbort = () => { void this.close().catch(() => {}); };
    controller.signal.addEventListener("abort", closeOnAbort, { once: true });
    try {
      return await run({ signal: controller.signal, timeout: duration, maxTotalTimeout: duration, resetTimeoutOnProgress: false });
    } catch (error) {
      if (timeout) fail("timeout");
      if (options.signal?.aborted) fail("cancelled");
      if (this.transportFailure) fail(this.transportFailure);
      if (error instanceof McpClientError) throw error;
      if (object(error) && error.code === "REQUEST_TIMEOUT") { await this.close(); fail("timeout"); }
      if (this.closed) fail("closed");
      return fail("unavailable");
    } finally {
      clearTimeout(timer); this.active = false;
      options.signal?.removeEventListener("abort", abort);
      this.lifetime.signal.removeEventListener("abort", abort);
      controller.signal.removeEventListener("abort", closeOnAbort);
    }
  }

  async listTools(options: McpOperationOptions = {}): Promise<McpDiscoveredTool[]> {
    return await this.inventory(options, false);
  }

  async discoverTools(options: McpOperationOptions = {}): Promise<McpDiscoveredTool[]> {
    return await this.inventory(options, true);
  }

  private async inventory(options: McpOperationOptions, discoverAll: boolean): Promise<McpDiscoveredTool[]> {
    return await this.operation(options, async (request) => {
      const selected = new Map<string, McpDiscoveredTool>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      let complete = false;
      let count = 0;
      for (let page = 0; page < this.limits.maxPages; page++) {
        const result = await this.client.listTools(cursor ? { cursor } : undefined, { ...request, cacheMode: "refresh" }).catch((error: unknown) => {
          // SDK wire validation runs first. A generic JSON Schema boolean is not
          // a valid tool input/output schema root in the pinned SDK's contract.
          if (object(error) && error.code === "INVALID_RESULT") fail("invalid-schema");
          throw error;
        });
        count += result.tools.length;
        if (count > this.limits.maxTools) fail("too-large");
        for (const tool of result.tools) {
          if (!discoverAll && !this.config.allowedTools.includes(tool.name)) continue;
          if (tool.execution?.taskSupport === "required") fail("invalid-schema");
          schemaGuard(tool.inputSchema as JsonSchemaType, this.limits.maxSchemaBytes);
          if (tool.outputSchema !== undefined) schemaGuard(tool.outputSchema, this.limits.maxSchemaBytes);
          if (typeof tool.description === "string" && tool.description.length > 8_192) fail("too-large");
          const discovered: McpDiscoveredTool = {
            id: stableToolId(this.config.id, tool.name), name: tool.name, description: tool.description ?? tool.name,
            inputSchema: structuredClone(tool.inputSchema) as JsonSchemaType,
            ...(tool.outputSchema === undefined ? {} : { outputSchema: structuredClone(tool.outputSchema) }),
            ...(tool.annotations === undefined ? {} : { annotations: structuredClone(tool.annotations) }),
          };
          if (selected.has(discovered.name)) fail("invalid-result");
          selected.set(discovered.name, discovered);
        }
        if (!result.nextCursor) { complete = true; break; }
        if (cursors.has(result.nextCursor)) fail("invalid-result");
        cursors.add(result.nextCursor); cursor = result.nextCursor;
      }
      if (!complete) fail("too-large");
      const schemas = [...selected.values()].flatMap((tool) => tool.outputSchema === undefined ? [tool.inputSchema] : [tool.inputSchema, tool.outputSchema]);
      if (schemas.length) await checkSchemas(schemas, request.signal!);
      this.catalog.clear(); for (const [id, tool] of selected) this.catalog.set(id, tool);
      return structuredClone([...selected.values()]);
    });
  }

  async call(toolName: string, args: Record<string, unknown>, options: McpOperationOptions = {}): Promise<CallToolResult> {
    return await this.operation(options, async (request) => {
      const tool = this.catalog.get(toolName);
      if (!tool || !this.config.allowedTools.includes(toolName)) fail("not-allowed");
      if (!object(args)) fail("invalid-arguments");
      jsonBytes(args, this.limits.maxArgumentBytes, "invalid-arguments");
      if (!await checkSchemas([tool.inputSchema], request.signal!, args, true)) fail("invalid-arguments");
      const result = await this.client.callTool({ name: tool.name, arguments: args }, request);
      jsonBytes(result, this.limits.maxResultBytes);
      if (result.isError === true) return { content: [{ type: "text", text: "External tool reported an error." }], isError: true };
      if (tool.outputSchema !== undefined && (result.structuredContent === undefined
        || !await checkSchemas([tool.outputSchema], request.signal!, result.structuredContent, true))) fail("invalid-result");
      return result;
    });
  }

  async close(): Promise<void> {
    if (this.closePromise) return await this.closePromise;
    if (this.closed) return;
    this.closed = true;
    this.lifetime.abort();
    this.catalog.clear();
    this.closePromise = (async () => {
      const pid = this.transport instanceof StdioClientTransport ? this.launchedPid ?? this.transport.pid : null;
      const timer = pid === null ? undefined : setTimeout(() => terminateOwnedWindowsTree(pid), 500);
      try {
        if (this.transport instanceof StreamableHTTPClientTransport) await this.transport.terminateSession().catch(() => {});
        let closeFailed = false;
        try { await this.client.close(); } catch { closeFailed = true; }
        // The pinned SDK does not await the final SIGKILL. An early close error
        // must not be mistaken for confirmed cleanup by the host's call ledger.
        if (pid !== null) await confirmProcessExit(pid);
        else if (closeFailed) fail("cleanup-unconfirmed");
      } finally { if (timer) clearTimeout(timer); }
    })();
    return await this.closePromise;
  }
}

export async function connectMcp(config: ResolvedMcpConnection, options: McpOperationOptions = {}): Promise<McpSession> {
  const session = new Session(config);
  try { await session.connect(options); return session; }
  catch (error) { await session.close(); throw error; }
}
