import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { openStream } from '../stream/open-stream';

import type { ApiError } from '../errors';
import type {
  ApiStreamOptions,
  StreamEvent,
  StreamStatus,
  UseStreamOptions,
  UseStreamResult,
} from '../types';

const DEFAULT_KEEP_EVENTS = 500;

/**
 * Хук потока SSE поверх {@link openStream}: открывает соединение на mount
 * (или когда `enabled` становится true), закрывает на unmount и при смене params.
 */
export function createUseStream<TData, RequestParamsType>(
  endpoint: string | ((arg0: RequestParamsType) => string),
  streamOptions: ApiStreamOptions<TData, RequestParamsType>,
) {
  return (
    params: RequestParamsType,
    options: UseStreamOptions<TData> = {},
  ): UseStreamResult<TData> => {
    const { enabled = true, keepEvents = DEFAULT_KEEP_EVENTS } = options;

    const [events, setEvents] = useState<StreamEvent<TData>[]>([]);
    const [last, setLast] = useState<StreamEvent<TData> | undefined>();
    const [status, setStatus] = useState<StreamStatus>('idle');
    const [error, setError] = useState<ApiError | null>(null);
    const [generation, setGeneration] = useState(0);

    // Колбэки — в ref, чтобы новая стрелка в каждом рендере не переоткрывала поток.
    const callbacks = useRef(options);
    callbacks.current = options;
    const keepRef = useRef(keepEvents);
    keepRef.current = keepEvents;

    const closeRef = useRef<(() => void) | null>(null);

    const serializedParams = useMemo(
      () => JSON.stringify(params ?? null),
      [params],
    );

    useEffect(() => {
      if (!enabled) {
        // Поток не идёт — и старые события / ошибка ему не принадлежат.
        setStatus('idle');
        setEvents(prev => (prev.length === 0 ? prev : []));
        setLast(undefined);
        setError(null);
        return;
      }

      setEvents(prev => (prev.length === 0 ? prev : []));
      setLast(undefined);
      setError(null);

      const close = openStream<TData, RequestParamsType>(
        endpoint,
        params,
        streamOptions,
        {
          onStatusChange: setStatus,
          onEvent: event => {
            setLast(event);
            const keep = keepRef.current;
            if (keep > 0) {
              setEvents(prev =>
                prev.length < keep
                  ? [...prev, event]
                  : [...prev.slice(prev.length - keep + 1), event],
              );
            }
            callbacks.current.onEvent?.(event);
          },
          onDone: event => callbacks.current.onDone?.(event),
          onError: err => {
            setError(err);
            callbacks.current.onError?.(err);
          },
        },
      );
      closeRef.current = close;

      return () => {
        closeRef.current = null;
        close();
      };
      // params сериализованы — ссылка на объект в каждом рендере новая.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [enabled, serializedParams, generation]);

    const close = useCallback(() => {
      closeRef.current?.();
      closeRef.current = null;
    }, []);

    const reconnect = useCallback(() => {
      setGeneration(g => g + 1);
    }, []);

    return {
      events,
      last,
      status,
      error,
      close,
      reconnect,
    };
  };
}
