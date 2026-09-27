export interface BetScanCursor {
  readonly lastProcessedSlot: number;
  readonly lastProcessedSignature?: string;
}

export interface IncrementalScanInput<T> {
  readonly cursor?: BetScanCursor;
  readonly pageSize: number;
  readonly limit: number;
  readonly maxPages: number;
  readonly fetchPage: (before: string | undefined) => Promise<BackfillPage>;
  readonly collect: (signature: string, slot: number) => Promise<T | undefined>;
}

export interface IncrementalScanResult<T> {
  readonly items: readonly T[];
  readonly cursor: BetScanCursor;
  readonly scanned: number;
  readonly truncated: boolean;
}

export async function scanIncrementally<T>(input: IncrementalScanInput<T>): Promise<IncrementalScanResult<T>> {
  if (input.pageSize <= 0 || input.limit <= 0 || input.maxPages <= 0) {
    throw new RangeError("Incremental scan limits must be positive");
  }
  const items: T[] = [];
  const cursor = input.cursor;
  const boundarySignature = cursor?.lastProcessedSignature;
  let before: string | undefined;
  let scanned = 0;
  let pages = 0;
  let truncated = false;
  let newest: BetScanCursor | undefined = cursor;

  while (scanned < input.limit && pages < input.maxPages) {
    const page = await input.fetchPage(before);
    pages += 1;
    if (page.signatures.length === 0) {
      return { items, cursor: newest ?? { lastProcessedSlot: 0 }, scanned, truncated };
    }
    for (const entry of page.signatures) {
      if (boundarySignature !== undefined && entry.signature === boundarySignature) {
        return { items, cursor: newest ?? { lastProcessedSlot: 0 }, scanned, truncated };
      }
      scanned += 1;
      if (cursor === undefined || entry.slot >= cursor.lastProcessedSlot) {
        if (newest === undefined || entry.slot > newest.lastProcessedSlot) {
          newest = { lastProcessedSlot: entry.slot, lastProcessedSignature: entry.signature };
        }
        if (entry.err !== null && entry.err !== undefined) {
          continue;
        }
        const collected = await input.collect(entry.signature, entry.slot);
        if (collected !== undefined) {
          items.push(collected);
        }
      }
      if (scanned >= input.limit) {
        truncated = true;
        return { items, cursor: newest ?? { lastProcessedSlot: 0 }, scanned, truncated };
      }
    }
    if (page.signatures.length < input.pageSize) {
      return { items, cursor: newest ?? { lastProcessedSlot: 0 }, scanned, truncated };
    }
    before = page.lastSignature ?? page.signatures.at(-1)?.signature;
    if (before === undefined) {
      return { items, cursor: newest ?? { lastProcessedSlot: 0 }, scanned, truncated };
    }
  }
  return { items, cursor: newest ?? { lastProcessedSlot: 0 }, scanned, truncated };
}

export interface BackfillPage {
  readonly signatures: readonly { readonly signature: string; readonly slot: number; readonly err: unknown }[];
  readonly lastSignature?: string;
}

export interface BackfillScanResult<T> {
  readonly items: readonly T[];
  readonly scanned: number;
  readonly pages: number;
  readonly truncated: boolean;
  readonly stoppedBy: "round-start" | "exhausted" | "limit";
}

export async function scanBackfillPages<T>(input: {
  readonly fetchPage: (before: string | undefined) => Promise<BackfillPage>;
  readonly keep: (signature: string, slot: number, failed: boolean) => boolean;
  readonly collect: (signature: string, slot: number) => Promise<T | undefined>;
  readonly startSlot?: number;
  readonly limit: number;
  readonly maxPages: number;
  readonly pageSize: number;
}): Promise<BackfillScanResult<T>> {
  if (input.limit <= 0 || input.maxPages <= 0 || input.pageSize <= 0) {
    throw new RangeError("Backfill limits must be positive");
  }
  const items: T[] = [];
  let before: string | undefined;
  let scanned = 0;
  let pages = 0;
  let truncated = false;
  let stoppedBy: BackfillScanResult<T>["stoppedBy"] = "exhausted";

  while (scanned < input.limit && pages < input.maxPages) {
    const page = await input.fetchPage(before);
    pages += 1;
    if (page.signatures.length === 0) {
      stoppedBy = "exhausted";
      return { items, scanned, pages, truncated, stoppedBy };
    }
    for (const entry of page.signatures) {
      if (input.startSlot !== undefined && entry.slot < input.startSlot) {
        stoppedBy = "round-start";
        return { items, scanned, pages, truncated, stoppedBy };
      }
      if (scanned >= input.limit) {
        truncated = true;
        stoppedBy = "limit";
        return { items, scanned, pages, truncated, stoppedBy };
      }
      scanned += 1;
      if (!input.keep(entry.signature, entry.slot, entry.err !== null && entry.err !== undefined)) {
        continue;
      }
      const item = await input.collect(entry.signature, entry.slot);
      if (item !== undefined) {
        items.push(item);
      }
    }
    const last = page.lastSignature ?? page.signatures.at(-1)?.signature;
    if (last === undefined || last === before) {
      stoppedBy = "exhausted";
      return { items, scanned, pages, truncated, stoppedBy };
    }
    before = last;
  }

  truncated = scanned >= input.limit;
  stoppedBy = truncated ? "limit" : "exhausted";
  return { items, scanned, pages, truncated, stoppedBy };
}
