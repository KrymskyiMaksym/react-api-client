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

/**
 * Стабильность соединения мерится performance.now(); под jsdom фейковые
 * таймеры его не подменяют — привязываем к поддельному Date.now().
 */
function fakeMonotonicClock(): void {
  vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
}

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
    vi.restoreAllMocks();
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

  it('без isFinal закрытие сервером — переподключение, как у EventSource', () => {
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });

    const statuses: StreamStatus[] = [];
    apiStream('/s').subscribe(undefined, {
      onStatusChange: s => statuses.push(s),
    });
    last().options.onChunk('id: 1\ndata: a\n\n');
    last().options.onComplete();
    vi.advanceTimersByTime(1000);

    expect(statuses).toContain('reconnecting');
    expect(calls).toHaveLength(2);
    expect(last().options.headers).toEqual({ 'Last-Event-ID': '1' });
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

  it('401 — onUnauthorized и без повторов', async () => {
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
    await Promise.resolve();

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
    vi.restoreAllMocks();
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

describe('apiStream: исправления после ревью', () => {
  beforeEach(() => {
    setQueryClient(new QueryClient());
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('обрыв посреди события: Last-Event-ID — последнего ДОЧИТАННОГО события', () => {
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });

    apiStream('/s', {
      isFinal: e => e.event === 'answer',
      retryDelay: () => 10,
    }).subscribe(undefined, {});
    last().options.onChunk('id: 4\ndata: a\n\n');
    // Событие 5 пришло без завершающей пустой строки.
    last().options.onChunk('id: 5\nevent: answer\ndata: {"x":1}\n');
    last().options.onError({ status: 0 });
    vi.advanceTimersByTime(10);

    expect(last().options.headers).toEqual({ 'Last-Event-ID': '4' });
  });

  it('недочитанное событие старого соединения не склеивается с новым', () => {
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });

    const events: StreamEvent[] = [];
    apiStream('/s', { isFinal: () => false, retryDelay: () => 10 }).subscribe(
      undefined,
      { onEvent: e => events.push(e) },
    );
    last().options.onChunk('id: 1\ndata: a\n\ndata: broken');
    last().options.onError({ status: 0 });
    vi.advanceTimersByTime(10);
    last().options.onChunk('data: b\n\n');

    expect(events.map(e => e.data)).toEqual(['a', 'b']);
    // id наследуется и после переподключения.
    expect(events[1]?.id).toBe('1');
  });

  it('пустой id: сбрасывает — Last-Event-ID не шлётся', () => {
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });

    apiStream('/s', { isFinal: () => false, retryDelay: () => 10 }).subscribe(
      undefined,
      {},
    );
    last().options.onChunk('id: 3\ndata: a\n\nid:\ndata: b\n\n');
    last().options.onError({ status: 0 });
    vi.advanceTimersByTime(10);

    expect(last().options.headers).toEqual({});
  });

  it('close() внутри onEvent — финал не обрабатывается', () => {
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });

    const client = new QueryClient();
    setQueryClient(client);
    const onDone = vi.fn();
    const statuses: StreamStatus[] = [];
    let close = (): void => {};
    close = apiStream('/s', {
      isFinal: e => e.event === 'answer',
      cacheTo: { key: () => ['k'], data: e => e.data },
    }).subscribe(undefined, {
      onEvent: () => close(),
      onDone,
      onStatusChange: s => statuses.push(s),
    });
    last().options.onChunk('event: answer\ndata: 1\n\n');

    expect(onDone).not.toHaveBeenCalled();
    expect(client.getQueryData(['k'])).toBeUndefined();
    expect(statuses.at(-1)).toBe('closed');
  });

  it('исключение в onEvent не ломает поток', () => {
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });
    const reportError = vi.fn();
    vi.stubGlobal('reportError', reportError);

    const onDone = vi.fn();
    apiStream('/s', { isFinal: e => e.event === 'answer' }).subscribe(
      undefined,
      {
        onEvent: () => {
          throw new Error('boom');
        },
        onDone,
      },
    );
    last().options.onChunk('data: a\n\nevent: answer\ndata: b\n\n');

    expect(reportError).toHaveBeenCalledTimes(2);
    expect(onDone).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('исключение в cacheTo не мешает done и onDone', () => {
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });
    vi.stubGlobal('reportError', vi.fn());

    const onDone = vi.fn();
    const statuses: StreamStatus[] = [];
    apiStream('/s', {
      isFinal: () => true,
      cacheTo: {
        key: () => {
          throw new Error('bad key');
        },
        data: e => e.data,
      },
    }).subscribe(undefined, { onDone, onStatusChange: s => statuses.push(s) });
    last().options.onChunk('data: a\n\n');

    expect(statuses.at(-1)).toBe('done');
    expect(onDone).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('синхронный throw транспорта — ошибка, а не вечный reconnecting', () => {
    const onError = vi.fn();
    configureApiClient({
      httpClient: {
        get: vi.fn(),
        request: vi.fn(),
        stream: () => {
          throw new TypeError('Invalid header value');
        },
      },
    });

    apiStream('/s').subscribe(undefined, { onError });

    expect((onError.mock.calls[0]![0] as ApiError).message).toBe(
      'Invalid header value',
    );
  });

  it('204 без isFinal — конец без переподключений', () => {
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });

    const statuses: StreamStatus[] = [];
    apiStream('/s').subscribe(undefined, {
      onStatusChange: s => statuses.push(s),
    });
    last().options.onOpen?.(204, null);
    last().options.onComplete();
    vi.advanceTimersByTime(60_000);

    expect(calls).toHaveLength(1);
    expect(statuses.at(-1)).toBe('done');
  });

  it('204 до финального события (isFinal) — ошибка без повторов', () => {
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });

    const onError = vi.fn();
    const onDone = vi.fn();
    apiStream('/s', { isFinal: () => false }).subscribe(undefined, {
      onError,
      onDone,
    });
    last().options.onOpen?.(204, null);
    last().options.onComplete();
    vi.advanceTimersByTime(60_000);

    expect(calls).toHaveLength(1);
    expect(onDone).not.toHaveBeenCalled();
    expect((onError.mock.calls[0]![0] as ApiError).status).toBe(204);
  });

  it('200 с JSON вместо потока — ошибка без повторов', () => {
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });

    const onError = vi.fn();
    apiStream('/s', { isFinal: () => false }).subscribe(undefined, { onError });
    last().options.onOpen?.(200, 'application/json');
    vi.advanceTimersByTime(60_000);

    expect(calls).toHaveLength(1);
    expect((onError.mock.calls[0]![0] as ApiError).message).toMatch(
      /text\/event-stream/,
    );
    expect(last().options.signal?.aborted).toBe(true);
  });

  it('params строкового endpoint уходят в транспорт как query', () => {
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });

    apiStream<unknown, { orderId: number }>('/orders/events').subscribe(
      { orderId: 5 },
      {},
    );

    expect(last().url).toBe('/orders/events');
    expect(last().options.params).toEqual({ orderId: 5 });
  });

  it('отклонённый onUnauthorized не становится необработанной ошибкой', async () => {
    const { httpClient, last } = makeClient();
    const reportError = vi.fn();
    vi.stubGlobal('reportError', reportError);
    configureApiClient({
      httpClient,
      onUnauthorized: () => Promise.reject(new Error('refresh failed')),
    });

    apiStream('/s').subscribe(undefined, {});
    last().options.onError({ status: 401 });
    for (let i = 0; i < 10; i++) await Promise.resolve();

    expect(reportError).toHaveBeenCalledWith(new Error('refresh failed'));
    vi.unstubAllGlobals();
  });

  it('idleTimeout работает и до ответа сервера', () => {
    const { httpClient, calls } = makeClient();
    configureApiClient({ httpClient });

    apiStream('/s', {
      isFinal: () => false,
      idleTimeout: 1000,
      retryDelay: () => 10,
    }).subscribe(undefined, {});
    vi.advanceTimersByTime(1010);

    expect(calls).toHaveLength(2);
  });

  it('функция endpoint: params в путь, в query не дублируются', () => {
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });

    apiStream<unknown, { id: number }>(({ id }) => `/m/${id}/stream`).subscribe(
      { id: 5 },
      {},
    );

    expect(last().url).toBe('/m/5/stream');
    expect(last().options.params).toBeUndefined();
  });

  it('повтор одного и того же события не сбрасывает счётчик попыток', () => {
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });

    const onError = vi.fn();
    apiStream('/s', {
      isFinal: () => false,
      maxRetries: 2,
      retryDelay: () => 10,
    }).subscribe(undefined, { onError });

    for (let i = 0; i < 3; i++) {
      last().options.onChunk('id: 7\ndata: same\n\n');
      last().options.onError({ status: 503 });
      vi.advanceTimersByTime(10);
    }

    expect(calls).toHaveLength(3);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('isFinal бросает — событие не финальное, поток живёт', () => {
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });
    const reportError = vi.fn();
    vi.stubGlobal('reportError', reportError);

    const events: StreamEvent[] = [];
    const onDone = vi.fn();
    apiStream<{ type: string } | string>('/s', {
      isFinal: e => (e.data as { type: string }).type.startsWith('done'),
    }).subscribe(undefined, { onEvent: e => events.push(e), onDone });
    last().options.onChunk('data: {"x":1}\n\ndata: {"type":"done"}\n\n');

    expect(reportError).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(2);
    expect(onDone).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('retryDelay бросает — стандартная пауза, а не вечный reconnecting', () => {
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });
    vi.stubGlobal('reportError', vi.fn());

    apiStream('/s', {
      isFinal: () => false,
      retryDelay: () => {
        throw new Error('bad');
      },
    }).subscribe(undefined, {});
    last().options.onError({ status: 0 });
    vi.advanceTimersByTime(1000);

    expect(calls).toHaveLength(2);
    vi.unstubAllGlobals();
  });

  it('хвостовой \\r дочитывается при закрытии соединения', () => {
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });

    const onDone = vi.fn();
    apiStream('/s', { isFinal: e => e.event === 'answer' }).subscribe(
      undefined,
      { onDone },
    );
    last().options.onChunk('event: answer\rdata: ok\r\r');
    expect(onDone).not.toHaveBeenCalled();
    last().options.onComplete();

    expect(onDone).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
  });

  it('одинаковый id у разных событий — все доходят (повторы не режутся)', () => {
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });

    const events: StreamEvent[] = [];
    apiStream('/s').subscribe(undefined, { onEvent: e => events.push(e) });
    last().options.onChunk(
      'id: 42\ndata: a\n\nid: 42\ndata: b\n\nid: 42\ndata: c\n\n',
    );

    expect(events.map(e => e.data)).toEqual(['a', 'b', 'c']);
  });

  it('событие с новым id после переподключения сбрасывает счётчик попыток', () => {
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });

    const onError = vi.fn();
    apiStream('/s', {
      isFinal: () => false,
      maxRetries: 1,
      retryDelay: () => 10,
    }).subscribe(undefined, { onError });

    for (let i = 1; i <= 4; i++) {
      last().options.onChunk(`id: ${i}\ndata: x\n\n`);
      last().options.onError({ status: 503 });
      vi.advanceTimersByTime(10);
    }

    expect(onError).not.toHaveBeenCalled();
    expect(calls).toHaveLength(5);
  });

  it('responseAdapter.toError бросает — поток всё равно переподключается', () => {
    const { httpClient, calls, last } = makeClient();
    vi.stubGlobal('reportError', vi.fn());
    configureApiClient({
      httpClient,
      responseAdapter: {
        toError: (raw: unknown) => {
          throw new TypeError(`no message in ${String(raw)}`);
        },
      },
    });

    const statuses: StreamStatus[] = [];
    apiStream('/s', { isFinal: () => false, retryDelay: () => 10 }).subscribe(
      undefined,
      { onStatusChange: s => statuses.push(s) },
    );
    last().options.onError({ status: 503 });
    vi.advanceTimersByTime(10);

    expect(statuses).toContain('reconnecting');
    expect(calls).toHaveLength(2);
    vi.unstubAllGlobals();
  });

  it('транспорт без onOpen — статус open с первого куска, и после переподключения', () => {
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });

    const statuses: StreamStatus[] = [];
    const onOpen = vi.fn();
    apiStream('/s', { isFinal: () => false, retryDelay: () => 10 }).subscribe(
      undefined,
      { onStatusChange: s => statuses.push(s), onOpen },
    );
    last().options.onChunk('data: a\n\n');
    last().options.onError({ status: 0 });
    vi.advanceTimersByTime(10);
    last().options.onChunk('data: b\n\n');

    expect(statuses).toEqual(['connecting', 'open', 'reconnecting', 'open']);
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('функция endpoint без params вызывается', () => {
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });

    apiStream(() => '/feed/stream').subscribe(undefined, {});

    expect(last().url).toBe('/feed/stream');
  });

  it('конфиг сброшен, пока поток ждёт переподключения — ошибка, а не вечный reconnecting', async () => {
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });
    const config = await import('../config');

    const onError = vi.fn();
    const statuses: StreamStatus[] = [];
    apiStream('/s', { isFinal: () => false, retryDelay: () => 10 }).subscribe(
      undefined,
      { onError, onStatusChange: s => statuses.push(s) },
    );
    last().options.onError({ status: 0 });
    const spy = vi.spyOn(config, 'getConfig').mockImplementation(() => {
      throw new Error('API client is not configured.');
    });
    vi.advanceTimersByTime(10);
    spy.mockRestore();

    expect(statuses.at(-1)).toBe('error');
    expect((onError.mock.calls[0]![0] as ApiError).message).toMatch(
      /not configured/,
    );
  });

  it('события без своего id после переподключения — прогресс', () => {
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });

    const onError = vi.fn();
    apiStream('/s', {
      isFinal: () => false,
      maxRetries: 1,
      retryDelay: () => 10,
    }).subscribe(undefined, { onError });

    last().options.onChunk('id: 7\nevent: step\ndata: s\n\n');
    for (let i = 0; i < 4; i++) {
      last().options.onError({ status: 0 });
      vi.advanceTimersByTime(10);
      // Токены без id после возобновления с Last-Event-ID: 7.
      last().options.onChunk('event: token\ndata: t\n\n');
    }

    expect(onError).not.toHaveBeenCalled();
    expect(calls).toHaveLength(5);
  });

  it('точный повтор не прогресс, но следующие события того же соединения — да', () => {
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });

    const onError = vi.fn();
    apiStream('/s', {
      isFinal: () => false,
      maxRetries: 1,
      retryDelay: () => 10,
    }).subscribe(undefined, { onError });

    // Постоянный id на каждом событии (id беседы).
    last().options.onChunk('id: c1\ndata: a\n\n');
    for (let i = 0; i < 3; i++) {
      last().options.onError({ status: 0 });
      vi.advanceTimersByTime(10);
      last().options.onChunk('id: c1\ndata: a\n\nid: c1\ndata: b\n\n');
    }

    expect(onError).not.toHaveBeenCalled();
    expect(calls).toHaveLength(4);
  });

  it('ошибка колбэка в React Native — через ErrorUtils, без падения из таймера', () => {
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });
    const rnReport = vi.fn();
    vi.stubGlobal('reportError', undefined);
    vi.stubGlobal('ErrorUtils', { reportError: rnReport });

    apiStream('/s').subscribe(undefined, {
      onEvent: () => {
        throw new Error('boom');
      },
    });
    last().options.onChunk('data: a\n\n');
    expect(() => vi.runOnlyPendingTimers()).not.toThrow();

    expect(rnReport).toHaveBeenCalledWith(new Error('boom'));
    vi.unstubAllGlobals();
  });

  it('без reportError и ErrorUtils — console.error, без исключений', () => {
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });
    vi.stubGlobal('reportError', undefined);
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});

    apiStream('/s').subscribe(undefined, {
      onEvent: () => {
        throw new Error('boom');
      },
    });
    last().options.onChunk('data: a\n\n');
    expect(() => vi.runOnlyPendingTimers()).not.toThrow();

    expect(consoleError).toHaveBeenCalledWith(new Error('boom'));
    consoleError.mockRestore();
    vi.unstubAllGlobals();
  });

  it('тихая лента: сервер закрывает соединение после 10 с пингов — живёт сколько угодно', () => {
    fakeMonotonicClock();
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });

    const onError = vi.fn();
    apiStream('/feed', { retryDelay: () => 10 }).subscribe(undefined, {
      onError,
    });

    for (let i = 0; i < 8; i++) {
      last().options.onOpen?.(200, 'text/event-stream');
      last().options.onChunk(': ping\n');
      vi.advanceTimersByTime(10_000);
      last().options.onComplete();
      vi.advanceTimersByTime(10);
    }

    expect(onError).not.toHaveBeenCalled();
    expect(calls).toHaveLength(9);
  });

  it('сервер закрывает соединение сразу после открытия — это неудачи, maxRetries работает', () => {
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });

    const onError = vi.fn();
    apiStream('/feed', { maxRetries: 2, retryDelay: () => 10 }).subscribe(
      undefined,
      { onError },
    );

    for (let i = 0; i < 3; i++) {
      last().options.onOpen?.(200, 'text/event-stream');
      last().options.onComplete();
      vi.advanceTimersByTime(10);
    }

    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('withCredentials уходит в транспорт', () => {
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });

    apiStream('/s', { withCredentials: true }).subscribe(undefined, {});

    expect(last().options.withCredentials).toBe(true);
  });

  it('тихий обрыв по idleTimeout после долгого соединения — счётчик сбрасывается', () => {
    fakeMonotonicClock();
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });

    const onError = vi.fn();
    apiStream('/feed', { idleTimeout: 30_000, retryDelay: () => 10 }).subscribe(
      undefined,
      { onError },
    );

    for (let i = 0; i < 8; i++) {
      last().options.onOpen?.(200, 'text/event-stream');
      // Пинги 20 с, потом тишина — сеть молча умерла.
      for (let t = 0; t < 2; t++) {
        vi.advanceTimersByTime(10_000);
        last().options.onChunk(': ping\n');
      }
      vi.advanceTimersByTime(30_000);
      vi.advanceTimersByTime(10);
    }

    expect(onError).not.toHaveBeenCalled();
    expect(calls).toHaveLength(9);
  });

  it('isFinal: долгие соединения без событий не сбрасывают счётчик — ошибка, а не вечность', () => {
    fakeMonotonicClock();
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });

    const onError = vi.fn();
    apiStream('/answer', {
      isFinal: e => e.event === 'answer',
      maxRetries: 2,
      retryDelay: () => 10,
    }).subscribe(undefined, { onError });

    for (let i = 0; i < 3; i++) {
      last().options.onOpen?.(200, 'text/event-stream');
      last().options.onChunk(': ping\n');
      vi.advanceTimersByTime(60_000);
      last().options.onComplete();
      vi.advanceTimersByTime(10);
    }

    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('соединение: заголовки и тишина до idleTimeout — не «стабильное», maxRetries работает', () => {
    fakeMonotonicClock();
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });

    const onError = vi.fn();
    apiStream('/feed', {
      idleTimeout: 30_000,
      maxRetries: 2,
      retryDelay: () => 10,
    }).subscribe(undefined, { onError });

    for (let i = 0; i < 3; i++) {
      last().options.onOpen?.(200, 'text/event-stream');
      vi.advanceTimersByTime(30_000);
      vi.advanceTimersByTime(10);
    }

    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('тихая лента без пингов, прокси рвёт сетевой ошибкой после минуты — живёт', () => {
    fakeMonotonicClock();
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });

    const onError = vi.fn();
    apiStream('/feed', { retryDelay: () => 10 }).subscribe(undefined, {
      onError,
    });

    for (let i = 0; i < 8; i++) {
      last().options.onOpen?.(200, 'text/event-stream');
      vi.advanceTimersByTime(60_000);
      last().options.onError({ status: 0 });
      vi.advanceTimersByTime(10);
    }

    expect(onError).not.toHaveBeenCalled();
    expect(calls).toHaveLength(9);
  });

  it('сетевая ошибка сразу после открытия — неудача, maxRetries работает', () => {
    fakeMonotonicClock();
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });

    const onError = vi.fn();
    apiStream('/feed', { maxRetries: 2, retryDelay: () => 10 }).subscribe(
      undefined,
      { onError },
    );

    for (let i = 0; i < 3; i++) {
      last().options.onOpen?.(200, 'text/event-stream');
      last().options.onError({ status: 0 });
      vi.advanceTimersByTime(10);
    }

    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('с idleTimeout: прокси рвёт молчащее соединение раньше нашего таймера — всё равно неудача', () => {
    fakeMonotonicClock();
    const { httpClient, last } = makeClient();
    configureApiClient({ httpClient });

    const onError = vi.fn();
    apiStream('/feed', {
      idleTimeout: 90_000,
      maxRetries: 2,
      retryDelay: () => 10,
    }).subscribe(undefined, { onError });

    for (let i = 0; i < 3; i++) {
      last().options.onOpen?.(200, 'text/event-stream');
      vi.advanceTimersByTime(60_000);
      last().options.onError({ status: 0 });
      vi.advanceTimersByTime(10);
    }

    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('с idleTimeout: пинги 20 с и закрытие сервером — стабильно', () => {
    fakeMonotonicClock();
    const { httpClient, calls, last } = makeClient();
    configureApiClient({ httpClient });

    const onError = vi.fn();
    apiStream('/feed', { idleTimeout: 30_000, retryDelay: () => 10 }).subscribe(
      undefined,
      { onError },
    );

    for (let i = 0; i < 8; i++) {
      last().options.onOpen?.(200, 'text/event-stream');
      for (let t = 0; t < 2; t++) {
        vi.advanceTimersByTime(10_000);
        last().options.onChunk(': ping\n');
      }
      last().options.onComplete();
      vi.advanceTimersByTime(10);
    }

    expect(onError).not.toHaveBeenCalled();
    expect(calls).toHaveLength(9);
  });
});
