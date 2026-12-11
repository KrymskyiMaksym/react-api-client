import { act, render } from '@testing-library/react';
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { apiStream } from '../index';
import { configureApiClient } from '../config';
import { QueryClient, setQueryClient } from '../query';
import type {
  IHttpClient,
  StreamRequestOptions,
  UseStreamResult,
} from '../types';

describe('useStream', () => {
  let calls: StreamRequestOptions[];

  beforeEach(() => {
    setQueryClient(new QueryClient());
    calls = [];
    const httpClient: IHttpClient = {
      get: vi.fn(),
      request: vi.fn(),
      stream: (_url, options) => {
        calls.push(options);
      },
    };
    configureApiClient({ httpClient });
  });

  const stream = apiStream<string, { id: number }>(({ id }) => `/s/${id}`, {
    isFinal: e => e.event === 'answer',
  });

  function mount(params: { id: number }, enabled = true) {
    const state: { current?: UseStreamResult<string> } = {};
    function Probe(props: { id: number; enabled: boolean }) {
      state.current = stream.useStream(
        { id: props.id },
        { enabled: props.enabled },
      );
      return null;
    }
    const view = render(createElement(Probe, { ...params, enabled }));
    return {
      state,
      rerender: (p: { id: number }, en = true) =>
        view.rerender(createElement(Probe, { ...p, enabled: en })),
      unmount: view.unmount,
    };
  }

  it('копит события и доходит до done', () => {
    const { state } = mount({ id: 1 });
    expect(state.current?.status).toBe('connecting');

    act(() => {
      calls[0]!.onOpen?.(200);
      calls[0]!.onChunk('event: step\ndata: Шукаю\n\n');
    });
    expect(state.current?.status).toBe('open');
    expect(state.current?.last).toEqual({ event: 'step', data: 'Шукаю' });

    act(() => calls[0]!.onChunk('event: answer\ndata: Готово\n\n'));
    expect(state.current?.events).toHaveLength(2);
    expect(state.current?.status).toBe('done');
  });

  it('enabled=false — соединения нет', () => {
    const { state } = mount({ id: 1 }, false);
    expect(calls).toHaveLength(0);
    expect(state.current?.status).toBe('idle');
  });

  it('unmount закрывает соединение', () => {
    const { unmount } = mount({ id: 1 });
    unmount();
    expect(calls[0]!.signal?.aborted).toBe(true);
  });

  it('смена params перевыкрывает поток с чистыми событиями', () => {
    const { state, rerender } = mount({ id: 1 });
    act(() => calls[0]!.onChunk('data: a\n\n'));
    rerender({ id: 2 });

    expect(calls).toHaveLength(2);
    expect(calls[0]!.signal?.aborted).toBe(true);
    expect(state.current?.events).toEqual([]);
  });

  it('тот же params в новом объекте не перевыкрывает поток', () => {
    const { rerender } = mount({ id: 1 });
    rerender({ id: 1 });
    expect(calls).toHaveLength(1);
  });

  it('close() и reconnect()', () => {
    const { state } = mount({ id: 1 });
    act(() => state.current?.close());
    expect(state.current?.status).toBe('closed');
    expect(calls[0]!.signal?.aborted).toBe(true);

    act(() => state.current?.reconnect());
    expect(calls).toHaveLength(2);
    expect(state.current?.status).toBe('connecting');
  });

  it('keepEvents ограничивает events, last живёт всегда', () => {
    const state: { current?: UseStreamResult<string> } = {};
    function Probe({ keep }: { keep: number }) {
      state.current = stream.useStream({ id: 1 }, { keepEvents: keep });
      return null;
    }
    const view = render(createElement(Probe, { keep: 2 }));
    act(() => calls[0]!.onChunk('data: a\n\ndata: b\n\ndata: c\n\n'));
    expect(state.current?.events.map(e => e.data)).toEqual(['b', 'c']);
    expect(state.current?.last?.data).toBe('c');

    view.rerender(createElement(Probe, { keep: 0 }));
    act(() => calls[0]!.onChunk('data: d\n\n'));
    expect(state.current?.last?.data).toBe('d');
  });

  it('keepEvents: 0 — events пустой, last есть', () => {
    const state: { current?: UseStreamResult<string> } = {};
    function Probe() {
      state.current = stream.useStream({ id: 1 }, { keepEvents: 0 });
      return null;
    }
    render(createElement(Probe));
    act(() => calls[0]!.onChunk('data: a\n\n'));
    expect(state.current?.events).toEqual([]);
    expect(state.current?.last?.data).toBe('a');
  });

  it('по умолчанию держит 500 последних событий', () => {
    const { state } = mount({ id: 1 });
    act(() => calls[0]!.onChunk('data: x\n\n'.repeat(600)));
    expect(state.current?.events).toHaveLength(500);
    expect(state.current?.last?.data).toBe('x');
  });

  it('enabled=false очищает события и ошибку старого потока', () => {
    const { state, rerender } = mount({ id: 1 });
    act(() => {
      calls[0]!.onChunk('data: a\n\n');
      calls[0]!.onError({ status: 404 });
    });
    expect(state.current?.error).not.toBeNull();

    rerender({ id: 1 }, false);

    expect(state.current?.status).toBe('idle');
    expect(state.current?.events).toEqual([]);
    expect(state.current?.last).toBeUndefined();
    expect(state.current?.error).toBeNull();
  });

  it('enabled=false на mount не пересоздаёт пустой events', () => {
    const seen: unknown[] = [];
    function Probe() {
      const { events } = stream.useStream({ id: 1 }, { enabled: false });
      seen.push(events);
      return null;
    }
    render(createElement(Probe));
    expect(new Set(seen).size).toBe(1);
  });
});
