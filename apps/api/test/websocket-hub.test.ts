import { describe, expect, it, vi } from "vitest";

import { WebSocketHub } from "../src/websocket.js";

// A socket that records its handlers, so the hub's own wiring can be driven without a server.
// Only what the hub touches is implemented; anything else it calls is a bug in this file and
// fails loudly rather than passing quietly.
class FakeSocket {
  public readonly handlers = new Map<string, (payload?: unknown) => void>();
  public sent: string[] = [];
  public closed = false;

  public on(event: string, handler: (payload?: unknown) => void): this {
    this.handlers.set(event, handler);
    return this;
  }

  public send(payload: string): void {
    this.sent.push(payload);
  }

  public close(): void {
    this.closed = true;
  }

  public emit(event: string, payload?: unknown): void {
    const handler = this.handlers.get(event);
    if (handler === undefined) {
      throw new Error(`no handler for ${event}`);
    }
    handler(payload);
  }
}

const build = (): { hub: WebSocketHub; warnings: string[]; sockets: FakeSocket[] } => {
  const warnings: string[] = [];
  const sockets: FakeSocket[] = [];
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (payload: unknown, message?: string): void => {
      warnings.push(`${message ?? ""} ${JSON.stringify(payload)}`);
    },
    error: vi.fn()
  };
  const engine = {
    subscribe: () => (): void => undefined
  };
  const hub = new WebSocketHub(
    engine as unknown as ConstructorParameters<typeof WebSocketHub>[0],
    {} as ConstructorParameters<typeof WebSocketHub>[1],
    logger
  );
  return { hub, warnings, sockets };
};

describe("websocket hub connections", () => {
  it("says so when a socket errors, instead of dropping it like a close", () => {
    // An error is not a close. It means the connection broke in a way the socket reports
    // separately, and removing the client without a word makes it look as though they navigated
    // away, which is the kind of thing nobody can then reproduce.
    const { hub, warnings } = build();
    const socket = new FakeSocket();
    hub.add(socket as unknown as Parameters<typeof hub.add>[0]);
    socket.emit("error", new Error("connection reset by peer"));
    expect(warnings.some((warning) => /errored/i.test(warning))).toBe(true);
    expect(warnings.some((warning) => /connection reset by peer/.test(warning))).toBe(true);
  });

  it("does not claim a socket failed when it merely closes", () => {
    // Closing is the ordinary case and is not worth a warning, otherwise a normal disconnect
    // drowns the one error that mattered.
    const { hub, warnings } = build();
    const socket = new FakeSocket();
    hub.add(socket as unknown as Parameters<typeof hub.add>[0]);
    socket.emit("close");
    expect(warnings.some((warning) => /errored/i.test(warning))).toBe(false);
  });
});
