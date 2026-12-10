/**
 * Одно сообщение Server-Sent Events, как его описывает спецификация
 * (https://html.spec.whatwg.org/multipage/server-sent-events.html).
 */
export type SseMessage = {
  /** lastEventId на момент сообщения (из `id:` этого или предыдущего). */
  id?: string;
  /** `event:`; без него — `'message'`. */
  event: string;
  /** Строки `data:`, склеенные через `\n`. */
  data: string;
};

/**
 * Инкрементальный парсер SSE: принимает куски текста в том виде, как их
 * отдаёт сеть (строка может разорваться посередине), и возвращает готовые
 * сообщения.
 *
 * Поведение по спецификации: конец строки — `\n`, `\r\n` или `\r`;
 * строки с `:` — комментарии (пинги сервера); событие отправляется, только
 * если в нём был хоть один `data:`; `id:` и `retry:` действуют и без
 * `data:` — их видно через {@link lastEventId} и {@link retry}.
 */
export class SseParser {
  /** Последний `id:` — его шлют в `Last-Event-ID` при переподключении. */
  lastEventId: string | undefined;
  /** Последний `retry:` в миллисекундах. */
  retry: number | undefined;

  private buffer = '';
  private data: string[] = [];
  private event = '';

  push(chunk: string): SseMessage[] {
    this.buffer += chunk;
    const messages: SseMessage[] = [];

    for (;;) {
      const match = /\r\n|\r|\n/.exec(this.buffer);
      if (match === null) break;

      // `\r` в самом конце буфера может быть первой половиной `\r\n` —
      // ждём следующий кусок, иначе получилась бы лишняя пустая строка.
      if (match[0] === '\r' && match.index === this.buffer.length - 1) break;

      const line = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);

      const message = this.processLine(line);
      if (message !== null) messages.push(message);
    }

    return messages;
  }

  private processLine(line: string): SseMessage | null {
    if (line === '') return this.dispatch();
    if (line.startsWith(':')) return null;

    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    switch (field) {
      case 'data':
        this.data.push(value);
        break;
      case 'event':
        this.event = value;
        break;
      case 'id':
        // Спецификация игнорирует id с NULL-символом.
        if (!value.includes('\u0000')) this.lastEventId = value;
        break;
      case 'retry':
        if (/^\d+$/.test(value)) this.retry = Number(value);
        break;
      default:
        break;
    }

    return null;
  }

  private dispatch(): SseMessage | null {
    const hasData = this.data.length > 0;
    const message: SseMessage = {
      event: this.event === '' ? 'message' : this.event,
      data: this.data.join('\n'),
    };
    if (this.lastEventId !== undefined) message.id = this.lastEventId;

    this.data = [];
    this.event = '';

    return hasData ? message : null;
  }
}
