import type {DoneStatus, ErrorCode, Hop, LastResult, ServerMessage} from './trace.js';

export type Phase = 'idle' | 'running' | DoneStatus | 'refused' | 'disconnected';

export interface TraceState {
  phase: Phase;
  host: string;
  hops: Hop[];
  elapsedMs: number;
  durationMs: number | null;
  message: string | null;
  errorCode: ErrorCode | null;
}

export function initialTraceState(): TraceState {
  return {
    phase: 'idle',
    host: '',
    hops: [],
    elapsedMs: 0,
    durationMs: null,
    message: null,
    errorCode: null,
  };
}

export function applyMessage(state: TraceState, message: ServerMessage): TraceState {
  switch (message.type) {
    case 'started':
      return {
        ...initialTraceState(),
        phase: 'running',
        host: message.host,
      };
    case 'hop':
      return state.phase === 'running'
        ? {...state, hops: [...state.hops, {ttl: message.ttl, probes: message.probes}]}
        : state;
    case 'tick':
      return state.phase === 'running' ? {...state, elapsedMs: message.elapsedMs} : state;
    case 'done':
      return {
        ...state,
        phase: message.status,
        durationMs: message.durationMs,
        message: message.status === 'failed' ? message.message ?? null : null,
      };
    case 'error':
      return state.phase === 'running'
        ? state
        : {
          ...state,
          phase: 'refused',
          message: null,
          errorCode: message.code,
        };
  }
}

export function applyLast(state: TraceState, last: LastResult | null): TraceState {
  if (state.phase !== 'idle' || last === null) {
    return state;
  }

  return {
    ...state,
    phase: last.status,
    host: last.host,
    hops: last.hops,
    durationMs: last.durationMs,
    message: last.message ?? null,
  };
}

export function applyDisconnect(state: TraceState, startPending = false): TraceState {
  return state.phase === 'running' || startPending ? {...state, phase: 'disconnected'} : state;
}
