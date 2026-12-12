// HTTP for the speech servers, through the undici bundled with the plugin.
//
// A speech server can take minutes to answer and can stream for far longer,
// so the timeout is an idle timeout: it runs out only when the server sends
// nothing for `timeoutMs`. undici's `headersTimeout` (until the headers) and
// `bodyTimeout` (between body chunks) are exactly that when both are set to
// it. Node's global `fetch` is undici too, but with 300 s defaults that would
// cut a slow server off first, so requests go through this package's own
// `request` and an `Agent` per timeout.

import { Agent, FormData, errors, request } from 'undici';
import type { Dispatcher } from 'undici';
import { createParser } from 'eventsource-parser';

export interface HttpOptions {
  /** Milliseconds the server may stay silent: before the headers, or between body chunks. */
  timeoutMs: number;
  signal?: AbortSignal;
  /** The whole `Authorization` header value, e.g. `Bearer <key>`. */
  authorization?: string;
  /** Called for every chunk of the response body, so a caller can show it is alive. */
  onProgress?: () => void;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

export type HttpErrorKind = 'unreachable' | 'timeout' | 'cancelled' | 'read';

/** A request that got no complete answer. `url` is the origin and path only. */
export class HttpError extends Error {
  readonly kind: HttpErrorKind;
  readonly url: string;

  constructor(kind: HttpErrorKind, url: string, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'HttpError';
    this.kind = kind;
    this.url = url;
  }
}

const agents = new Map<number, Agent>();

function agentFor(timeoutMs: number): Agent {
  let agent = agents.get(timeoutMs);
  if (!agent) {
    agent = new Agent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
    agents.set(timeoutMs, agent);
  }
  return agent;
}

/** The origin and path of `url`, without its query or credentials. */
export function displayUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url;
  }
}

function headersOf(raw: Record<string, string | string[] | undefined>): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(', ') : value;
  }
  return headers;
}

function failure(error: unknown, url: string, options: HttpOptions, reading: boolean): HttpError {
  const where = displayUrl(url);
  if (error instanceof HttpError) return error;
  if (options.signal?.aborted) {
    return new HttpError('cancelled', where, `${where}: cancelled`, options.signal.reason);
  }
  if (error instanceof errors.HeadersTimeoutError || error instanceof errors.BodyTimeoutError) {
    return new HttpError('timeout', where, `${where} sent nothing for ${options.timeoutMs} ms`, error);
  }
  const message = error instanceof Error ? error.message : String(error);
  if (reading) {
    return new HttpError('read', where, `reading the answer of ${where} failed (${message})`, error);
  }
  return new HttpError('unreachable', where, `could not reach ${new URL(url).origin} (${message})`, error);
}

async function send(
  url: string,
  options: HttpOptions,
  init: { method: Dispatcher.HttpMethod; body?: string | FormData; contentType?: string },
): Promise<Dispatcher.ResponseData> {
  const headers: Record<string, string> = {};
  if (init.contentType) headers['content-type'] = init.contentType;
  if (options.authorization) headers.authorization = options.authorization;
  try {
    return await request(url, {
      method: init.method,
      headers,
      body: init.body,
      signal: options.signal,
      dispatcher: agentFor(options.timeoutMs),
    });
  } catch (error) {
    throw failure(error, url, options, false);
  }
}

async function readBody(url: string, response: Dispatcher.ResponseData, options: HttpOptions): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of response.body) {
      chunks.push(chunk as Buffer);
      options.onProgress?.();
    }
  } catch (error) {
    throw failure(error, url, options, true);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

async function complete(url: string, response: Dispatcher.ResponseData, options: HttpOptions): Promise<HttpResponse> {
  const body = await readBody(url, response, options);
  return { status: response.statusCode, headers: headersOf(response.headers), body };
}

export async function postJson(url: string, body: unknown, options: HttpOptions): Promise<HttpResponse> {
  const response = await send(url, options, {
    method: 'POST',
    body: JSON.stringify(body),
    contentType: 'application/json',
  });
  return complete(url, response, options);
}

export async function getUrl(url: string, options: HttpOptions): Promise<HttpResponse> {
  return complete(url, await send(url, options, { method: 'GET' }), options);
}

export async function postMultipart(
  url: string,
  fields: Record<string, string>,
  file: { field: string; name: string; bytes: Uint8Array },
  options: HttpOptions,
): Promise<HttpResponse> {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  // A copy, so the part is backed by a plain ArrayBuffer as BlobPart requires.
  form.append(file.field, new Blob([new Uint8Array(file.bytes)]), file.name);
  return complete(url, await send(url, options, { method: 'POST', body: form }), options);
}

/**
 * POSTs JSON and parses the answer as server-sent events, calling `onEvent`
 * for each as it arrives. A non-2xx answer is returned with its body and no
 * events. An exception thrown by `onEvent` aborts the request and rejects.
 */
export async function postSse(
  url: string,
  body: unknown,
  options: HttpOptions,
  onEvent: (event: { event: string; data: string }) => void,
): Promise<{ status: number; body?: Uint8Array }> {
  const response = await send(url, options, {
    method: 'POST',
    body: JSON.stringify(body),
    contentType: 'application/json',
  });
  if (response.statusCode < 200 || response.statusCode >= 300) {
    return { status: response.statusCode, body: await readBody(url, response, options) };
  }
  let thrown: { error: unknown } | undefined;
  const parser = createParser({
    onEvent(message) {
      if (thrown) return;
      try {
        onEvent({ event: message.event ?? 'message', data: message.data });
      } catch (error) {
        thrown = { error };
      }
    },
  });
  const decoder = new TextDecoder();
  try {
    for await (const chunk of response.body) {
      options.onProgress?.();
      parser.feed(decoder.decode(chunk as Buffer, { stream: true }));
      if (thrown) break;
    }
    parser.feed(decoder.decode());
  } catch (error) {
    throw failure(error, url, options, true);
  } finally {
    if (thrown) response.body.destroy();
  }
  if (thrown) throw thrown.error;
  return { status: response.statusCode };
}
