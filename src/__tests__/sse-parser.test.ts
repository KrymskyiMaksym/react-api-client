import { describe, expect, it } from 'vitest';

import { SseParser } from '../stream/sse-parser';

describe('SseParser', () => {
  it('разбирает событие с event, id и data', () => {
    const parser = new SseParser();
    const messages = parser.push('id: 7\nevent: step\ndata: {"a":1}\n\n');

    expect(messages).toEqual([{ id: '7', event: 'step', data: '{"a":1}' }]);
    expect(parser.lastEventId).toBe('7');
  });

  it('без event — тип message', () => {
    expect(new SseParser().push('data: hi\n\n')).toEqual([
      { event: 'message', data: 'hi' },
    ]);
  });

  it('склеивает многострочный data через \\n', () => {
    expect(new SseParser().push('data: a\ndata: b\n\n')[0]?.data).toBe('a\nb');
  });

  it('собирает событие из кусков, разорванных посреди строки', () => {
    const parser = new SseParser();
    expect(parser.push('event: an')).toEqual([]);
    expect(parser.push('swer\nda')).toEqual([]);
    expect(parser.push('ta: 1\n')).toEqual([]);
    expect(parser.push('\n')).toEqual([{ event: 'answer', data: '1' }]);
  });

  it('понимает \\r\\n и \\r, в том числе \\r\\n на стыке кусков', () => {
    const parser = new SseParser();
    expect(parser.push('data: x\r')).toEqual([]);
    expect(parser.push('\n\r\n')).toEqual([{ event: 'message', data: 'x' }]);
    // Одиночный \r в самом конце куска ждёт следующий: вдруг это \r\n.
    const crOnly = new SseParser();
    expect(crOnly.push('data: y\r\r')).toEqual([]);
    expect(crOnly.push(': ping')).toEqual([{ event: 'message', data: 'y' }]);
  });

  it('пропускает комментарии-пинги', () => {
    expect(new SseParser().push(': ping\n\n: ping\ndata: z\n\n')).toEqual([
      { event: 'message', data: 'z' },
    ]);
  });

  it('без data событие не отправляется, но id и retry запоминаются', () => {
    const parser = new SseParser();
    expect(parser.push('id: 3\nretry: 2500\n\n')).toEqual([]);
    expect(parser.lastEventId).toBe('3');
    expect(parser.retry).toBe(2500);
  });

  it('id наследуется следующими событиями без своего id', () => {
    const parser = new SseParser();
    const messages = parser.push('id: 1\ndata: a\n\ndata: b\n\n');
    expect(messages.map(m => m.id)).toEqual(['1', '1']);
  });

  it('игнорирует нечисловой retry и неизвестные поля', () => {
    const parser = new SseParser();
    expect(parser.push('retry: soon\nfoo: bar\ndata: q\n\n')).toEqual([
      { event: 'message', data: 'q' },
    ]);
    expect(parser.retry).toBeUndefined();
  });

  it('пробел после двоеточия срезается только один', () => {
    expect(new SseParser().push('data:  два\n\n')[0]?.data).toBe(' два');
  });
});
