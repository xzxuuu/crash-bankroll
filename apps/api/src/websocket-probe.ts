const URL_PATTERN = /^[^:]+:\/\/([^:[]+|\[[^\]]+\])(:\d+)?(.*)$/i;

export function deriveWebsocketUrl(rpcUrl: string): string {
  const matches = rpcUrl.match(URL_PATTERN);
  if (matches === null) {
    throw new Error(`Failed to validate RPC endpoint URL \`${rpcUrl}\``);
  }
  const [, host, portWithColon, rest] = matches;
  const protocol = rpcUrl.startsWith("https:") ? "wss:" : "ws:";
  const startPort = portWithColon === undefined ? undefined : Number(portWithColon.slice(1));
  const websocketPort = startPort === undefined ? "" : `:${startPort + 1}`;
  return `${protocol}//${host ?? ""}${websocketPort}${rest ?? ""}`;
}

export async function probeWebsocket(url: string, timeoutMs = 2_000): Promise<boolean> {
  if (typeof WebSocket !== "function") {
    return false;
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (reachable: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // the socket may already be closing
      }
      resolve(reachable);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    const socket = new WebSocket(url);
    socket.addEventListener("open", () => finish(true));
    socket.addEventListener("error", () => finish(false));
    socket.addEventListener("close", () => finish(false));
  });
}
