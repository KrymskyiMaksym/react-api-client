import type { StreamRequestOptions } from '../types';

/**
 * Простая сериализация query: скаляры как есть, массивы — `key[]=v`,
 * `null` / `undefined` пропускаются. Если у клиента своя схема (как в его
 * `get()`), пусть он сам соберёт URL и не передаёт `params` сюда.
 */
export function withQuery(
  url: string,
  params?: Record<string, unknown>,
): string {
  if (!params) return url;
  const parts: string[] = [];
  const add = (key: string, value: unknown): void => {
    if (value === undefined || value === null) return;
    const encoded: string | null =
      value instanceof Date
        ? Number.isNaN(value.getTime())
          ? null
          : value.toISOString()
        : typeof value === 'object'
          ? JSON.stringify(value)
          : String(value);
    // Невалидная Date — пропускаем: toISOString() бросил бы RangeError.
    if (encoded === null) return;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(encoded)}`);
  };
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) {
      for (const item of value) add(`${key}[]`, item);
    } else {
      add(key, value);
    }
  }
  if (parts.length === 0) return url;
  return url + (url.includes('?') ? '&' : '?') + parts.join('&');
}

/**
 * Браузерный XHR принимает в заголовке только ISO-8859-1 и кидает
 * TypeError на кириллице и эмодзи. Такие значения (например, `id:` с
 * кириллицей в `Last-Event-ID`) шлём строкой байтов UTF-8 — ровно то, что
 * отправил бы нативный EventSource. Только для браузера: React Native
 * принимает строку как есть и кодирует её сам — там это задвоило бы
 * кодирование.
 */
export function toHeaderValue(value: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\u0000-\u00ff]*$/.test(value)) return value;
  return encodeURIComponent(value).replace(
    /%([0-9A-F]{2})/g,
    (_, hex: string) => String.fromCharCode(parseInt(hex, 16)),
  );
}

function isReactNative(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    (navigator as { product?: string }).product === 'ReactNative'
  );
}

/**
 * Готовый транспорт потока на XMLHttpRequest — работает в React Native и в
 * браузере без зависимостей.
 *
 * Обычный `fetch` в React Native не умеет читать тело частями, а
 * `XMLHttpRequest` отдаёт уже полученный текст по мере прихода: берём из
 * `responseText` только новый хвост.
 *
 * Используется внутри `IHttpClient.stream`, где приложение само
 * добавляет базовый URL и заголовки авторизации:
 *
 * ```ts
 * stream(url, options) {
 *   xhrStream(this.baseURL + url, {
 *     ...options,
 *     headers: { ...authHeaders, ...options.headers },
 *   });
 * }
 * ```
 *
 * `options.params` xhrStream сериализует сам ({@link withQuery}). Если у
 * клиента своя схема query — собери URL сам и передай `params: undefined`.
 */
export function xhrStream(url: string, options: StreamRequestOptions): void {
  const {
    headers = {},
    params,
    withCredentials,
    signal,
    onOpen,
    onChunk,
    onError,
    onComplete,
  } = options;

  if (signal?.aborted) return;

  const xhr = new XMLHttpRequest();
  let offset = 0;
  let opened = false;
  let finished = false;

  const finish = (): boolean => {
    if (finished) return false;
    finished = true;
    signal?.removeEventListener('abort', abort);
    return true;
  };

  const abort = (): void => {
    if (!finish()) return;
    xhr.abort();
  };

  const flush = (): void => {
    const text = xhr.responseText ?? '';
    if (text.length > offset) {
      const chunk = text.slice(offset);
      offset = text.length;
      onChunk(chunk);
    }
  };

  const ok = (): boolean => xhr.status >= 200 && xhr.status < 300;

  xhr.open('GET', withQuery(url, params), true);
  // Только true: в React Native по умолчанию cookie уходят, и явный false
  // отключил бы их там совсем.
  if (withCredentials) xhr.withCredentials = true;

  xhr.setRequestHeader('Accept', 'text/event-stream');
  // В браузере Cache-Control не шлём: он не из «безопасных» заголовков и
  // заставил бы делать CORS-preflight на каждый поток (EventSource его не
  // шлёт). В React Native CORS нет, а HTTP-кэш у сетевого стека есть
  // (OkHttp, URLCache) — там без него поток мог бы прийти из кэша.
  if (isReactNative()) xhr.setRequestHeader('Cache-Control', 'no-cache');
  for (const [name, value] of Object.entries(headers)) {
    // setRequestHeader дописывает к уже заданному значению — Accept
    // приложения (`application/json`) склеился бы с нашим.
    if (name.toLowerCase() === 'accept') continue;
    try {
      // React Native принимает не-латиницу и сам кодирует её в UTF-8.
      xhr.setRequestHeader(name, value);
    } catch {
      // Браузер не принимает не-ISO-8859-1 — шлём байты UTF-8, как EventSource.
      xhr.setRequestHeader(name, toHeaderValue(value));
    }
  }

  // Обработчик readystatechange обязателен до send(): без него React Native
  // не шлёт промежуточные куски тела, только весь ответ в конце.
  xhr.onreadystatechange = () => {
    if (finished) return;

    if (xhr.readyState >= 2 && !opened) {
      opened = true;
      if (ok()) onOpen?.(xhr.status, xhr.getResponseHeader('Content-Type'));
    }

    // Только LOADING. На DONE не читаем: при сетевой ошибке React Native
    // подменяет responseText текстом ошибки, ставит readyState 4 со
    // статусом 200 и лишь затем шлёт `error`. Конец определяем по
    // load / error / timeout.
    if (xhr.readyState === 3 && ok()) flush();
  };

  xhr.onload = () => {
    if (!finish()) return;
    if (ok()) {
      flush();
      onComplete();
    } else {
      onError({ status: xhr.status, body: xhr.responseText ?? '' });
    }
  };

  xhr.onerror = () => {
    if (!finish()) return;
    onError({ status: 0 });
  };

  xhr.ontimeout = () => {
    if (!finish()) return;
    onError({ status: 0 });
  };

  signal?.addEventListener('abort', abort);
  xhr.send();
}
