import postgres from "postgres";

export const DEFAULT_ENGINE_LEASE_KEY = 7_319_245_311;

export interface EngineLease {
  readonly release: () => Promise<void>;
  // Whether the lock is still held by this process right now. A lease is a claim on a
  // database session, and a session can be replaced by the driver after a restart, a
  // dropped connection or an idle timeout. When that happens the lock is gone, silently,
  // and the instance that lost it is still running and still settling rounds.
  readonly isHeld: () => Promise<boolean>;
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
    // The lock lives on the session, so the session must not be reaped for idleness. The
    // engine can sit for a full round between writes, and a connection closed underneath
    // an advisory lock hands the lease to whoever asks next. 30s is the keepalive probe.
    keep_alive: 30,
    prepare: false
  });
  let released = false;

  // pg_locks stores a bigint advisory key as classid = key >> 32, objid = the low word, and
  // objsubid = 1, and a lock is only ours while it is on our own backend. Comparing the
  // three is how a reconnected instance discovers that the lock it thought it held is now
  // somebody else's problem.
  const heldByThisSession = async (): Promise<boolean> => {
    const rows = await sql<{ readonly held: boolean }[]>`
      select exists (
        select 1
        from pg_locks
        where locktype = 'advisory'
          and classid = ${(input.leaseKey / 2 ** 32) | 0}
          and objid = ${(input.leaseKey >>> 0) | 0}
          and objsubid = 1
          and pid = pg_backend_pid()
      ) as held
    `;
    return rows[0]?.held === true;
  };

  const acquire = async (): Promise<boolean> => {
    const rows = await sql<{ readonly acquired: boolean }[]>`
      select pg_try_advisory_lock(${input.leaseKey}::bigint) as acquired
    `;
    return rows[0]?.acquired === true;
  };

  let held: boolean;
  try {
    held = await acquire();
  } catch (error) {
    await sql.end({ timeout: 5 }).catch(() => undefined);
    throw error;
  }
  if (!held) {
    await sql.end({ timeout: 5 }).catch(() => undefined);
    return undefined;
  }
  return {
    isHeld: async (): Promise<boolean> => {
      if (released) {
        return false;
      }
      try {
        return await heldByThisSession();
      } catch {
        return false;
      }
    },
    release: async () => {
      if (released) {
        return;
      }
      released = true;
      try {
        // Unlocking is best effort. If the session is already gone the lock is gone with
        // it, and failing to release would stop a clean shutdown from completing.
        await sql`select pg_advisory_unlock(${input.leaseKey}::bigint)`;
      } catch {
        // nothing to unlock on a session that no longer exists
      } finally {
        await sql.end({ timeout: 5 }).catch(() => undefined);
      }
    }
  };
}
