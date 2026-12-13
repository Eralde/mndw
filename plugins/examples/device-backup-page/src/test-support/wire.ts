import {readFileSync} from 'node:fs';
import type {CronFields, Preview, Status} from '../model/api';
import {decodePreview, decodeStatus} from '../model/decode';

// The answers the Go handlers produce, recorded by backend/internal/httpapi/wire_golden_test.go.
const GOLDEN_DIR = 'backend/testdata/wire';

export interface Answer {
  status: number;
  body: Record<string, unknown>;
}

export function golden<T = unknown>(name: string): T {
  return JSON.parse(readFileSync(`${GOLDEN_DIR}/${name}.golden.json`, 'utf8')) as T;
}

/** One recorded answer as the `Response` the route gives. */
export function responseOf(answer: Answer): Response {
  return new Response(JSON.stringify(answer.body), {status: answer.status,
    headers: {'content-type': 'application/json'}});
}

const previews = golden<Record<string, Record<string, unknown>>>('previews');

/** The recorded preview answers by cron text. */
export const PREVIEW_CRONS: readonly string[] = Object.keys(previews);

export function previewBody(cron: string): Record<string, unknown> {
  const body = previews[cron];

  if (body === undefined) {
    throw new Error(`no recorded preview for "${cron}"`);
  }

  return body;
}

export function previewOf(cron: string): Preview {
  return decodePreview(previewBody(cron));
}

export function fieldsOf(cron: string): CronFields {
  const preview = previewOf(cron);

  if (!preview.ok) {
    throw new Error(`"${cron}" is not a valid cron text`);
  }

  return preview.fields;
}

export function statusOf(name: string, change?: (body: Record<string, any>) => void): Status {
  const answer = golden<Answer>(name);
  const body = structuredClone(answer.body);

  change?.(body);

  return decodeStatus(body);
}

export function statusBody(name: string, change?: (body: Record<string, any>) => void): Record<string, unknown> {
  const body = structuredClone(golden<Answer>(name).body);

  change?.(body);

  return body;
}
