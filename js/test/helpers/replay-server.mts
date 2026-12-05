// A local HTTP server for tests: answers each request with the first route
// whose method and path match, and records what it received.

import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface TimedChunk {
  /** Milliseconds to wait before writing `data`. */
  delayMs: number;
  data: string | Uint8Array;
}

export interface Route {
  method: string;
  /** Exact path, or a function of the path. */
  path: string | ((path: string) => boolean);
  status?: number;
  headers?: Record<string, string>;
  /** The whole body, written at once after `delayMs`. */
  body?: string | Uint8Array;
  /** Milliseconds to wait before the status and headers. */
  delayMs?: number;
  /** Written one by one after the headers; the response ends after the last. */
  chunks?: readonly TimedChunk[];
  /** Answers only this many requests; later ones fall through to the next route. */
  times?: number;
  /** Builds the answer from the request instead. */
  handle?: (request: RecordedRequest, response: ServerResponse) => void | Promise<void>;
}

export interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
  /** Milliseconds since the server started, when the request arrived and when it was answered. */
  startedAt: number;
  endedAt?: number;
}

export interface ReplayServer {
  url: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function startReplayServer(routes: readonly Route[]): Promise<ReplayServer> {
  const requests: RecordedRequest[] = [];
  const used = new Map<Route, number>();
  const started = Date.now();
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const path = (request.url ?? '/').split('?')[0];
    const recorded: RecordedRequest = {
      method: request.method ?? 'GET',
      path,
      headers: request.headers,
      body: Buffer.concat(chunks),
      startedAt: Date.now() - started,
    };
    requests.push(recorded);
    const route = routes.find((candidate) => {
      if (candidate.method !== recorded.method) return false;
      if (typeof candidate.path === 'string' ? candidate.path !== path : !candidate.path(path)) return false;
      return candidate.times === undefined || (used.get(candidate) ?? 0) < candidate.times;
    });
    response.on('close', () => {
      recorded.endedAt = Date.now() - started;
    });
    if (!route) {
      response.writeHead(404, { 'content-type': 'text/plain' }).end(`no route for ${recorded.method} ${path}`);
      return;
    }
    used.set(route, (used.get(route) ?? 0) + 1);
    try {
      if (route.handle) {
        await route.handle(recorded, response);
        return;
      }
      if (route.delayMs) await sleep(route.delayMs);
      response.writeHead(route.status ?? 200, route.headers ?? {});
      if (route.chunks) {
        response.flushHeaders();
        for (const chunk of route.chunks) {
          await sleep(chunk.delayMs);
          if (response.destroyed) return;
          response.write(chunk.data);
        }
        response.end();
      } else {
        response.end(route.body ?? '');
      }
    } catch {
      response.destroy();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** One SSE event as a server writes it. */
export function sseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
}
