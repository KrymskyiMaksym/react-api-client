import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { apiStream } from '../index';
import { configureApiClient } from '../config';
import { ApiError } from '../errors';
import { QueryClient, setQueryClient } from '../query';
import type {
  IHttpClient,
  StreamEvent,
  StreamRequestOptions,
  StreamStatus,
} from '../types';

type Call = { url: string; options: StreamRequestOptions };

/** Транспорт под ручным управлением: тест сам шлёт куски и ошибки. */
function makeClient() {
  const calls: Call[] = [];
  const httpClient: IHttpClient = {
    get: vi.fn(),
    request: vi.fn(),
    stream: (url, options) => {
      calls.push({ url, options });
    },
  };
  return { httpClient, calls, last: () => calls[calls.length - 1]! };
}

type Answer = { text: string };

describe('apiStream.subscribe', () => {
  let client: QueryClient;

  beforeEach(() => {
    client = new QueryClient();
    setQueryClient(client);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('отдаёт события, на финальной закрывается и пишет в кэш', () => {
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });

    const stream = apiStream<Answer | string, { id: number }>(
      ({ id }) => `/answers/${id}/stream`,
      {
        isFinal: e => e.event === 'answer',
        cacheTo: { key: p => ['answer', p.id], data: e => e.data },
      },
    );

    const events: StreamEvent<Answer | string>[] = [];
    const statuses: StreamStatus[] = [];
    const onDone = vi.fn();
    stream.subscribe(
      { id: 5 },
      {
        onEvent: e => events.push(e),
        onDone,
        onStatusChange: s => statuses.push(s),
      },
    );

    expect(last().url).toBe('/answers/5/stream');
    last().options.onOpen?.(200);
    last().options.onChunk('id: 1\nevent: step\ndata: Шукаю\n\n');
    last().options.onChunk('id: 2\nevent: answer\ndata: {"text":"ok"}\n\n');

    expect(events).toEqual([
      { id: '1', event: 'step', data: 'Шукаю' },
      { id: '2', event: 'answer', data: { text: 'ok' } },
    ]);
    expect(onDone).toHaveBeenCalledWith(events[1]);
    expect(statuses).toEqual(['connecting', 'open', 'done']);
    expect(client.getQueryData(['answer', 5])).toEqual({ text: 'ok' });
    expect(last().options.signal?.aborted).toBe(true);
  });

  it('после обрыва сети переподключается с Last-Event-ID', () => {
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });

    const stream = apiStream('/s', { isFinal: e => e.event === 'answer' });
    const statuses: StreamStatus[] = [];
    stream.subscribe(undefined, { onStatusChange: s => statuses.push(s) });

    last().options.onChunk('id: 4\ndata: x\n\n');
    last().options.onError({ status: 0 });

    expect(statuses).toContain('reconnecting');
    expect(calls).toHaveLength(1);

    vi.advanceTimersByTime(1000);

    expect(calls).toHaveLength(2);
    expect(last().options.headers).toEqual({ 'Last-Event-ID': '4' });
  });

  it('сервер закрыл поток до финала — тоже переподключение', () => {
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });

    apiStream('/s', { isFinal: e => e.event === 'answer' }).subscribe(
      undefined,
      {},
    );
    last().options.onComplete();
    vi.advanceTimersByTime(1000);

    expect(calls).toHaveLength(2);
  });

  it('без isFinal конец потока — это done', () => {
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });

    const statuses: StreamStatus[] = [];
    apiStream('/s').subscribe(undefined, {
      onStatusChange: s => statuses.push(s),
    });
    last().options.onComplete();
    vi.advanceTimersByTime(10_000);

    expect(statuses.at(-1)).toBe('done');
    expect(calls).toHaveLength(1);
  });

  it('уважает retry: сервера вместо своей паузы', () => {
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });

    apiStream('/s', { isFinal: () => false }).subscribe(undefined, {});
    last().options.onChunk('retry: 300\n\n');
    last().options.onError({ status: 503 });

    vi.advanceTimersByTime(299);
    expect(calls).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(calls).toHaveLength(2);
  });

  it('исчерпав попытки, отдаёт сетевую ошибку', () => {
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });

    const onError = vi.fn();
    const statuses: StreamStatus[] = [];
    apiStream('/s', {
      isFinal: () => false,
      maxRetries: 2,
      retryDelay: () => 10,
    }).subscribe(undefined, { onError, onStatusChange: s => statuses.push(s) });

    for (let i = 0; i < 3; i++) {
      last().options.onError({ status: 0 });
      vi.advanceTimersByTime(10);
    }

    expect(calls).toHaveLength(3);
    expect(onError).toHaveBeenCalledTimes(1);
    const error = onError.mock.calls[0]![0] as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.isNetworkError).toBe(true);
    expect(statuses.at(-1)).toBe('error');
  });

  it('событие сбрасывает счётчик попыток', () => {
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });

    const onError = vi.fn();
    apiStream('/s', {
      isFinal: () => false,
      maxRetries: 1,
      retryDelay: () => 10,
    }).subscribe(undefined, { onError });

    for (let i = 0; i < 4; i++) {
      last().options.onChunk(`id: ${i}\ndata: x\n\n`);
      last().options.onError({ status: 0 });
      vi.advanceTimersByTime(10);
    }

    expect(onError).not.toHaveBeenCalled();
    expect(calls).toHaveLength(5);
  });

  it('401 — onUnauthorized и без повторов', () => {
    const { httpClient, calls, last } = makeClient();
    const onUnauthorized = vi.fn();
    configureApiClient({ httpClient, onUnauthorized });

    const onError = vi.fn();
    apiStream('/s', { isFinal: () => false }).subscribe(undefined, { onError });
    last().options.onError({
      status: 401,
      body: '{"message":"Unauthenticated."}',
    });
    vi.advanceTimersByTime(10_000);

    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
    const error = onError.mock.calls[0]![0] as ApiError;
    expect(error.status).toBe(401);
    expect(error.message).toBe('Unauthenticated.');
  });

  it('404 не повторяется, ошибка — через responseAdapter', () => {
    const { httpClient, calls, last } = makeClient();
    const toError = vi.fn(
      (_raw: unknown, status: number) =>
        new ApiError({ message: 'custom', status }),
    );
    configureApiClient({ httpClient, responseAdapter: { toError } });

    const onError = vi.fn();
    apiStream('/s', { isFinal: () => false }).subscribe(undefined, { onError });
    last().options.onError({ status: 404, body: '{"message":"nope"}' });
    vi.advanceTimersByTime(10_000);

    expect(calls).toHaveLength(1);
    expect(toError).toHaveBeenCalledWith({ message: 'nope' }, 404);
    expect((onError.mock.calls[0]![0] as ApiError).message).toBe('custom');
  });

  it('close() останавливает поток и отменяет переподключение', () => {
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });

    const statuses: StreamStatus[] = [];
    const close = apiStream('/s', { isFinal: () => false }).subscribe(
      undefined,
      { onStatusChange: s => statuses.push(s) },
    );
    last().options.onError({ status: 0 });
    close();
    vi.advanceTimersByTime(10_000);

    expect(calls).toHaveLength(1);
    expect(statuses.at(-1)).toBe('closed');
  });

  it('без httpClient.stream — сразу понятная ошибка', () => {
    configureApiClient({ httpClient: { get: vi.fn(), request: vi.fn() } });

    const onError = vi.fn();
    apiStream('/s').subscribe(undefined, { onError });

    expect((onError.mock.calls[0]![0] as ApiError).message).toMatch(
      /httpClient\.stream/,
    );
  });

  it('куски старого соединения после переподключения игнорируются', () => {
    const { httpClient, calls } = makeClient();
    configureApiClient({ httpClient });

    const events: StreamEvent[] = [];
    apiStream('/s', { isFinal: () => false }).subscribe(undefined, {
      onEvent: e => events.push(e),
    });
    const first = calls[0]!;
    first.options.onError({ status: 0 });
    vi.advanceTimersByTime(1000);
    first.options.onChunk('data: stale\n\n');

    expect(events).toEqual([]);
  });
});

describe('apiStream idleTimeout', () => {
  beforeEach(() => {
    setQueryClient(new QueryClient());
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('тишина дольше idleTimeout — обрыв и переподключение с Last-Event-ID', () => {
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });

    apiStream('/s', {
      isFinal: () => false,
      idleTimeout: 1000,
      retryDelay: () => 10,
    }).subscribe(undefined, {});

    last().options.onOpen?.(200);
    last().options.onChunk('id: 9\ndata: x\n\n');
    vi.advanceTimersByTime(999);
    last().options.onChunk(': ping\n');
    vi.advanceTimersByTime(999);
    expect(calls).toHaveLength(1);

    vi.advanceTimersByTime(1);
    expect(calls[0]!.options.signal?.aborted).toBe(true);
    vi.advanceTimersByTime(10);
    expect(calls).toHaveLength(2);
    expect(last().options.headers).toEqual({ 'Last-Event-ID': '9' });
  });

  it('без idleTimeout тишина ничего не рвёт', () => {
    const { httpClient, calls } = makeClient();
    configureApiClient({ httpClient });

    apiStream('/s', { isFinal: () => false }).subscribe(undefined, {});
    vi.advanceTimersByTime(600_000);
    expect(calls).toHaveLength(1);
  });
});
