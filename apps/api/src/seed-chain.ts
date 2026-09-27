import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { bytesToHex, equalBytes, hexToBytes } from "@crash/shared";

import type { SeedChainLike, SeedChainProgress } from "./types.js";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export interface SeedChainOptions {
  readonly depth: number;
  readonly terminalSeed?: Uint8Array;
  readonly batchSize?: number;
  readonly onProgress?: (progress: SeedChainProgress) => void | Promise<void>;
  readonly yieldControl?: () => Promise<void>;
}

export class SeedChainExhaustedError extends Error {
  public readonly requestedIndex: number;
  public readonly depth: number;

  public constructor(requestedIndex: number, depth: number) {
    super(`Seed chain exhausted at index ${requestedIndex}; configured depth is ${depth}`);
    this.name = "SeedChainExhaustedError";
    this.requestedIndex = requestedIndex;
    this.depth = depth;
  }
}

export class SeedChain implements SeedChainLike {
  public readonly depth: number;
  public readonly terminalSeed: Uint8Array;
  private readonly seeds: Uint8Array;

  private constructor(depth: number, seeds: Uint8Array, terminalSeed: Uint8Array) {
    this.depth = depth;
    this.seeds = seeds;
    this.terminalSeed = terminalSeed;
  }

  public static async generate(options: SeedChainOptions): Promise<SeedChain> {
    const depth = options.depth;
    if (!Number.isSafeInteger(depth) || depth <= 0) {
      throw new RangeError("Seed chain depth must be a positive safe integer");
    }
    const byteLength = depth * 32;
    if (!Number.isSafeInteger(byteLength)) {
      throw new RangeError("Seed chain depth is too large");
    }

    const terminalSeed = options.terminalSeed
      ? Uint8Array.from(options.terminalSeed)
      : new Uint8Array(randomBytes(32));
    if (terminalSeed.length !== 32) {
      throw new RangeError("terminalSeed must contain 32 bytes");
    }

    const seeds = new Uint8Array(byteLength);
    const batchSize = options.batchSize ?? 2_048;
    if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
      throw new RangeError("batchSize must be a positive safe integer");
    }
    const yieldControl = options.yieldControl ?? yieldToEventLoop;
    const hasher = createHash("sha256");
    let current: Uint8Array<ArrayBufferLike> = terminalSeed;
    seeds.set(terminalSeed, (depth - 1) * 32);
    let completed = 0;

    for (let index = depth - 2; index >= 0; index -= 1) {
      const next = sha256WithBase(current, hasher);
      const offset = index * 32;
      seeds.set(next, offset);
      current = next;
      completed += 1;

      if (completed % batchSize === 0 || index === 0) {
        if (options.onProgress !== undefined) {
          const final = index === 0;
          await options.onProgress({
            completed: final ? depth : completed,
            total: depth,
            ratio: final ? 1 : completed / depth
          });
        }
        await yieldControl();
      }
    }

    if (depth === 1 && options.onProgress !== undefined) {
      await options.onProgress({ completed: 1, total: 1, ratio: 1 });
      await yieldControl();
    }

    return new SeedChain(depth, seeds, terminalSeed);
  }

  public get(index: number): Uint8Array {
    if (!Number.isSafeInteger(index) || index < 0) {
      throw new RangeError("Seed chain index must be a non-negative safe integer");
    }
    if (index >= this.depth) {
      throw new SeedChainExhaustedError(index, this.depth);
    }
    const offset = index * 32;
    return this.seeds.subarray(offset, offset + 32);
  }

  public copy(index: number): Uint8Array {
    return Uint8Array.from(this.get(index));
  }

  public commitment(index: number): Promise<Uint8Array> {
    return Promise.resolve(sha256(this.get(index)));
  }

  public seedHex(index: number): string {
    return bytesToHex(this.get(index));
  }

  public verifyLink(index: number): boolean {
    if (index < 0 || index >= this.depth) {
      return false;
    }
    const actual = this.get(index);
    if (index === this.depth - 1) {
      return equalBytes(actual, this.terminalSeed);
    }
    const digest = sha256(this.get(index + 1));
    return equalBytes(actual, digest);
  }
}

export async function readTerminalSeed(path: string): Promise<Uint8Array> {
  const absolutePath = isAbsolute(path) ? path : resolve(PROJECT_ROOT, path);
  const contents = await readFile(absolutePath);
  if (contents.length === 32) {
    return Uint8Array.from(contents);
  }
  const text = contents.toString("utf8").trim();
  if (!/^[0-9a-fA-F]{64}$/.test(text)) {
    throw new Error("SEED_TERMINAL_PATH must contain 32 bytes or 64 hexadecimal characters");
  }
  return hexToBytes(text);
}

export async function createSmallSeedChain(
  depth = 4,
  terminalSeed?: Uint8Array
): Promise<SeedChain> {
  return SeedChain.generate({
    depth,
    terminalSeed,
    batchSize: Math.max(1, Math.min(depth, 16)),
    yieldControl: async () => Promise.resolve()
  });
}

function sha256WithBase(value: Uint8Array, base: ReturnType<typeof createHash>): Uint8Array {
  return new Uint8Array(base.copy().update(value).digest());
}

function sha256(value: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(value).digest());
}

async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolvePromise) => {
    setImmediate(resolvePromise);
  });
}
