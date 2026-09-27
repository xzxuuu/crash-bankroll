export interface WebSocketLocation {
  readonly protocol: string;
  readonly host: string;
}

const DEFAULT_API_URL = "http://localhost:8080";

export function deriveWebSocketUrl(
  apiUrl: string | undefined,
  location?: WebSocketLocation
): string {
  const fallback = location === undefined
    ? DEFAULT_API_URL
    : `${location.protocol}//${location.host}`;
  const source = apiUrl?.trim() || fallback;

  try {
    const parsed = new URL(source);
    const protocol = parsed.protocol === "https:" || parsed.protocol === "wss:"
      ? "wss:"
      : parsed.protocol === "http:" || parsed.protocol === "ws:"
        ? "ws:"
        : parsed.protocol;
    const path = parsed.pathname.replace(/\/+$/, "");
    const websocketPath = path === "/ws" || path.endsWith("/ws") ? path : `${path}/ws`;
    return `${protocol}//${parsed.host}${websocketPath}${parsed.search}${parsed.hash}`;
  } catch {
    try {
      const parsed = new URL(fallback);
      const protocol = parsed.protocol === "https:" || parsed.protocol === "wss:"
        ? "wss:"
        : "ws:";
      return `${protocol}//${parsed.host}/ws`;
    } catch {
      return "ws://localhost:8080/ws";
    }
  }
}
