import { useEffect, useRef, useState } from 'react';
import { getToken, type LogEntry, type Run, type RunResult } from './api';

export type RealtimeEvent =
  | { type: 'hello' }
  | { type: 'run.updated'; run: Run }
  | { type: 'result.updated'; runId: string; result: RunResult }
  | { type: 'log'; runId: string; entry: LogEntry };

type Listener = (e: RealtimeEvent) => void;
const listeners = new Set<Listener>();
const statusListeners = new Set<(connected: boolean) => void>();
let socket: WebSocket | null = null;
let connected = false;
let retry = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

function setConnected(v: boolean) {
  connected = v;
  statusListeners.forEach((l) => l(v));
}

function connect() {
  const token = getToken();
  if (!token || socket) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws?access_token=${encodeURIComponent(token)}`);
  socket = ws;
  ws.onopen = () => { retry = 0; setConnected(true); };
  ws.onmessage = (msg) => {
    try {
      const event = JSON.parse(String(msg.data)) as RealtimeEvent;
      listeners.forEach((l) => l(event));
    } catch { /* ignore malformed frames */ }
  };
  ws.onclose = () => {
    socket = null;
    setConnected(false);
    if (listeners.size && getToken()) timer = setTimeout(connect, Math.min(1000 * 2 ** retry++, 15_000));
  };
}

export function disconnectRealtime(): void {
  clearTimeout(timer);
  socket?.close();
  socket = null;
}

/** Subscribe to live platform events for the lifetime of a component. */
export function useRealtime(handler: Listener): void {
  const ref = useRef(handler);
  useEffect(() => { ref.current = handler; });
  useEffect(() => {
    const l: Listener = (e) => ref.current(e);
    listeners.add(l);
    connect();
    return () => { listeners.delete(l); };
  }, []);
}

export function useRealtimeStatus(): boolean {
  const [state, setState] = useState(connected);
  useEffect(() => {
    statusListeners.add(setState);
    connect();
    return () => { statusListeners.delete(setState); };
  }, []);
  return state;
}
