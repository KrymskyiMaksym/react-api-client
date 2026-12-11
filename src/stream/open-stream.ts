import { getConfig } from '../config';
import { ApiError, toApiError } from '../errors';
import { getQueryClient } from '../query/client';
import { SseParser, type SseMessage } from './sse-parser';

import type {
  ApiStreamOptions,
  StreamEvent,
  StreamHandlers,
  StreamStatus,
  StreamTransportError,
} from '../types';

const DEFAULT_MAX_RETRIES = 5;
/**
 * Соединение, продержавшееся столько, — рабочее: его закрытие (лимит жизни
 * соединения на сервере или прокси) не считается неудачной попыткой, даже
 * если в нём были только пинги.
 */
const STABLE_CONNECTION_MS = 10_000;

/** Монотонное время: системные часы могут прыгнуть (NTP, смена времени). */
const now = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();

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
  const fallback = (): ApiError =>
    toApiError({ response: { status: error.status, data: body } });

  // toError — код потребителя: если он упадёт, поток не должен повиснуть.
  try {
    return (
      getConfig().responseAdapter?.toError?.(body, error.status) ?? fallback()
    );
  } catch (thrown) {
    reportError(thrown);
    return fallback();
  }
}

/**
 * Ошибка в коде потребителя (колбэк, `cacheTo`, адаптер) не должна ломать
 * состояние потока и не должна валить приложение: сообщаем о ней
 * нефатально и идём дальше. Не перебрасываем из setTimeout — в release
 * React Native необработанное исключение таймера фатально.
 */
