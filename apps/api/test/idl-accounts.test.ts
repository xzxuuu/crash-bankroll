import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

interface IdlInstruction {
  readonly name: string;
  readonly accounts: readonly { readonly name: string }[];
}

const idlPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../programs/crash-bankroll/idl/crash_bankroll.json"
);

const idl = JSON.parse(readFileSync(idlPath, "utf8")) as {
  readonly instructions: readonly IdlInstruction[];
};

const toCamelCase = (value: string): string =>
  value.replace(/_([a-z0-9])/g, (_, character: string) => character.toUpperCase());

const clientAccountNames = (instruction: string): string[] => {
  const found = idl.instructions.find((candidate) => candidate.name === instruction);
  if (found === undefined) {
    throw new Error(`Instruction ${instruction} is missing from the committed IDL`);
  }
  return found.accounts.map((account) => toCamelCase(account.name));
};

describe("committed IDL account layout", () => {
  it("keeps lifecycle account names the relayer sends", () => {
    expect(clientAccountNames("commit_game_round")).toEqual([
      "authority",
      "housePool",
      "round",
      "systemProgram"
    ]);
    expect(clientAccountNames("start_round")).toEqual([
      "authority",
      "housePool",
      "round",
      "roundTiming",
      "systemProgram",
      "clock"
    ]);
    expect(clientAccountNames("mark_crashed")).toEqual(["authority", "housePool", "round"]);
    expect(clientAccountNames("finalize_round")).toEqual([
      "authority",
      "housePool",
      "round",
      "previousRound"
    ]);
    expect(clientAccountNames("initialize_round_timing")).toEqual([
      "authority",
      "housePool",
      "round",
      "roundTiming",
      "systemProgram",
      "clock"
    ]);
  });

  it("keeps the cashout account list including the timing account", () => {
    expect(clientAccountNames("settle_cashout")).toEqual([
      "housePool",
      "round",
      "roundTiming",
      "player",
      "userBet",
      "bankrollVault",
      "systemProgram",
      "rent",
      "clock",
      "instructionSysvar"
    ]);
  });

  it("keeps the authority-only operational instructions minimal", () => {
    expect(clientAccountNames("set_unbonding_period")).toEqual(["authority", "housePool"]);
    expect(clientAccountNames("set_pause")).toEqual(["authority", "housePool"]);
    expect(clientAccountNames("claim_withdrawal")).toEqual([
      "housePool",
      "player",
      "withdrawalRequest",
      "bankrollVault",
      "systemProgram",
      "rent"
    ]);
  });

  it("keeps the pool initialization accounts the operator passes", () => {
    expect(clientAccountNames("initialize_house_pool")).toEqual([
      "authority",
      "program",
      "programData",
      "housePool",
      "bankrollVault",
      "lpMint",
      "systemProgram",
      "tokenProgram",
      "rent"
    ]);
  });
});
