export function serializeJson(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) =>
    typeof item === "bigint" ? item.toString() : item
  );
}

export function parseJson(value: string): unknown {
  return JSON.parse(value) as unknown;
}
