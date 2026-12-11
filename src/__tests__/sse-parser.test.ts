import { describe, expect, it } from 'vitest';

import { SseParser } from '../stream/sse-parser';

describe('SseParser', () => {
  it('разбирает событие с event, id и data', () => {
    const parser = new SseParser();
    const messages = parser.push('id: 7\nevent: step\ndata: {"a":1}\n\n');

    expect(messages).toMatchObject([
      { id: '7', event: 'step', data: '{"a":1}' },
    ]);
    expect(parser.lastEventId).toBe('7');
  });

  it('без event — тип message', () => {
    expect(new SseParser().push('data: hi\n\n')).toMatchObject([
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
    expect(parser.push('\n')).toMatchObject([{ event: 'answer', data: '1' }]);
  });

  it('понимает \\r\\n и \\r, в том числе \\r\\n на стыке кусков', () => {
    const parser = new SseParser();
    expect(parser.push('data: x\r')).toEqual([]);
    expect(parser.push('\n\r\n')).toMatchObject([
      { event: 'message', data: 'x' },
    ]);
    // Одиночный \r в самом конце куска ждёт следующий: вдруг это \r\n.
    const crOnly = new SseParser();
    expect(crOnly.push('data: y\r\r')).toEqual([]);
    expect(crOnly.push(': ping')).toMatchObject([
      { event: 'message', data: 'y' },
    ]);
  });

  it('пропускает комментарии-пинги', () => {
    expect(new SseParser().push(': ping\n\n: ping\ndata: z\n\n')).toMatchObject(
      [{ event: 'message', data: 'z' }],
    );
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
    expect(parser.push('retry: soon\nfoo: bar\ndata: q\n\n')).toMatchObject([
      { event: 'message', data: 'q' },
    ]);
    expect(parser.retry).toBeUndefined();
  });

  it('пробел после двоеточия срезается только один', () => {
    expect(new SseParser().push('data:  два\n\n')[0]?.data).toBe(' два');
  });

  it('срезает BOM в начале соединения', () => {
    const parser = new SseParser();
    expect(parser.push('\uFEFFid: 1\ndata: a\n\n')).toMatchObject([
      { id: '1', event: 'message', data: 'a' },
    ]);
  });

  it('BOM срезается и после reset(), но не посреди потока', () => {
    const parser = new SseParser();
    parser.push('data: a\n\n');
    expect(parser.push('\uFEFFdata: b\n\n')).toEqual([]);
    parser.reset();
    expect(parser.push('\uFEFFdata: c\n\n')).toMatchObject([
      { event: 'message', data: 'c' },
    ]);
  });

  it('end() дочитывает хвостовой \\r; недописанное событие отбрасывается', () => {
    const parser = new SseParser();
    expect(parser.push('data: a\r\r')).toEqual([]);
    expect(parser.end()).toMatchObject([{ event: 'message', data: 'a' }]);
    const unfinished = new SseParser();
    unfinished.push('data: b\n');
    expect(unfinished.end()).toEqual([]);
  });

  it('большой кусок с тысячами строк разбирается быстро', () => {
    const chunk = 'data: x\n\n'.repeat(50_000);
    const started = Date.now();
    expect(new SseParser().push(chunk)).toHaveLength(50_000);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('hasOwnId — только у событий со своей строкой id:', () => {
    const messages = new SseParser().push('id: 1\ndata: a\n\ndata: b\n\n');
    expect(messages.map(m => [m.id, m.hasOwnId])).toEqual([
      ['1', true],
      ['1', false],
    ]);
  });

  it('длинная строка многими кусками — линейно', () => {
    const parser = new SseParser();
    const piece = 'x'.repeat(1000);
    const started = Date.now();
    expect(parser.push('data: ')).toEqual([]);
    for (let i = 0; i < 2000; i++) expect(parser.push(piece)).toEqual([]);
    const messages = parser.push('\n\n');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(messages[0]?.data).toHaveLength(2_000_000);
  });

  it('хвост на \\r и следующий кусок без перевода строки — событие сразу', () => {
    const parser = new SseParser();
    expect(parser.push('data: y\r\r')).toEqual([]);
    expect(parser.push(': ping')).toMatchObject([{ data: 'y' }]);
  });

  it('end() дочитывает пустую строку на \\r после накопленных кусков', () => {
    const parser = new SseParser();
    expect(parser.push('data: ')).toEqual([]);
    expect(parser.push('q')).toEqual([]);
    expect(parser.push('\n\r')).toEqual([]);
    expect(parser.end()).toMatchObject([{ data: 'q' }]);
  });
});
