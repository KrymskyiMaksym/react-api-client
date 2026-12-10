/**
 * Одно сообщение Server-Sent Events, как его описывает спецификация
 * (https://html.spec.whatwg.org/multipage/server-sent-events.html).
 */
export type SseMessage = {
  /**
   * lastEventId на момент сообщения (из `id:` этого или предыдущего
   * события). Пустой строки здесь не бывает — пустой `id:` сбрасывает id.
   */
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
 * если в нём был хоть один `data:`.
 *
 * `id:` попадает в {@link lastEventId} лишь когда событие дочитано до
 * пустой строки — иначе при обрыве посреди события `Last-Event-ID`
 * указал бы на событие, которого клиент не получил, и сервер продолжил
 * бы уже после него.
 */
export class SseParser {
  /**
   * Последний подтверждённый `id:` — его шлют в `Last-Event-ID` при
   * переподключении. `''` — сервер сбросил id пустым `id:`: заголовок
   * тогда не шлют.
   */
  lastEventId: string | undefined;
  /** Последний `retry:` в миллисекундах. */
  retry: number | undefined;

  private buffer = '';
  private data: string[] = [];
  private event = '';
  /** «Last event ID buffer» спецификации: переживает события и переподключения. */
  private idBuffer: string | undefined;

  /**
   * Новое соединение: недочитанное событие выбрасывается (сервер пришлёт
   * его заново после `Last-Event-ID`), а id и retry остаются.
   */
  reset(): void {
    this.buffer = '';
    this.data = [];
    this.event = '';
    this.idBuffer = this.lastEventId;
  }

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
        if (!value.includes('\u0000')) this.idBuffer = value;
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
    // По спецификации id фиксируется на пустой строке — даже без data.
    this.lastEventId = this.idBuffer;

    const hasData = this.data.length > 0;
    const message: SseMessage = {
      event: this.event === '' ? 'message' : this.event,
      data: this.data.join('\n'),
    };
    if (this.lastEventId !== undefined && this.lastEventId !== '') {
      message.id = this.lastEventId;
    }

    this.data = [];
    this.event = '';

    return hasData ? message : null;
  }
}
