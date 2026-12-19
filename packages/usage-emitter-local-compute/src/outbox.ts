import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ComputeRow } from './mapper';

/**
 * Single-process append-only journal. Acknowledgment advances only after every
 * row was inserted or dedupe-skipped. Crashes/rejections replay the same IDs.
 */
export class Outbox {
  private readonly journal: string;
  private readonly cursor: string;

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.journal = join(directory, 'observations.jsonl');
    this.cursor = join(directory, 'ack.json');
  }

  append(row: ComputeRow): void {
    const fd = openSync(this.journal, 'a', 0o600);
    try {
      appendFileSync(fd, `${JSON.stringify(row)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  read(): { rows: ComputeRow[]; end: number } {
    const offset: unknown = existsSync(this.cursor) ? JSON.parse(readFileSync(this.cursor, 'utf8')) : 0;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('Invalid outbox acknowledgment');
    }
    if (!existsSync(this.journal)) return { rows: [], end: offset };
    const fd = openSync(this.journal, 'r');
    const buffer = Buffer.alloc(1024 * 1024);
    let length: number;
    try {
      length = readSync(fd, buffer, 0, buffer.length, offset);
    } finally {
      closeSync(fd);
    }
    const rows: ComputeRow[] = [];
    let end = offset;
    let start = 0;
    for (let i = 0; i < length && rows.length < 500; i++) {
      if (buffer[i] !== 10) continue;
      rows.push(JSON.parse(buffer.subarray(start, i).toString('utf8')) as ComputeRow);
      end = offset + i + 1;
      start = i + 1;
    }
    if (length > 0 && rows.length === 0) throw new Error('Incomplete or oversized outbox record');
    return { rows, end };
  }

  acknowledge(end: number): void {
    const temporary = `${this.cursor}.next`;
    writeFileSync(temporary, JSON.stringify(end), { mode: 0o600, flush: true });
    renameSync(temporary, this.cursor);
  }
}

export interface TokenProvider {
  getToken(): Promise<string>;
  invalidate(): void;
}

/** Never echo response bodies, tokens or thrown transport errors into logs. */
export async function kernelRequest(
  kernelUrl: string, tokens: TokenProvider, path: string, method: string, body: unknown,
): Promise<Response> {
  async function send() {
    return fetch(`${kernelUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await tokens.getToken()}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
      redirect: 'error',
    });
  }
  let response = await send();
  if (response.status === 401) {
    await response.body?.cancel();
    tokens.invalidate();
    response = await send();
  }
  if (!response.ok) throw new Error(`Kernel request failed (${response.status})`);
  return response;
}

export async function flushOutbox(outbox: Outbox, kernelUrl: string, tokens: TokenProvider): Promise<number> {
  const { rows, end } = outbox.read();
  if (!rows.length) return 0;
  const response = await kernelRequest(kernelUrl, tokens, '/usage/api/incurred', 'POST', rows);
  const result = await response.json();
  if (!Array.isArray(result.rejected) || result.rejected.length !== 0
    || !Number.isSafeInteger(result.inserted) || result.inserted < 0
    || !Number.isSafeInteger(result.skipped) || result.skipped < 0
    || result.inserted + result.skipped !== rows.length) {
    throw new Error('Ingest did not acknowledge the complete batch');
  }
  outbox.acknowledge(end);
  return rows.length;
}
