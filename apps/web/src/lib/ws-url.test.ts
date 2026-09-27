import { describe, expect, it } from "vitest";
import { deriveWebSocketUrl } from "@/lib/ws-url";

describe("deriveWebSocketUrl", () => {
  it("converts an HTTP API URL to the websocket endpoint", () => {
    expect(deriveWebSocketUrl("http://localhost:8080")).toBe("ws://localhost:8080/ws");
    expect(deriveWebSocketUrl("https://api.example.test/v1")).toBe("wss://api.example.test/v1/ws");
  });

  it("preserves an existing websocket path and query", () => {
    expect(deriveWebSocketUrl("wss://api.example.test/ws?token=abc")).toBe("wss://api.example.test/ws?token=abc");
  });

  it("uses a browser location when no API URL is supplied", () => {
    expect(deriveWebSocketUrl(undefined, { protocol: "https:", host: "app.example.test" })).toBe("wss://app.example.test/ws");
  });

  it("falls back safely for an invalid URL", () => {
     expect(deriveWebSocketUrl("not a url", { protocol: "http:", host: "localhost:3000" })).toBe("ws://localhost:3000/ws");
     expect(deriveWebSocketUrl("not a url", { protocol: "https:", host: "app.example.test" })).toBe("wss://app.example.test/ws");
  });
});
