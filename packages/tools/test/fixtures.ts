import { crc32 } from 'node:zlib';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { LocalStorageDriver } from '@agent-studio/agent-runtime';
import type { UsageInput } from '@agent-studio/contracts';
import { InMemoryIdempotencyStore, type ToolCallContext, type ToolCallRecorder } from '../src';

export function tmpStorage() {
  return new LocalStorageDriver(mkdtempSync(path.join(os.tmpdir(), 'tools-')));
}

export async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.from(c as Buffer));
  return Buffer.concat(chunks);
}

export type RecordedEvent = { type: keyof ToolCallRecorder; data: Record<string, unknown> };

export function recordingRecorder(events: RecordedEvent[]): ToolCallRecorder {
  const push = (type: keyof ToolCallRecorder) => (data: object) => {
    events.push({ type, data: data as Record<string, unknown> });
  };
  return {
    rejected: push('rejected'),
    started: push('started'),
    succeeded: push('succeeded'),
    failed: push('failed'),
  };
}

/** 构造网关上下文；默认允许全部预置工具、预算充足。 */
export function makeCtx(over: Partial<ToolCallContext> = {}) {
  const events: RecordedEvent[] = [];
  const usage: { usage: UsageInput; key: string }[] = [];
  const ctx: ToolCallContext = {
    runId: 'run-1',
    nodeId: 'node-1',
    userId: 'user-1',
    allowedToolIds: new Set([
      'file.generate',
      'image.generate',
      'platform.query',
      'test.slow',
      'test.echo',
    ]),
    signal: new AbortController().signal,
    isToolEnabled: async () => true,
    isUserActive: async () => true,
    budget: {
      canSpend: async () => true,
      recordUsage: async (u, key) => {
        usage.push({ usage: u, key });
      },
    },
    recorder: recordingRecorder(events),
    idempotency: new InMemoryIdempotencyStore(),
    ...over,
  };
  return { ctx, events, usage };
}

/** 真实图片样本（R1-03 正例）：8x8 JPEG 由 macOS sips 编码；WebP 为公开的 1x1 最小样本（有损 / 无损 / VP8X+Alpha）。 */
export const SAMPLE_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAACKADAAQAAAABAAAACAAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgACAAIAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8AKKKKAP/Z',
  'base64',
);
export const SAMPLE_WEBP = {
  lossy: Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64'),
  lossless: Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64'),
  alpha: Buffer.from(
    'UklGRkoAAABXRUJQVlA4WAoAAAAQAAAAAAAAAAAAQUxQSAwAAAARBxAR/Q9ERP8DAABWUDggGAAAABQBAJ0BKgEAAQAAAP4AAA3AAP7mtQAAAA==',
    'base64',
  ),
};

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}

/** 构造 CRC 正确的 PNG，IDAT 内容可控（用于“结构合法但无有效图像数据”的反例）。 */
export function craftPng(width: number, height: number, idat: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 供应商按 b64_json 返回固定字节。 */
export function b64Fetch(data: Buffer): typeof fetch {
  return (async () =>
    Response.json({ data: [{ b64_json: data.toString('base64') }] })) as typeof fetch;
}
