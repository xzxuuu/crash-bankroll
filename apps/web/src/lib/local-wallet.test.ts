import { describe, expect, it } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { LocalDevWalletAdapter } from "@/lib/local-wallet";

describe("LocalDevWalletAdapter", () => {
  it("signs messages with the 32-byte seed and verifies them", async () => {
    const adapter = new LocalDevWalletAdapter({ uri: "local://test" });
    await adapter.connect();
    const message = new TextEncoder().encode("local wallet signing test");
    const signature = await adapter.signMessage(message);
    const publicKey = adapter.publicKey?.toBytes();
    expect(publicKey).toBeDefined();
    expect(signature).toHaveLength(64);
    expect(ed25519.verify(signature, message, publicKey!)).toBe(true);
    await adapter.disconnect();
    expect(adapter.publicKey).toBeNull();
  });
});
