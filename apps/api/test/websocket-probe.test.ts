import { describe, expect, it } from "vitest";

import { deriveWebsocketUrl, probeWebsocket } from "../src/websocket-probe.js";

describe("websocket endpoint derivation", () => {
  it("shifts an explicit http port by one, matching the web3.js convention", () => {
    expect(deriveWebsocketUrl("http://127.0.0.1:9910")).toBe("ws://127.0.0.1:9911");
  });

  it("keeps the default port when the endpoint omits one", () => {
    expect(deriveWebsocketUrl("https://api.devnet.solana.com")).toBe(
      "wss://api.devnet.solana.com"
    );
  });

  it("preserves a path and upgrades https to wss", () => {
    expect(deriveWebsocketUrl("https://rpc.example.com:443/websocket")).toBe(
      "wss://rpc.example.com:444/websocket"
    );
  });

  it("rejects endpoints it cannot parse", () => {
    expect(() => deriveWebsocketUrl("not-a-url")).toThrow(/validate/);
  });
});

describe("websocket reachability", () => {
  it("reports an unreachable endpoint instead of hanging", async () => {
    const reachable = await probeWebsocket("ws://127.0.0.1:1", 500);
    expect(reachable).toBe(false);
  });
});
