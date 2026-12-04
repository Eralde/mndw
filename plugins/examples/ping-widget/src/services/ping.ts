import type {BackendClient} from '@mndw/sdk';

export interface Host {
  ip: string;
  name?: string;
}

export interface HostStats {
  ip: string;
  name?: string;
  lastMs: number;
  avgMs: number;
  medianMs: number;
  minMs: number;
  maxMs: number;
  lossPercent: number;
  sampleCount: number;
  updatedAt: string;
}

export interface HostUpdateBody {
  action: 'add' | 'update' | 'remove';
  ip: string;
  name?: string;
}

interface Envelope<T> {
  success: boolean;
  data?: T;
  error?: string;
  message?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function dataArray<T>(payload: unknown): T[] {
  if (!isRecord(payload)) {
    throw new Error('Backend returned an invalid envelope');
  }

  if (payload.success === false) {
    const message = typeof payload.message === 'string'
      ? payload.message
      : typeof payload.error === 'string'
      ? payload.error
      : 'Backend request failed';

    throw new Error(message);
  }

  if (payload.success !== true) {
    throw new Error('Backend returned an invalid envelope');
  }

  return Array.isArray(payload.data) ? payload.data as T[] : [];
}

export async function fetchStats(backend: BackendClient, signal?: AbortSignal): Promise<HostStats[]> {
  return dataArray<HostStats>(await backend.call<Envelope<HostStats[]>>('stats', {as: 'json', signal}));
}

export async function fetchHosts(backend: BackendClient): Promise<Host[]> {
  return dataArray<Host>(await backend.call<Envelope<Host[]>>('hosts', {as: 'json'}));
}

export async function updateHosts(backend: BackendClient, body: HostUpdateBody): Promise<Host[]> {
  return dataArray<Host>(await backend.call<Envelope<Host[]>>('hostsUpdate', {as: 'json', body: {...body}}));
}
