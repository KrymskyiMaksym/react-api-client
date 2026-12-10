import type { StreamRequestOptions } from '../types';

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
 */
export function xhrStream(url: string, options: StreamRequestOptions): void {
  const {
    headers = {},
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

  xhr.open('GET', url, true);
  xhr.setRequestHeader('Accept', 'text/event-stream');
  xhr.setRequestHeader('Cache-Control', 'no-cache');
  for (const [name, value] of Object.entries(headers)) {
    xhr.setRequestHeader(name, value);
  }

  xhr.onreadystatechange = () => {
    if (finished) return;

    if (xhr.readyState >= 2 && !opened) {
      opened = true;
      if (ok()) onOpen?.(xhr.status);
    }

    if (xhr.readyState >= 3 && ok()) flush();

    if (xhr.readyState === 4) {
      // status 0 при readyState 4 — оборвалась сеть; это `onerror`.
      if (xhr.status === 0) return;
      if (!finish()) return;
      if (ok()) {
        flush();
        onComplete();
      } else {
        onError({ status: xhr.status, body: xhr.responseText ?? '' });
      }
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
