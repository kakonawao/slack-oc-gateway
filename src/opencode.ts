import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { OpenCode } from "@opencode/client";

const OPEN_CODE_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "TERM",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_DATA_DIR",
  "OPENCODE_CACHE_DIR",
  "OPENCODE_SHARED_DIR",
] as const;

interface OpenCodeEvent {
  type: string;
  data?: Record<string, unknown>;
}

interface SessionRecord {
  id: string;
  title?: string;
}

export class OpenCodeGateway {
  private process?: ChildProcess;
  private client?: ReturnType<typeof OpenCode.make>;
  private eventTask?: Promise<void>;
  private readonly baseUrl: string;
  private readonly authorizationHeader: string;
  private readonly serverPassword = randomBytes(32).toString("base64url");
  private stopping = false;
  private readonly idleWaiters = new Map<string, Set<(error?: Error) => void>>();
  private readonly textCallbacks = new Map<string, (delta: string) => void>();
  private eventStreamReady?: () => void;

  constructor(
    private readonly binary: string,
    private readonly host: string,
    private readonly port: number,
  ) {
    this.baseUrl = `http://${this.host}:${this.port}`;
    this.authorizationHeader = `Basic ${Buffer.from(`opencode:${this.serverPassword}`).toString("base64")}`;
  }

  async start(): Promise<void> {
    try {
      await this.startServer();
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  private async startServer(): Promise<void> {
    const childEnv: NodeJS.ProcessEnv = {};
    for (const name of OPEN_CODE_ENV_ALLOWLIST) {
      const value = process.env[name];
      if (value !== undefined) childEnv[name] = value;
    }
    childEnv.OPENCODE_PASSWORD = this.serverPassword;
    this.process = spawn(this.binary, ["serve", "--hostname", this.host, "--port", String(this.port)], {
      stdio: "ignore",
      env: childEnv,
    });
    let startupError: Error | undefined;
    this.process.once("error", (error) => {
      startupError = error;
      console.error("OpenCode process error:", error.message);
    });
    this.process.once("exit", (code) => {
      if (!this.stopping) console.error(`OpenCode server exited (${code ?? "signal"}).`);
    });

    const deadline = Date.now() + 30_000;
    let lastError: unknown;
    while (Date.now() < deadline) {
      if (startupError) throw startupError;
      if (this.process.exitCode !== null && this.process.exitCode !== undefined) {
        throw new Error(`OpenCode server exited with code ${this.process.exitCode}.`);
      }
      try {
        const response = await fetch(`${this.baseUrl}/api/info`, {
          headers: { authorization: this.authorizationHeader },
          signal: AbortSignal.timeout(1_000),
        });
        if (response.ok) {
          if (this.process.exitCode !== null && this.process.exitCode !== undefined) {
            throw new Error(`OpenCode server exited with code ${this.process.exitCode}.`);
          }
          break;
        }
        lastError = new Error(`OpenCode health check returned ${response.status}.`);
      } catch (error) {
        lastError = error;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    if (Date.now() >= deadline) throw new Error(`OpenCode server did not become ready: ${String(lastError)}`);

    this.client = OpenCode.make({ baseUrl: this.baseUrl, headers: { authorization: this.authorizationHeader } });
    const streamReady = new Promise<void>((resolve) => {
      this.eventStreamReady = resolve;
    });
    this.eventTask = this.consumeEvents();
    await Promise.race([
      streamReady,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("OpenCode event stream did not connect.")), 10_000)),
    ]);
  }

  async createSession(directory: string): Promise<SessionRecord> {
    const client = this.requireClient();
    return await client.session.create({ location: { directory } }) as SessionRecord;
  }

  async prompt(sessionId: string, text: string, onText?: (delta: string) => void): Promise<void> {
    const client = this.requireClient();
    if (onText) this.textCallbacks.set(sessionId, onText);
    const settled = new Promise<void>((resolve, reject) => {
      const waiters = this.idleWaiters.get(sessionId) ?? new Set<(error?: Error) => void>();
      const timeout = setTimeout(() => finish(new Error("OpenCode response timed out after 30 minutes.")), 30 * 60 * 1000);
      const finish = (error?: Error): void => {
        clearTimeout(timeout);
        waiters.delete(finish);
        if (waiters.size === 0) this.idleWaiters.delete(sessionId);
        if (error) reject(error);
        else resolve();
      };
      waiters.add(finish);
      this.idleWaiters.set(sessionId, waiters);
    });

    try {
      await client.session.prompt({ sessionID: sessionId, text });
      await settled;
    } catch (error) {
      for (const resolve of this.idleWaiters.get(sessionId) ?? []) {
        resolve(error instanceof Error ? error : new Error(String(error)));
      }
      throw error;
    } finally {
      if (this.textCallbacks.get(sessionId) === onText) this.textCallbacks.delete(sessionId);
    }
  }

  async messages(sessionId: string): Promise<unknown> {
    return await this.requireClient().session.context({ sessionID: sessionId });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const waiters of this.idleWaiters.values()) {
      for (const resolve of waiters) resolve(new Error("OpenCode gateway is shutting down."));
    }
    this.idleWaiters.clear();
    if (this.process && (this.process.exitCode === null || this.process.exitCode === undefined)) {
      this.process.kill("SIGTERM");
      await Promise.race([
        new Promise<void>((resolve) => this.process?.once("exit", () => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
      ]);
      if (this.process.exitCode === null || this.process.exitCode === undefined) this.process.kill("SIGKILL");
    }
    await this.eventTask?.catch(() => undefined);
  }

  private async consumeEvents(): Promise<void> {
    const client = this.requireClient();
    let delay = 1_000;
    while (!this.stopping) {
      try {
        for await (const event of client.event.subscribe() as AsyncIterable<OpenCodeEvent>) {
          if (this.stopping) break;
          delay = 1_000;
          if (event.type === "server.connected") this.eventStreamReady?.();
          const sessionId = typeof event.data?.sessionID === "string" ? event.data.sessionID : undefined;
          if (!sessionId) continue;
          if (event.type === "session.text.delta" && typeof event.data.delta === "string") {
            this.textCallbacks.get(sessionId)?.(event.data.delta);
          }
          if (event.type === "session.idle" || event.type === "session.execution.succeeded") {
            this.resolveWaiters(sessionId);
          } else if (event.type === "session.execution.failed" || event.type === "session.execution.interrupted") {
            this.resolveWaiters(sessionId, new Error(`OpenCode session ${event.type.split(".").at(-1)}.`));
          }
        }
      } catch (error) {
        if (!this.stopping) console.error("OpenCode event stream disconnected:", error);
      }
      if (!this.stopping) {
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 30_000);
      }
    }
  }

  private resolveWaiters(sessionId: string, error?: Error): void {
    for (const resolve of this.idleWaiters.get(sessionId) ?? []) resolve(error);
  }

  private requireClient(): NonNullable<typeof this.client> {
    if (!this.client) throw new Error("OpenCode client is not connected.");
    return this.client;
  }
}
