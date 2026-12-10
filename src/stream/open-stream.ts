import { getConfig } from '../config';
import { ApiError, toApiError } from '../errors';
import { getQueryClient } from '../query/client';
import { buildEndpoint } from '../utils';
import { SseParser, type SseMessage } from './sse-parser';

import type {
  ApiStreamOptions,
  StreamEvent,
  StreamHandlers,
  StreamStatus,
  StreamTransportError,
} from '../types';

const DEFAULT_MAX_RETRIES = 5;

/** 1 с, 2 с, дальше по 5 с. */
export const defaultRetryDelay = (attempt: number): number =>
  attempt <= 1 ? 1000 : attempt === 2 ? 2000 : 5000;

/** Сеть, 408, 429 и 5xx — временные; остальные 4xx повтором не лечатся. */
const isRetriable = (status: number): boolean =>
  status === 0 || status === 408 || status === 429 || status >= 500;

function parseData(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function toEvent<TData>(message: SseMessage): StreamEvent<TData> {
  const event: StreamEvent<TData> = {
    event: message.event,
    data: parseData(message.data) as TData,
  };
  if (message.id !== undefined) event.id = message.id;
  return event;
}

function toStreamError(error: StreamTransportError): ApiError {
  if (error.status === 0) {
    return new ApiError({
      message: 'Network error',
      status: 0,
      isNetworkError: true,
    });
  }

  const body = error.body ? parseData(error.body) : undefined;
  const adapter = getConfig().responseAdapter;

  return (
    adapter?.toError?.(body, error.status) ??
    toApiError({ response: { status: error.status, data: body } })
  );
}

/**
 * Открывает поток SSE и держит его до финального события, ошибки или
 * закрытия. После обрыва сети переподключается с `Last-Event-ID`, так что
 * сервер, умеющий продолжать с id, не шлёт события повторно.
 *
 * @returns функция закрытия соединения
 */
export function openStream<TData, RequestParamsType>(
  endpoint: string | ((arg0: RequestParamsType) => string),
  params: RequestParamsType,
  options: ApiStreamOptions<TData, RequestParamsType>,
  handlers: StreamHandlers<TData>,
): () => void {
  const {
    isFinal,
    cacheTo,
    retryDelay = defaultRetryDelay,
    maxRetries = DEFAULT_MAX_RETRIES,
    idleTimeout,
  } = options;

  const url = buildEndpoint(endpoint, params);
  let lastEventId: string | undefined;
  let serverRetry: number | undefined;
  let attempt = 0;
  let stopped = false;
  let controller: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const clearIdle = (): void => {
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = null;
  };

  const setStatus = (status: StreamStatus): void => {
    handlers.onStatusChange?.(status);
  };

  const stop = (): void => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    clearIdle();
    controller?.abort();
    controller = null;
  };

  const fail = (error: ApiError): void => {
    if (stopped) return;
    stop();
    setStatus('error');
    handlers.onError?.(error);
  };

  const scheduleRetry = (error: ApiError): void => {
    if (stopped) return;
    clearIdle();
    controller?.abort();
    controller = null;
    attempt += 1;
    if (attempt > maxRetries) {
      fail(error);
      return;
    }
    setStatus('reconnecting');
    timer = setTimeout(
      () => {
        timer = null;
        connect();
      },
      serverRetry ?? retryDelay(attempt),
    );
  };

  const finish = (event: StreamEvent<TData>): void => {
    if (cacheTo) {
      getQueryClient().setQueryData(cacheTo.key(params), cacheTo.data(event));
    }
    stop();
    setStatus('done');
    handlers.onDone?.(event);
  };

  const connect = (): void => {
    if (stopped) return;

    const { httpClient, onUnauthorized } = getConfig();
    if (!httpClient.stream) {
      fail(
        new ApiError({
          message:
            'httpClient.stream is not implemented — потоки недоступны. См. xhrStream().',
          status: 0,
        }),
      );
      return;
    }

    const parser = new SseParser();
    const current = new AbortController();
    controller = current;
    // При повторе статус `reconnecting` уже выставил scheduleRetry.
    if (attempt === 0) setStatus('connecting');

    // Тишина дольше idleTimeout — соединение считаем мёртвым: мобильная сеть
    // умеет оборвать TCP так, что ни ошибки, ни конца потока клиент не увидит.
    const touch = (): void => {
      if (idleTimeout === undefined) return;
      clearIdle();
      idleTimer = setTimeout(() => {
        idleTimer = null;
        if (stopped || controller !== current) return;
        scheduleRetry(
          new ApiError({
            message: 'Stream idle timeout',
            status: 0,
            isNetworkError: true,
          }),
        );
      }, idleTimeout);
    };
    touch();

    httpClient.stream(url, {
      headers:
        lastEventId !== undefined ? { 'Last-Event-ID': lastEventId } : {},
      signal: current.signal,
      onOpen: () => {
        if (stopped || controller !== current) return;
        touch();
        setStatus('open');
        handlers.onOpen?.();
      },
      onChunk: text => {
        if (stopped || controller !== current) return;
        touch();
        const messages = parser.push(text);
        if (parser.retry !== undefined) serverRetry = parser.retry;
        if (parser.lastEventId !== undefined) lastEventId = parser.lastEventId;

        for (const message of messages) {
          if (stopped) return;
          // Событие дошло — соединение живо, счётчик попыток с нуля.
          attempt = 0;
          const event = toEvent<TData>(message);
          handlers.onEvent?.(event);
          if (isFinal?.(event)) {
            finish(event);
            return;
          }
        }
      },
      onError: error => {
        if (stopped || controller !== current) return;
        const apiError = toStreamError(error);
        if (error.status === 401) {
          void onUnauthorized?.();
          fail(apiError);
          return;
        }
        if (isRetriable(error.status)) {
          scheduleRetry(apiError);
        } else {
          fail(apiError);
        }
      },
      onComplete: () => {
        if (stopped || controller !== current) return;
        if (!isFinal) {
          // Без isFinal конец потока — это и есть конец.
          stop();
          setStatus('done');
          return;
        }
        // Сервер закрыл поток до финального события — продолжаем с lastEventId.
        scheduleRetry(
          new ApiError({
            message: 'Stream closed before the final event',
            status: 0,
            isNetworkError: true,
          }),
        );
      },
    });
  };

  connect();

  return () => {
    if (stopped) return;
    stop();
    setStatus('closed');
  };
}
