"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  BankrollState,
  CashoutAcceptedMessage,
  CashoutRequest,
  ErrorMessage,
  LiveBet,
  RoundState,
  ServerMessage,
  TickState
} from "@crash/shared";
import { env } from "@/lib/env";
import { isTickTransitionValid, parseServerMessage } from "@/lib/socket-messages";
import { deriveWebSocketUrl } from "@/lib/ws-url";

export type SocketConnectionState = "offline" | "connecting" | "connected" | "reconnecting" | "error";

export interface CrashSocketState {
  readonly connection: SocketConnectionState;
  readonly round: RoundState | null;
  readonly tick: TickState | null;
  readonly bets: readonly LiveBet[];
  readonly bankroll: BankrollState | null;
  readonly error: string | null;
  readonly requestErrors: readonly ErrorMessage[];
  readonly cashoutAccepted: readonly CashoutAcceptedMessage[];
  readonly lastMessageAt: number | null;
  readonly reconnectAttempt: number;
}

export interface CrashSocketControls {
  readonly state: CrashSocketState;
  readonly sendCashoutRequest: (request: CashoutRequest) => boolean;
  readonly retry: () => void;
}

const MAX_RECONNECT_ATTEMPTS = 8;
const MAX_RECONNECT_DELAY_MS = 15_000;
const PING_INTERVAL_MS = 10_000;
const WATCHDOG_TIMEOUT_MS = 25_000;
const STABLE_MESSAGE_MS = 2_000;
const MAX_RECENT_EVENTS = 20;

function reconnectDelay(attempt: number): number {
  const exponential = Math.min(MAX_RECONNECT_DELAY_MS, 750 * 2 ** Math.max(0, attempt - 1));
  return Math.round(exponential * (0.85 + Math.random() * 0.3));
}

function mergeBet(existing: readonly LiveBet[], incoming: LiveBet): readonly LiveBet[] {
  const withoutIncoming = existing.filter((bet) => bet.id !== incoming.id);
  return [incoming, ...withoutIncoming].slice(0, 60);
}

function appendEvent<T>(events: readonly T[], event: T): readonly T[] {
  return [...events, event].slice(-MAX_RECENT_EVENTS);
}

function detachSocket(socket: WebSocket): void {
  socket.onopen = null;
  socket.onmessage = null;
  socket.onerror = null;
  socket.onclose = null;
  if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
    socket.close();
  }
}

