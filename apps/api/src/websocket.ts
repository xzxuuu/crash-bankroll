import { WebSocket, type RawData } from "ws";
import type { ServerMessage } from "@crash/shared";

import type { CrashEngine } from "./engine.js";
import { toLiveBet } from "./persistence.js";
import { parseClientMessage } from "./protocol.js";
import { serializeJson } from "./serialization.js";
import type { AppConfig } from "./config.js";
import type { LoggerLike } from "./types.js";

interface SocketWindow {
  startedAt: number;
  count: number;
  saturated: number;
}

const MAX_MESSAGE_BYTES = 64 * 1024;

// Length in characters is not the limit that matters, because character count and bytes on the
// wire differ by up to three times and only bytes are what a socket costs. Counting characters
// let a client put three times the intended load on the server by writing in any language that
// encodes above one byte, so this measures what actually arrives.
export function fitsMessageBudget(raw: string): boolean {
  return Buffer.byteLength(raw, "utf8") <= MAX_MESSAGE_BYTES;
}

export class WebSocketHub {
  private readonly clients = new Set<WebSocket>();
  private readonly windows = new Map<WebSocket, SocketWindow>();
  private readonly unsubscribe: () => void;

  public constructor(
    private readonly engine: CrashEngine,
    private readonly config: AppConfig,
    private readonly logger: LoggerLike
  ) {
    this.unsubscribe = engine.subscribe((message) => this.broadcast(message));
  }

  public add(socket: WebSocket): void {
    this.clients.add(socket);
    this.windows.set(socket, { startedAt: Date.now(), count: 0, saturated: 0 });
    socket.on("message", (data, isBinary) => {
      if (isBinary) {
        this.sendError(socket, "INVALID_MESSAGE", "Binary messages are not supported");
        return;
      }
      this.handleMessage(socket, rawDataToString(data)).catch((error: unknown) => {
        this.logger.warn({ error: safeError(error) }, "WebSocket message handling failed");
        this.sendError(socket, "MESSAGE_FAILED", "Message could not be processed");
      });
    });
    socket.on("close", () => this.remove(socket));
    socket.on("error", (error: unknown) => {
      // An error is not a close. It means the connection broke in a way the socket reports
      // separately, and dropping the client silently makes it look like they navigated away.
      // The message says nothing about a client, so this is the only place it would show up.
      this.logger.warn({ error: safeError(error) }, "WebSocket connection errored; dropping it");
      this.remove(socket);
    });
    this.sendHello(socket).catch((error: unknown) => {
      this.logger.warn({ error: safeError(error) }, "WebSocket hello failed");
      this.sendError(socket, "HELLO_FAILED", "Welcome message could not be created");
    });
  }

  public broadcast(message: ServerMessage): void {
    const serialized = serializeJson(message);
    for (const socket of this.clients) {
      this.send(socket, serialized);
    }
  }

  public async close(): Promise<void> {
    this.unsubscribe();
    const serialized = serializeJson({
      type: "error",
      code: "SERVER_SHUTDOWN",
      message: "Server is shutting down"
    });
    for (const socket of this.clients) {
      this.send(socket, serialized);
      socket.close(1001, "server shutdown");
    }
    this.clients.clear();
    this.windows.clear();
  }

  private async handleMessage(socket: WebSocket, raw: string): Promise<void> {
    if (!fitsMessageBudget(raw)) {
      this.sendError(socket, "MESSAGE_TOO_LARGE", "Message is too large");
      return;
    }
    const now = Date.now();
    const window = this.windows.get(socket);
    if (window === undefined) {
      return;
    }
    if (now - window.startedAt >= this.config.RATE_LIMIT_WINDOW_MS) {
      window.startedAt = now;
      window.count = 0;
    }
    window.count += 1;
    if (window.count > this.config.RATE_LIMIT_MAX) {
      this.sendError(socket, "RATE_LIMITED", "Too many messages");
      return;
    }

    let parsedValue: unknown;
    try {
      parsedValue = JSON.parse(raw) as unknown;
    } catch {
      this.sendError(socket, "INVALID_JSON", "Message must be valid JSON");
      return;
    }
    const parsed = parseClientMessage(parsedValue);
    if (!parsed.ok) {
      this.sendError(socket, "INVALID_MESSAGE", parsed.message, parsed.requestId);
      return;
    }
    const message = parsed.value.message;
    switch (message.type) {
      case "ping":
        this.send(socket, serializeJson({
          type: "pong",
          nonce: message.nonce,
          serverTime: this.engine.serverTime()
        }));
        return;
      case "subscribe":
        await this.sendHello(socket);
        return;
      case "cashout_request": {
        const result = await this.engine.processCashout(message);
        if (result.ok) {
          this.send(socket, serializeJson({
            type: "cashout_accepted",
            requestId: message.requestId,
            bet: toLiveBet(result.bet)
          }));
        } else {
          this.sendError(socket, result.code, result.message, message.requestId);
        }
        return;
      }
    }
  }

  private async sendHello(socket: WebSocket): Promise<void> {
    const snapshot = await this.engine.getSnapshot();
    this.send(socket, serializeJson({
      type: "hello",
      round: snapshot.round,
      bankroll: snapshot.bankroll,
      recentBets: snapshot.recentBets,
      serverTime: snapshot.serverTime
    }));
  }

  private sendError(
    socket: WebSocket,
    code: string,
    message: string,
    requestId?: string
  ): void {
    this.send(socket, serializeJson({
      type: "error",
      code,
      message,
      ...(requestId === undefined ? {} : { requestId })
    }));
  }

  private send(socket: WebSocket, serialized: string): void {
    if (socket.readyState !== WebSocket.OPEN) {
      return;
    }
    const window = this.windows.get(socket);
    if (socket.bufferedAmount > this.config.WS_MAX_BUFFERED_BYTES) {
      if (window !== undefined) {
        window.saturated += 1;
        if (window.saturated >= 3) {
          socket.terminate();
          this.remove(socket);
        }
      }
      return;
    }
    if (window !== undefined) {
      window.saturated = 0;
    }
    try {
      socket.send(serialized);
    } catch {
      this.remove(socket);
    }
  }

  private remove(socket: WebSocket): void {
    this.clients.delete(socket);
    this.windows.delete(socket);
  }
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}

function safeError(error: unknown): { name: string; message: string } {
  if (error instanceof Error) {
    return { name: error.name, message: error.message };
  }
  return { name: "UnknownError", message: "Unknown error" };
}
