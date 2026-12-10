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
const DEFAULT_MAX_BYTES = 1024 * 1024;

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
 * Ошибка в коде потребителя (колбэк, `cacheTo`) не должна ломать
 * состояние потока: глотаем её здесь и отдаём платформе асинхронно —
 * она всплывёт в консоли / red-box, как обычное исключение.
 */
function reportError(error: unknown): void {
  const report = (globalThis as { reportError?: (e: unknown) => void })
    .reportError;
  if (typeof report === 'function') {
    report(error);
    return;
  }
  setTimeout(() => {
    throw error;
  }, 0);
}

function safely(fn: () => void): void {
  try {
    fn();
  } catch (error) {
    reportError(error);
  }
}

function isEventStream(contentType: string | null | undefined): boolean {
  if (contentType === undefined || contentType === null || contentType === '') {
    // Транспорт не знает заголовок — проверить нечем, доверяем.
    return true;
  }
  return contentType.toLowerCase().includes('text/event-stream');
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
    maxBytes = DEFAULT_MAX_BYTES,
    idleTimeout,
  } = options;

  const url = buildEndpoint(endpoint, params);
  // Как executeRequest для GET: params уходят в query-строку.
  const query =
    params !== null && typeof params === 'object'
      ? (params as Record<string, unknown>)
      : undefined;

  // Один парсер на весь поток: id и retry переживают переподключения.
  const parser = new SseParser();
  let attempt = 0;
  let stopped = false;
  let controller: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const setStatus = (status: StreamStatus): void => {
    safely(() => handlers.onStatusChange?.(status));
  };

  const clearIdle = (): void => {
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = null;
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
    safely(() => handlers.onError?.(error));
  };

  /** Закрыть текущее соединение и открыть новое (с Last-Event-ID). */
  const drop = (): void => {
    clearIdle();
    controller?.abort();
    controller = null;
  };

  const scheduleRetry = (error: ApiError): void => {
    if (stopped) return;
    drop();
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
      parser.retry ?? retryDelay(attempt),
    );
  };

  const finish = (event: StreamEvent<TData>): void => {
    stop();
    if (cacheTo) {
      safely(() =>
        getQueryClient().setQueryData(cacheTo.key(params), cacheTo.data(event)),
      );
    }
    setStatus('done');
    safely(() => handlers.onDone?.(event));
  };

  /** silent — плановое переоткрытие по maxBytes: статус и onOpen не дёргаем. */
  const connect = (silent = false): void => {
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

    parser.reset();
    const current = new AbortController();
    controller = current;
    // При повторе статус `reconnecting` уже выставил scheduleRetry.
    if (attempt === 0 && !silent) setStatus('connecting');

    let bytes = 0;
    let noContent = false;
    const isCurrent = (): boolean => !stopped && controller === current;

    // Тишина дольше idleTimeout — соединение считаем мёртвым: мобильная сеть
    // умеет оборвать TCP так, что ни ошибки, ни конца потока клиент не увидит.
    const touch = (): void => {
      if (idleTimeout === undefined) return;
      clearIdle();
      idleTimer = setTimeout(() => {
        idleTimer = null;
        if (!isCurrent()) return;
        scheduleRetry(
          new ApiError({
            message: 'Stream idle timeout',
            status: 0,
            isNetworkError: true,
          }),
        );
      }, idleTimeout);
    };

    // Таймер тишины идёт и до ответа сервера: зависшее открытие — тоже обрыв.
    touch();

    const headers: Record<string, string> = {};
    // Пустой id — сервер сбросил его: заголовок не шлём (спецификация).
    if (parser.lastEventId !== undefined && parser.lastEventId !== '') {
      headers['Last-Event-ID'] = parser.lastEventId;
    }

    try {
      httpClient.stream(url, {
        headers,
        params: query,
        signal: current.signal,
        onOpen: (status, contentType) => {
          if (!isCurrent()) return;
          if (status === 204) {
            // 204 по спецификации — «больше не подключайся».
            noContent = true;
            return;
          }
          if (!isEventStream(contentType)) {
            fail(
              new ApiError({
                message: `Expected text/event-stream, got ${contentType}`,
                status,
              }),
            );
            return;
          }
          touch();
          if (silent) return;
          setStatus('open');
          safely(() => handlers.onOpen?.());
        },
        onChunk: text => {
          if (!isCurrent() || noContent) return;
          touch();
          bytes += text.length;

          for (const message of parser.push(text)) {
            if (!isCurrent()) return;
            // Событие дошло — соединение живо, счётчик попыток с нуля.
            attempt = 0;
            const event = toEvent<TData>(message);
            safely(() => handlers.onEvent?.(event));
            // Потребитель мог закрыть поток прямо в onEvent.
            if (!isCurrent()) return;
            if (isFinal?.(event)) {
              finish(event);
              return;
            }
          }

          // Тело соединения копится в транспорте — переоткрываем с
          // Last-Event-ID, пока память не выросла. Недочитанное событие
          // сервер пришлёт заново: id фиксируется только после него.
          if (bytes >= maxBytes) {
            drop();
            connect(true);
          }
        },
        onError: error => {
          if (!isCurrent()) return;
          const apiError = toStreamError(error);
          if (error.status === 401) {
            fail(apiError);
            if (onUnauthorized) {
              Promise.resolve()
                .then(() => onUnauthorized())
                .catch(reportError);
            }
            return;
          }
          if (isRetriable(error.status)) {
            scheduleRetry(apiError);
          } else {
            fail(apiError);
          }
        },
        onComplete: () => {
          if (!isCurrent()) return;
          if (noContent || !isFinal) {
            // 204 или поток без isFinal: штатный конец — это и есть конец.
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
    } catch (error) {
      // Транспорт упал синхронно (плохой URL, недопустимый заголовок) —
      // повтор не поможет.
      fail(
        error instanceof ApiError
          ? error
          : new ApiError({
              message: error instanceof Error ? error.message : String(error),
              status: 0,
              raw: error,
            }),
      );
    }
  };

  connect();

  return () => {
    if (stopped) return;
    stop();
    setStatus('closed');
  };
}
