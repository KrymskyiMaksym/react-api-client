import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toHeaderValue, withQuery, xhrStream } from '../stream/xhr-stream';

/** Минимальный XMLHttpRequest, которым тест управляет вручную. */
class FakeXhr {
  static last: FakeXhr;

  readyState = 0;
  status = 0;
  responseText = '';
  contentType: string | null = 'text/event-stream; charset=UTF-8';
  method = '';
  url = '';
  headers: Record<string, string> = {};
  aborted = false;
  withCredentials = false;
  onreadystatechange: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onload: (() => void) | null = null;

  constructor() {
    FakeXhr.last = this;
  }

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
    this.readyState = 1;
  }

  /** true — ведёт себя как браузер: не-ISO-8859-1 в заголовке = TypeError. */
  static strictHeaders = false;

  setRequestHeader(name: string, value: string) {
    if (
      FakeXhr.strictHeaders &&
      [...value].some(ch => ch.charCodeAt(0) > 0xff)
    ) {
      throw new TypeError('Invalid header value');
    }
    this.headers[name] = value;
  }

  send() {}

  getResponseHeader(name: string) {
    return name.toLowerCase() === 'content-type' ? this.contentType : null;
  }

  abort() {
    this.aborted = true;
  }

  respond(status: number) {
    this.status = status;
    this.readyState = 2;
    this.onreadystatechange?.();
  }

  receive(text: string) {
    this.responseText += text;
    this.readyState = 3;
    this.onreadystatechange?.();
  }

  end() {
    this.readyState = 4;
    this.onreadystatechange?.();
    this.onload?.();
  }

  /** Как React Native при сетевой ошибке: текст ошибки, DONE со статусом 200, потом error. */
  failLikeReactNative(message: string) {
    this.responseText = message;
    this.readyState = 4;
    this.onreadystatechange?.();
    this.onerror?.();
  }
}

