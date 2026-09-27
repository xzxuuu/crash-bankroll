import { ed25519 } from "@noble/curves/ed25519.js";
import {
  cashoutRequestSigningMessage,
  MAX_MULTIPLIER,
  type CashoutRequest,
  type ClientMessage
} from "@crash/shared";
import { z } from "zod";

const base58Schema = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]+$/);
const playerSchema = base58Schema.min(32).max(44);
const signatureSchema = base58Schema.min(80).max(90);
const nonceSchema = z.string().min(8).max(128).regex(/^[A-Za-z0-9_-]+$/);
const roundIdSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const queryRoundIdSchema = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const multiplierSchema = z.number().int().min(100).max(MAX_MULTIPLIER);
const issuedAtSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const requestIdSchema = z.string().min(1).max(128);

const subscribeSchema = z.object({
  type: z.literal("subscribe"),
  requestId: requestIdSchema.optional()
}).strict();

const pingSchema = z.object({
  type: z.literal("ping"),
  nonce: roundIdSchema,
  requestId: requestIdSchema.optional()
}).strict();

const cashoutSchema = z.object({
  type: z.literal("cashout_request"),
  roundId: roundIdSchema,
  player: playerSchema,
  multiplier: multiplierSchema,
  issuedAt: issuedAtSchema,
  nonce: nonceSchema,
  signature: signatureSchema,
  requestId: requestIdSchema
}).strict();

export const clientMessageSchema = z.union([
  subscribeSchema,
  pingSchema,
  cashoutSchema
]);

export const betsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  roundId: queryRoundIdSchema.optional()
});

export const withdrawalQuerySchema = z.object({
  player: z.string().min(32).max(64)
});

export const verifyBodySchema = z.object({
  roundId: roundIdSchema,
  serverSeedHex: z.string().regex(/^[0-9a-fA-F]{64}$/),
  clientSeedHex: z.string().regex(/^[0-9a-fA-F]{64}$/),
  commitmentHex: z.string().regex(/^[0-9a-fA-F]{64}$/).optional(),
  houseEdgeBps: z.number().int().min(1).max(2_000).optional()
});

export const mockBetBodySchema = z.object({
  roundId: roundIdSchema.optional(),
  player: playerSchema,
  amountLamports: z.union([
    z.string().regex(/^\d+$/),
    z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
  ])
}).strict();

export type MockBetBody = z.infer<typeof mockBetBodySchema>;

export interface ParsedClientMessage {
  readonly message: ClientMessage;
  readonly requestId?: string;
}

export interface ParseFailure {
  readonly ok: false;
  readonly requestId?: string;
  readonly message: string;
}

export interface ParseSuccess {
  readonly ok: true;
  readonly value: ParsedClientMessage;
}

export type ClientParseResult = ParseSuccess | ParseFailure;

export function parseClientMessage(raw: unknown): ClientParseResult {
  const requestId = extractRequestId(raw);
  const result = clientMessageSchema.safeParse(raw);
  if (!result.success) {
    return {
      ok: false,
      ...(requestId === undefined ? {} : { requestId }),
      message: "Invalid client message"
    };
  }
  const parsed = result.data;
  const message: ClientMessage = parsed.type === "cashout_request"
    ? parsed
    : parsed.type === "ping"
      ? { type: "ping", nonce: parsed.nonce }
      : { type: "subscribe" };
  return {
    ok: true,
    value: {
      message,
      ...(requestId === undefined ? {} : { requestId })
    }
  };
}

export function extractRequestId(raw: unknown): string | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const value = raw.requestId;
  return typeof value === "string" && value.length <= 128 ? value : undefined;
}

export function parseMockBetBody(raw: unknown): z.infer<typeof mockBetBodySchema> {
  return mockBetBodySchema.parse(raw);
}

export function parseBetsQuery(raw: unknown): z.infer<typeof betsQuerySchema> {
  return betsQuerySchema.parse(raw);
}

export function parseWithdrawalQuery(
  raw: unknown
): z.infer<typeof withdrawalQuerySchema> {
  return withdrawalQuerySchema.parse(raw);
}

export function parseVerifyBody(raw: unknown): z.infer<typeof verifyBodySchema> {
  return verifyBodySchema.parse(raw);
}

export function verifyCashoutSignature(
  request: CashoutRequest,
  now: number,
  maxAgeMs: number,
  clockSkewMs: number
): boolean {
  try {
    if (
      !Number.isSafeInteger(request.issuedAt) ||
      request.issuedAt < now - maxAgeMs ||
      request.issuedAt > now + clockSkewMs
    ) {
      return false;
    }
    const publicKey = decodeBase58(request.player);
    const signature = decodeBase58(request.signature);
    if (
      publicKey === undefined ||
      signature === undefined ||
      publicKey.length !== 32 ||
      signature.length !== 64
    ) {
      return false;
    }
    const message = new TextEncoder().encode(
      cashoutRequestSigningMessage({
        roundId: request.roundId,
        player: request.player,
        multiplier: request.multiplier,
        issuedAt: request.issuedAt,
        nonce: request.nonce
      })
    );
    return ed25519.verify(signature, message, publicKey);
  } catch {
    return false;
  }
}

export function decodeBase58(value: string): Uint8Array | undefined {
  if (value.length === 0) {
    return undefined;
  }
  let numeric = 0n;
  let leadingZeros = 0;
  for (const character of value) {
    const digit = BASE58_ALPHABET.indexOf(character);
    if (digit < 0) {
      return undefined;
    }
    if (numeric === 0n && digit === 0) {
      leadingZeros += 1;
    }
    numeric = numeric * 58n + BigInt(digit);
  }
  let hex = numeric === 0n ? "" : numeric.toString(16);
  if (hex.length % 2 === 1) {
    hex = `0${hex}`;
  }
  const bytes = new Uint8Array(leadingZeros + hex.length / 2);
  for (let index = 0; index < hex.length; index += 2) {
    bytes[leadingZeros + index / 2] = Number.parseInt(hex.slice(index, index + 2), 16);
  }
  return encodeBase58(bytes) === value ? bytes : undefined;
}

export function encodeBase58(value: Uint8Array): string {
  if (value.length === 0) {
    return "";
  }
  let numeric = 0n;
  for (const byte of value) {
    numeric = numeric * 256n + BigInt(byte);
  }
  let output = "";
  for (const byte of value) {
    if (byte !== 0) {
      break;
    }
    output += "1";
  }
  if (numeric === 0n) {
    return output;
  }
  const digits: string[] = [];
  while (numeric > 0n) {
    const remainder = Number(numeric % 58n);
    digits.push(BASE58_ALPHABET[remainder]!);
    numeric /= 58n;
  }
  return output + digits.reverse().join("");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