function reportError(error: unknown): void {
  const g = globalThis as {
    reportError?: (e: unknown) => void;
    ErrorUtils?: { reportError?: (e: unknown) => void };
  };
  try {
    if (typeof g.reportError === 'function') {
      g.reportError(error);
    } else if (typeof g.ErrorUtils?.reportError === 'function') {
      // React Native: нефатально — red-box в dev, лог в release.
      g.ErrorUtils.reportError(error);
    } else {
      console.error(error);
    }
  } catch {
    // Репортер сам упал — поток важнее.
  }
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
    idleTimeout,
    withCredentials,
  } = options;

  // Строковый endpoint — params в query, как у GET. Функция endpoint сама
  // вкладывает их в путь: дублировать в query (`/x/5?id=5`) незачем.
  const query =
    typeof endpoint === 'string' &&
    params !== null &&
    typeof params === 'object'
      ? (params as Record<string, unknown>)
      : undefined;

  // Один парсер на весь поток: id и retry переживают переподключения.
  const parser = new SseParser();
  let attempt = 0;
  let stopped = false;
  let controller: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  /** Код потребителя: исключение = «нет», о нём сообщаем, поток живёт. */
  const checkFinal = (event: StreamEvent<TData>): boolean => {
    if (!isFinal) return false;
    try {
      return isFinal(event);
    } catch (error) {
      reportError(error);
      return false;
    }
  };

  const delayFor = (n: number): number => {
    if (parser.retry !== undefined) return parser.retry;
    try {
      return retryDelay(n);
    } catch (error) {
      reportError(error);
      return defaultRetryDelay(n);
    }
  };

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
    timer = setTimeout(() => {
      timer = null;
      connect();
    }, delayFor(attempt));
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

  const connect = (): void => {
    if (stopped) return;

    // Всё, что может бросить синхронно (конфиг сброшен при logout, функция
    // endpoint, транспорт), — внутри try: из таймера переподключения
    // исключение улетело бы мимо, а поток вечно висел бы в reconnecting.
    try {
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

      // Функцию endpoint вызываем всегда — и без params (`() => '/feed'`).
      const url = typeof endpoint === 'function' ? endpoint(params) : endpoint;

      parser.reset();
      const current = new AbortController();
      controller = current;
      // При повторе статус `reconnecting` уже выставил scheduleRetry.
      if (attempt === 0) setStatus('connecting');

      let opened = false;
      let openedAt = 0;
      /**
       * Последняя весть от сети: байт данных, штатное закрытие или ошибка.
       * Стабильность мерим до неё — не до нашего таймера тишины.
       */
      let lastActivityAt = 0;
      let noContent = false;
      let firstEvent = true;
      const isCurrent = (): boolean => !stopped && controller === current;

      const headers: Record<string, string> = {};
      // Пустой id — сервер сбросил его: заголовок не шлём (спецификация).
      const resumeId =
        parser.lastEventId !== undefined && parser.lastEventId !== ''
          ? parser.lastEventId
          : undefined;
      if (resumeId !== undefined) headers['Last-Event-ID'] = resumeId;

      // Тишина дольше idleTimeout — соединение мёртвое: мобильная сеть умеет
      // оборвать TCP так, что ни ошибки, ни конца потока клиент не увидит.
      const touch = (): void => {
        if (idleTimeout === undefined) return;
        clearIdle();
        idleTimer = setTimeout(() => {
          idleTimer = null;
          if (!isCurrent()) return;
          resetIfStable();
          scheduleRetry(
            new ApiError({
              message: 'Stream idle timeout',
              status: 0,
              isNetworkError: true,
            }),
          );
        }, idleTimeout);
      };

      /** Соединение живое: статус `open` и onOpen — ровно один раз. */
      const markOpen = (): void => {
        if (opened) return;
        opened = true;
        openedAt = now();
        lastActivityAt = openedAt;
        setStatus('open');
        safely(() => handlers.onOpen?.());
      };

      /**
       * Закрытие или ошибка — весть от сети: соединение жило до неё. Но если
       * задан idleTimeout, потребитель сказал «тишина = смерть»: тогда
       * активность — только данные. Иначе соединение, отдавшее заголовки и
       * замолчавшее, считалось бы стабильным, стоит таймауту прокси или
       * сетевого стека сработать раньше нашего.
       */
      const noteEndOfConnection = (): void => {
        if (idleTimeout === undefined) lastActivityAt = now();
      };

      /**
       * Соединение бесконечной ленты, по которому данные (хоть пинги) шли
       * 10 с и дольше, — рабочее: его конец не неудачная попытка. Меряем
       * до последнего байта: иначе соединение, отдавшее заголовки и
       * замолчавшее, на таймере тишины всегда выглядело бы стабильным. Потоку с isFinal важен результат, а не время:
       * там попытки сбрасывает только событие, иначе поток, чей финал
       * никогда не придёт (задача на сервере упала, а эндпоинт пингует),
       * переподключался бы вечно вместо ошибки.
       */
      const resetIfStable = (): void => {
        if (
          !isFinal &&
          opened &&
          lastActivityAt - openedAt >= STABLE_CONNECTION_MS
        ) {
          attempt = 0;
        }
      };

      /**
       * Отдаёт события потребителю. false — поток остановлен (финал,
       * close() в onEvent) и дальше ничего делать не надо.
       */
      const deliver = (messages: SseMessage[]): boolean => {
        for (const message of messages) {
          if (!isCurrent()) return false;
          const event = toEvent<TData>(message);

          // Поток продвинулся — счётчик попыток с нуля. Не прогресс лишь
          // точный повтор: первое событие соединения со своим id, равным
          // присланному Last-Event-ID, — иначе сервер, что шлёт его и рвёт
          // соединение, держал бы клиент в вечных переподключениях.
          const replay =
            firstEvent &&
            message.hasOwnId &&
            resumeId !== undefined &&
            event.id === resumeId;
          firstEvent = false;
          if (!replay) attempt = 0;

          safely(() => handlers.onEvent?.(event));
          // Потребитель мог закрыть поток прямо в onEvent.
          if (!isCurrent()) return false;
          if (checkFinal(event)) {
            finish(event);
            return false;
          }
        }
        return isCurrent();
      };

      // Таймер тишины идёт и до ответа сервера: зависшее открытие — тоже обрыв.
      touch();

      httpClient.stream(url, {
        headers,
        params: query,
        withCredentials,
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
          markOpen();
        },
        onChunk: text => {
          if (!isCurrent() || noContent) return;
          touch();
          // onOpen необязателен: транспорт, который его не зовёт, открыл
          // соединение, раз пошли данные.
          markOpen();
          lastActivityAt = now();
          deliver(parser.push(text));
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
            noteEndOfConnection();
            resetIfStable();
            scheduleRetry(apiError);
          } else {
            fail(apiError);
          }
        },
        onComplete: () => {
          if (!isCurrent()) return;
          // Хвостовой `\r` уже точно конец строки — дочитываем.
          if (!noContent && !deliver(parser.end())) return;

          if (noContent && isFinal) {
            // 204 до финального события: сервер больше ничего не пришлёт,
            // а результата нет. Ошибка — пусть потребитель возьмёт его GET.
            fail(
              new ApiError({
                message: 'Stream ended (204) before the final event',
                status: 204,
              }),
            );
            return;
          }
          if (noContent) {
            // 204 без isFinal — сервер штатно завершил поток.
            stop();
            setStatus('done');
            return;
          }
          // Сервер закрыл соединение: до финального события — или поток без
          // isFinal (бесконечная лента, как у EventSource). Продолжаем с
          // Last-Event-ID; конец потока — 204 или close().
          noteEndOfConnection();
          resetIfStable();
          scheduleRetry(
            new ApiError({
              message: 'Stream closed by the server',
              status: 0,
              isNetworkError: true,
            }),
          );
        },
      });
    } catch (error) {
      // Синхронная ошибка (конфиг сброшен, плохой URL, транспорт) —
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
