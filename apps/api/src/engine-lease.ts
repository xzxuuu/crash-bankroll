import postgres from "postgres";

export const DEFAULT_ENGINE_LEASE_KEY = 7_319_245_311;

export interface EngineLease {
  readonly release: () => Promise<void>;
}

export class EngineLeaseUnavailableError extends Error {
  public constructor() {
    super(
      "Another crash engine instance holds the database lease; start this instance with ENGINE_LEASE_ENABLED=false to run without it"
    );
    this.name = "EngineLeaseUnavailableError";
  }
}

export async function tryAcquireEngineLease(input: {
  readonly connectionString: string;
  readonly leaseKey: number;
}): Promise<EngineLease | undefined> {
  const sql = postgres(input.connectionString, {
    max: 1,
    connect_timeout: 5,
    prepare: false
  });
  let held = false;
  try {
    const rows = await sql<{ readonly acquired: boolean }[]>`
      select pg_try_advisory_lock(${input.leaseKey}::bigint) as acquired
    `;
    held = rows[0]?.acquired === true;
  } catch (error) {
    await sql.end({ timeout: 5 }).catch(() => undefined);
    throw error;
  }
  if (!held) {
    await sql.end({ timeout: 5 }).catch(() => undefined);
    return undefined;
  }
  let released = false;
  return {
    release: async () => {
      if (released) {
        return;
      }
      released = true;
      try {
        await sql`select pg_advisory_unlock(${input.leaseKey}::bigint)`;
      } finally {
        await sql.end({ timeout: 5 }).catch(() => undefined);
      }
    }
  };
}