describe('xhrStream', () => {
  const original = globalThis.XMLHttpRequest;

  beforeEach(() => {
    globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
  });

  afterEach(() => {
    globalThis.XMLHttpRequest = original;
  });

  function open(headers: Record<string, string> = {}) {
    const handlers = {
      onOpen: vi.fn(),
      onChunk: vi.fn(),
      onError: vi.fn(),
      onComplete: vi.fn(),
    };
    const controller = new AbortController();
    xhrStream('https://api.test/s', {
      headers,
      signal: controller.signal,
      ...handlers,
    });
    return { xhr: FakeXhr.last, handlers, controller };
  }

  it('шлёт GET с Accept: text/event-stream и заголовками клиента', () => {
    const { xhr } = open({ Authorization: 'Bearer t', 'Last-Event-ID': '3' });

    expect(xhr.method).toBe('GET');
    expect(xhr.url).toBe('https://api.test/s');
    expect(xhr.headers).toMatchObject({
      Accept: 'text/event-stream',
      Authorization: 'Bearer t',
      'Last-Event-ID': '3',
    });
  });

  it('отдаёт только новый хвост текста при каждом прогрессе', () => {
    const { xhr, handlers } = open();
    xhr.respond(200);
    xhr.receive('data: a\n');
    xhr.receive('\ndata: b\n\n');
    xhr.end();

    expect(handlers.onOpen).toHaveBeenCalledWith(
      200,
      'text/event-stream; charset=UTF-8',
    );
    expect(handlers.onChunk.mock.calls.map(c => c[0])).toEqual([
      'data: a\n',
      '\ndata: b\n\n',
    ]);
    expect(handlers.onComplete).toHaveBeenCalledTimes(1);
    expect(handlers.onError).not.toHaveBeenCalled();
  });

  it('HTTP ошибка — onError со статусом и телом, без onOpen', () => {
    const { xhr, handlers } = open();
    xhr.respond(404);
    xhr.receive('{"message":"nope"}');
    xhr.end();

    expect(handlers.onOpen).not.toHaveBeenCalled();
    expect(handlers.onChunk).not.toHaveBeenCalled();
    expect(handlers.onError).toHaveBeenCalledWith({
      status: 404,
      body: '{"message":"nope"}',
    });
  });

  it('обрыв сети — onError со статусом 0, один раз', () => {
    const { xhr, handlers } = open();
    xhr.respond(200);
    xhr.status = 0;
    xhr.readyState = 4;
    xhr.onreadystatechange?.();
    xhr.onerror?.();

    expect(handlers.onError).toHaveBeenCalledTimes(1);
    expect(handlers.onError).toHaveBeenCalledWith({ status: 0 });
    expect(handlers.onComplete).not.toHaveBeenCalled();
  });

  it('abort через signal отменяет XHR и глушит колбэки', () => {
    const { xhr, handlers, controller } = open();
    xhr.respond(200);
    controller.abort();
    xhr.receive('data: late\n\n');
    xhr.end();

    expect(xhr.aborted).toBe(true);
    expect(handlers.onChunk).not.toHaveBeenCalled();
    expect(handlers.onComplete).not.toHaveBeenCalled();
  });

  it('params сериализуются в query', () => {
    const handlers = {
      onChunk: vi.fn(),
      onError: vi.fn(),
      onComplete: vi.fn(),
    };
    xhrStream('https://api.test/s?x=1', {
      params: { order: 5, tags: ['a', 'b c'], skip: undefined, none: null },
      ...handlers,
    });
    expect(FakeXhr.last.url).toBe(
      'https://api.test/s?x=1&order=5&tags%5B%5D=a&tags%5B%5D=b%20c',
    );
  });

  it('React Native: ошибка на DONE со статусом 200 — onError, текст ошибки не в парсер', () => {
    const { xhr, handlers } = open();
    xhr.respond(200);
    xhr.receive('data: a\n\n');
    xhr.failLikeReactNative('The network connection was lost.');

    expect(handlers.onChunk.mock.calls.map(c => c[0])).toEqual(['data: a\n\n']);
    expect(handlers.onComplete).not.toHaveBeenCalled();
    expect(handlers.onError).toHaveBeenCalledWith({ status: 0 });
  });

  it('Last-Event-ID с кириллицей: React Native — строкой как есть', () => {
    const { xhr } = open({ 'Last-Event-ID': 'заказ-1' });
    expect(xhr.headers['Last-Event-ID']).toBe('заказ-1');
  });

  it('Last-Event-ID с кириллицей: браузер — байтами UTF-8', () => {
    FakeXhr.strictHeaders = true;
    try {
      const { xhr } = open({ 'Last-Event-ID': 'заказ-1' });
      expect(xhr.headers['Last-Event-ID']).toBe(toHeaderValue('заказ-1'));
    } finally {
      FakeXhr.strictHeaders = false;
    }
  });
  it('без Cache-Control; Accept приложения не склеивается с нашим', () => {
    const { xhr } = open({
      Accept: 'application/json',
      Authorization: 'Bearer t',
    });
    expect(xhr.headers).toEqual({
      Accept: 'text/event-stream',
      Authorization: 'Bearer t',
    });
  });

  it('withCredentials ставится на XHR', () => {
    xhrStream('https://api.test/s', {
      withCredentials: true,
      onChunk: vi.fn(),
      onError: vi.fn(),
      onComplete: vi.fn(),
    });
    expect(FakeXhr.last.withCredentials).toBe(true);
  });

  it('withCredentials: false не трогает XHR (в RN это отключило бы cookie)', () => {
    xhrStream('https://api.test/s', {
      withCredentials: false,
      onChunk: vi.fn(),
      onError: vi.fn(),
      onComplete: vi.fn(),
    });
    expect(FakeXhr.last.withCredentials).toBe(false);
    expect(
      Object.getOwnPropertyDescriptor(FakeXhr.last, 'withCredentials')?.value,
    ).toBe(false);
  });

  it('React Native — шлёт Cache-Control: no-cache, браузер — нет', () => {
    expect(open().xhr.headers['Cache-Control']).toBeUndefined();
    vi.stubGlobal('navigator', { product: 'ReactNative' });
    try {
      expect(open().xhr.headers['Cache-Control']).toBe('no-cache');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('toHeaderValue', () => {
  it('latin-1 — как есть', () => {
    expect(toHeaderValue('abc-123_é')).toBe('abc-123_é');
  });

  it('кириллица и эмодзи — байты UTF-8', () => {
    expect(toHeaderValue('я')).toBe('\u00d1\u008f');
    expect(toHeaderValue('😀')).toBe('\u00f0\u009f\u0098\u0080');
  });
});

describe('withQuery', () => {
  it('Date — ISO-строкой без кавычек', () => {
    expect(withQuery('/feed', { since: new Date(0) })).toBe(
      '/feed?since=1970-01-01T00%3A00%3A00.000Z',
    );
  });

  it('невалидная Date пропускается, а не роняет поток', () => {
    expect(withQuery('/feed', { since: new Date(Number.NaN), q: 1 })).toBe(
      '/feed?q=1',
    );
  });
});
