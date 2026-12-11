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
  /**
   * В событии была своя строка `id:`. Без неё `id` унаследован от
   * предыдущего события и повтором его считать нельзя.
   */
  hasOwnId: boolean;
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

  /** Недоразобранный хвост — с последнего конца строки. */
  private buffer = '';
  /**
   * Куски без конца строки, ещё не приклеенные к buffer. Склеиваем один
   * раз, когда придёт конец строки: длинная строка многими кусками иначе
   * копировалась бы целиком на каждом куске (квадратично на Hermes).
   */
  private pending: string[] = [];
  private data: string[] = [];
  private event = '';
  /** «Last event ID buffer» спецификации: переживает события и переподключения. */
  private idBuffer: string | undefined;
  /** В текущем событии встретилась строка `id:`. */
  private idInEvent = false;

  /** Начало соединения: первый символ может быть BOM, который надо срезать. */
  private atStart = true;

  /**
   * Новое соединение: недочитанное событие выбрасывается (сервер пришлёт
   * его заново после `Last-Event-ID`), а id и retry остаются.
   */
  reset(): void {
    this.buffer = '';
    this.pending = [];
    this.data = [];
    this.event = '';
    this.idBuffer = this.lastEventId;
    this.idInEvent = false;
    this.atStart = true;
  }

  push(chunk: string): SseMessage[] {
    if (this.atStart && chunk !== '') {
      this.atStart = false;
      // Спецификация: BOM в начале потока срезается.
      if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
    }
    if (chunk === '') return [];

    // Нет конца строки — просто копим. Исключение: хвост на `\r` — тогда
    // этот кусок решает, был ли то `\r\n` или одиночный `\r`.
    const hasBreak = chunk.includes('\n') || chunk.includes('\r');
    if (
      !hasBreak &&
      !(this.pending.length === 0 && this.buffer.endsWith('\r'))
    ) {
      this.pending.push(chunk);
      return [];
    }

    const buffer = this.drain() + chunk;
    const messages: SseMessage[] = [];
    const lineEnd = /\r\n|\r|\n/g;
    let pos = 0;

    // Идём по индексу и режем остаток один раз в конце.
    for (;;) {
      lineEnd.lastIndex = pos;
      const match = lineEnd.exec(buffer);
      if (match === null) break;

      // `\r` в самом конце буфера может быть первой половиной `\r\n` —
      // ждём следующий кусок (или end()), иначе вышла бы лишняя пустая строка.
      if (match[0] === '\r' && match.index === buffer.length - 1) break;

      const message = this.processLine(buffer.slice(pos, match.index));
      pos = match.index + match[0].length;
      if (message !== null) messages.push(message);
    }

    this.buffer = pos === 0 ? buffer : buffer.slice(pos);
    return messages;
  }

  /** buffer + накопленные куски, одной склейкой. */
  private drain(): string {
    if (this.pending.length === 0) return this.buffer;
    const joined = this.buffer + this.pending.join('');
    this.pending = [];
    return joined;
  }

  /**
   * Соединение закрыто: хвостовой `\r` уже точно конец строки. Событие
   * без завершающей пустой строки по спецификации отбрасывается.
   */
  end(): SseMessage[] {
    this.buffer = this.drain();
    if (!this.buffer.endsWith('\r')) return [];
    const line = this.buffer.slice(0, -1);
    this.buffer = '';
    const message = this.processLine(line);
    return message === null ? [] : [message];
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
        if (!value.includes('\u0000')) {
          this.idBuffer = value;
          this.idInEvent = true;
        }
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
      hasOwnId: this.idInEvent,
    };
    if (this.lastEventId !== undefined && this.lastEventId !== '') {
      message.id = this.lastEventId;
    }

    this.data = [];
    this.event = '';
    this.idInEvent = false;

    return hasData ? message : null;
  }
}
