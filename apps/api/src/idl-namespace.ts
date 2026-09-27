const normalizeIdlName = (value: string): string => value.replace(/[^a-z0-9]/gi, "").toLowerCase();

export function resolveNamespaceEntry<T>(
  namespace: Readonly<Record<string, T>>,
  name: string
): T | undefined {
  const direct = namespace[name];
  if (direct !== undefined) {
    return direct;
  }
  const target = normalizeIdlName(name);
  for (const [key, value] of Object.entries(namespace)) {
    if (normalizeIdlName(key) === target) {
      return value;
    }
  }
  return undefined;
}
