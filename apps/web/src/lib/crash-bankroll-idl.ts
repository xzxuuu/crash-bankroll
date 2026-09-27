import type { Idl } from "@coral-xyz/anchor";
import generatedIdl from "../../../../programs/crash-bankroll/idl/crash_bankroll.json";

export const CRASH_BANKROLL_PROGRAM_ID: string = generatedIdl.address;

export const crashBankrollIdl = generatedIdl as unknown as Idl;

export type CrashBankrollIdl = Idl;