export function useCrashSocket(): CrashSocketControls {
  const socketRef = useRef<WebSocket | null>(null);
  const connectRef = useRef<() => void>(() => undefined);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const reconnectAttemptRef = useRef(0);
  const stableSinceRef = useRef<number | null>(null);
  const lastMessageAtRef = useRef<number | null>(null);
  const roundIdRef = useRef<number | null>(null);
  const lastElapsedRef = useRef<number | null>(null);
  const pendingTickRef = useRef<TickState | null>(null);
  const tickFrameRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const [state, setState] = useState<CrashSocketState>({
    connection: "offline",
    round: null,
    tick: null,
    bets: [],
    bankroll: null,
    error: null,
    requestErrors: [],
    cashoutAccepted: [],
    lastMessageAt: null,
    reconnectAttempt: 0
  });

  useEffect(() => {
    mountedRef.current = true;
    let disposed = false;
    let pingNonce = 0;

    const markMessageActivity = (): void => {
      const now = Date.now();
      lastMessageAtRef.current = now;
      if (stableSinceRef.current === null) {
        stableSinceRef.current = now;
      } else if (now - stableSinceRef.current >= STABLE_MESSAGE_MS && reconnectAttemptRef.current > 0) {
        reconnectAttemptRef.current = 0;
        setState((current) => ({ ...current, reconnectAttempt: 0 }));
      }
    };

    const updateRound = (round: RoundState, bankroll: BankrollState | null, recentBets: readonly LiveBet[] | null): void => {
      const changedRound = roundIdRef.current !== null && roundIdRef.current !== round.roundId;
      roundIdRef.current = round.roundId;
      lastElapsedRef.current = null;
      pendingTickRef.current = null;
      setState((current) => ({
        ...current,
        round,
        tick: null,
        bets: changedRound ? [] : recentBets ?? current.bets,
        bankroll: bankroll ?? current.bankroll,
        requestErrors: changedRound ? [] : current.requestErrors,
        cashoutAccepted: changedRound ? [] : current.cashoutAccepted,
        lastMessageAt: Date.now()
      }));
    };

    const queueTick = (tick: TickState): void => {
      if (!isTickTransitionValid(roundIdRef.current, lastElapsedRef.current, tick)) {
        return;
      }
      roundIdRef.current ??= tick.roundId;
      lastElapsedRef.current = tick.elapsedMs;
      pendingTickRef.current = tick;
      if (tickFrameRef.current !== null) {
        return;
      }
      tickFrameRef.current = requestAnimationFrame(() => {
        tickFrameRef.current = null;
        const pending = pendingTickRef.current;
        pendingTickRef.current = null;
        if (pending === null || disposed) {
          return;
        }
        setState((current) => ({ ...current, tick: pending, lastMessageAt: Date.now() }));
      });
    };

    const applyMessage = (message: ServerMessage): void => {
      if (!mountedRef.current) {
        return;
      }
      markMessageActivity();
      switch (message.type) {
        case "hello":
          updateRound(message.round, message.bankroll, message.recentBets);
          setState((current) => ({ ...current, error: null }));
          break;
        case "round":
          updateRound(message.round, null, null);
          break;
        case "tick":
          queueTick(message.tick);
          break;
        case "bet":
          setState((current) => ({ ...current, bets: mergeBet(current.bets, message.bet) }));
          break;
        case "bankroll":
          setState((current) => ({ ...current, bankroll: message.bankroll }));
          break;
        case "cashout_accepted":
          setState((current) => ({ ...current, cashoutAccepted: appendEvent(current.cashoutAccepted, message) }));
          break;
        case "error":
          setState((current) => message.requestId === undefined
            ? { ...current, error: message.message }
            : { ...current, requestErrors: appendEvent(current.requestErrors, message) });
          break;
        case "pong":
          break;
      }
    };

    const scheduleReconnect = (): void => {
      if (disposed) {
        return;
      }
      if (reconnectAttemptRef.current >= MAX_RECONNECT_ATTEMPTS) {
        setState((current) => ({
          ...current,
          connection: "error",
          error: "Live feed unavailable after several reconnect attempts."
        }));
        return;
      }
      reconnectAttemptRef.current += 1;
      const attempt = reconnectAttemptRef.current;
      setState((current) => ({ ...current, connection: "reconnecting", reconnectAttempt: attempt }));
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null;
        connect();
      }, reconnectDelay(attempt));
    };

    const connect = (): void => {
      if (disposed) {
        return;
      }
      const previous = socketRef.current;
      if (previous !== null) {
        detachSocket(previous);
        socketRef.current = null;
      }
      const url = deriveWebSocketUrl(env.apiUrl, typeof window === "undefined" ? undefined : window.location);
      setState((current) => ({
        ...current,
        connection: reconnectAttemptRef.current === 0 ? "connecting" : "reconnecting"
      }));
      let socket: WebSocket;
      try {
        socket = new WebSocket(url);
      } catch {
        scheduleReconnect();
        return;
      }
      socketRef.current = socket;
      socket.onopen = () => {
        if (disposed) {
          detachSocket(socket);
          return;
        }
        lastMessageAtRef.current = Date.now();
        stableSinceRef.current = null;
        setState((current) => ({ ...current, connection: "connected", error: null }));
        socket.send(JSON.stringify({ type: "subscribe" }));
      };
      socket.onmessage = (event: MessageEvent<string>) => {
        try {
          const parsed: unknown = JSON.parse(event.data);
          const message = parseServerMessage(parsed);
          if (message !== null) {
            applyMessage(message);
          } else {
            setState((current) => ({ ...current, error: "Received an invalid live-feed message." }));
          }
        } catch {
          setState((current) => ({ ...current, error: "Received an invalid live-feed message." }));
        }
      };
      socket.onerror = () => {
        if (!disposed) {
          setState((current) => ({ ...current, error: "Live feed connection error." }));
        }
      };
      socket.onclose = () => {
        if (socketRef.current === socket) {
          socketRef.current = null;
        }
        if (!disposed) {
          scheduleReconnect();
        }
      };
    };

    connectRef.current = connect;
    connect();

    pingTimerRef.current = setInterval(() => {
      const socket = socketRef.current;
      if (socket === null) {
        return;
      }
      const now = Date.now();
      if (lastMessageAtRef.current !== null && now - lastMessageAtRef.current > WATCHDOG_TIMEOUT_MS) {
        detachSocket(socket);
        socketRef.current = null;
        scheduleReconnect();
        return;
      }
      if (socket.readyState === WebSocket.OPEN) {
        pingNonce += 1;
        try {
          socket.send(JSON.stringify({ type: "ping", nonce: pingNonce }));
        } catch {
          detachSocket(socket);
          socketRef.current = null;
          scheduleReconnect();
        }
      }
    }, PING_INTERVAL_MS);

    return () => {
      disposed = true;
      mountedRef.current = false;
      connectRef.current = () => undefined;
      if (reconnectTimerRef.current !== null) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (pingTimerRef.current !== null) {
        clearInterval(pingTimerRef.current);
        pingTimerRef.current = null;
      }
      if (tickFrameRef.current !== null) {
        cancelAnimationFrame(tickFrameRef.current);
        tickFrameRef.current = null;
      }
      pendingTickRef.current = null;
      const socket = socketRef.current;
      socketRef.current = null;
      if (socket !== null) {
        detachSocket(socket);
      }
    };
  }, []);

  const sendCashoutRequest = useCallback((request: CashoutRequest): boolean => {
    const socket = socketRef.current;
    if (socket === null || socket.readyState !== WebSocket.OPEN) {
      const transportError: ErrorMessage = {
        type: "error",
        code: "transport_offline",
        message: "Live feed is offline; cashout request was not sent.",
        requestId: request.requestId
      };
      setState((current) => ({ ...current, requestErrors: appendEvent(current.requestErrors, transportError) }));
      return false;
    }
    try {
      socket.send(JSON.stringify(request));
      return true;
    } catch {
      const transportError: ErrorMessage = {
        type: "error",
        code: "transport_failed",
        message: "Cashout request could not be sent.",
        requestId: request.requestId
      };
      setState((current) => ({ ...current, requestErrors: appendEvent(current.requestErrors, transportError) }));
      return false;
    }
  }, []);

  const retry = useCallback((): void => {
    reconnectAttemptRef.current = 0;
    stableSinceRef.current = null;
    lastMessageAtRef.current = null;
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    const socket = socketRef.current;
    if (socket !== null) {
      detachSocket(socket);
      socketRef.current = null;
    }
    setState((current) => ({ ...current, connection: "connecting", error: null, requestErrors: [], cashoutAccepted: [], reconnectAttempt: 0 }));
    connectRef.current();
  }, []);

  return { state, sendCashoutRequest, retry };
}
