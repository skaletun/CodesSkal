import { describe, expect, it } from 'vitest';
import { classifyActionRisk, normalizeAction, normalizeDecision, parseInstantCommand, parseComputerDecision, parseComputerVerification, StreamLineParser } from '../src/core/skaldeep/protocol.js';
import { WorkingMemory, trimHistory } from '../src/core/skaldeep/memory.js';
import { buildPlannerSystem } from '../src/core/skaldeep/prompt.js';
import { redactAction } from '../src/core/skaldeep/audit.js';

describe('SkalDeep protocol (rewritten backend)', () => {
  it('accepts all common action dialects and rejects meaningless actions', () => {
    expect(normalizeAction({ type: 'left_click', x: '101', y: 900 })).toMatchObject({ type: 'click', x: 101, y: 900 });
    expect(normalizeAction({ verb: 'press_key', key: 'ENTER' })).toMatchObject({ type: 'key', key: 'ENTER' });
    expect(normalizeAction({ type: 'hotkey', key: 'CTRL+C' })).toMatchObject({ type: 'hotkey', keys: ['CTRL', 'C'] });
    expect(normalizeAction({ type: 'drag_and_drop', x: 100, y: 200, to_x: 300, to_y: 400 })).toMatchObject({ type: 'drag', toX: 300, toY: 400 });
    expect(normalizeAction({ type: 'scroll_down', amount: '-4', x: 500, y: 500 })).toMatchObject({ type: 'scroll', direction: 'down', amount: -4 });
    expect(normalizeAction({ type: 'inspect', x: 200, y: 300, width: 300, height: 120 })).toMatchObject({ type: 'inspect', w: 300, h: 120 });
    expect(normalizeAction({ type: 'type', text: '' })).toBeUndefined();
    expect(normalizeAction({ type: 'unknown_thing' })).toBeUndefined();
    // Clicking at current pointer without coordinates is allowed.
    expect(normalizeAction({ type: 'click' })).toMatchObject({ type: 'click' });
  });
  it('normalizes arrays and tolerates surrounding prose/fences; finish summary fallback', () => {
    expect(normalizeDecision({ action: [{ type: 'doubleclick', x: 10, y: 20 }, { type: 'complete', text: 'Готово.' }] }).actions.map((a) => a.type)).toEqual(['double_click', 'finish']);
    expect(parseComputerDecision('```json\n{"thought":"ok","actions":[{"type":"click","x":1,"y":2},],}\n```').decision?.actions[0]).toMatchObject({ type: 'click', x: 1, y: 2 });
    expect(parseComputerDecision('Беру инструмент.\n{"actions":[{"type":"finish","summary":"done"}]}').decision?.actions[0]).toMatchObject({ type: 'finish', summary: 'done' });
    expect(parseComputerDecision('no json').error).toBeTruthy();
  });
  it('extracts completed decisions from a stream before the full response ends', () => {
    const parser = new StreamLineParser();
    const chunks = ['{"thought":"иду","say":"Шаг 1",', '"actions":[{"type":"click","x":10,"y":20}]}', ' trailing ', '{"thought":"иду","actions":[{"type":"finish","summary":"Готово"}]}'];
    expect(parser.push(chunks[0])).toHaveLength(0);
    const first = parser.push(chunks[1]);
    expect(first).toHaveLength(1);
    expect(first[0].actions[0]).toMatchObject({ type: 'click', x: 10, y: 20 });
    expect(parser.push(chunks[2])).toHaveLength(0);
    const second = parser.push(chunks[3]);
    expect(second).toHaveLength(1);
    expect(second[0].actions[0]).toMatchObject({ type: 'finish', summary: 'Готово' });
  });
  it('safety gate catches consequential actions independent of model annotation', () => {
    expect(classifyActionRisk([{ type: 'type', text: 'Пароль123' }, { type: 'key', key: 'ENTER' }], 'risky')).toMatchObject({ risky: true, title: expect.stringContaining('Отправка') });
    expect(classifyActionRisk([{ type: 'type', text: 'my password is x' }], 'risky')).toMatchObject({ risky: true, title: expect.stringContaining('конфиденциальных') });
    expect(classifyActionRisk([{ type: 'hotkey', keys: ['SHIFT', 'DELETE'] }], 'risky')).toMatchObject({ risky: true, title: expect.stringContaining('Удаление') });
    expect(classifyActionRisk([{ type: 'click', x: 1, y: 1 }], 'risky', 'Оплатить заказ')).toMatchObject({ risky: true, risk: 'high' });
    expect(classifyActionRisk([{ type: 'click', x: 1, y: 1 }], 'risky', 'Открыть настройки')).toMatchObject({ risky: false });
    expect(classifyActionRisk([{ type: 'click', x: 1, y: 1, risk: 'medium', reason: 'Кнопка рядом с оплатой' }], 'risky')).toMatchObject({ risky: true });
    expect(classifyActionRisk([{ type: 'click', x: 1, y: 1 }], 'all')).toMatchObject({ risky: true });
    expect(classifyActionRisk([{ type: 'type', text: 'x' }, { type: 'key', key: 'ENTER' }], 'off')).toMatchObject({ risky: false });
  });
  it('instant grammar handles natural speech forms', () => {
    expect(parseInstantCommand('Прокрути вверх на 5')).toMatchObject({ actions: [{ type: 'scroll', direction: 'up', amount: 5 }] });
    expect(parseInstantCommand('продолжаем')).toMatchObject({ control: 'resume', controlOnly: true });
    expect(parseInstantCommand('абвгд')).toBeUndefined();
    expect(parseInstantCommand('сочетание CTRL+L')).toMatchObject({ actions: [{ type: 'hotkey', keys: ['CTRL', 'L'] }] });
    expect(parseInstantCommand('напечатай "hello world"')).toMatchObject({ actions: [{ type: 'type', text: 'hello world' }] });
  });
  it('parses verifier JSON with code fences and aliases', () => {
    expect(parseComputerVerification('\u0060\u0060\u0060json\n{"done":false,"reason":"Поле пустое"}\n\u0060\u0060\u0060')).toEqual({ done: false, reason: 'Поле пустое' });
    expect(parseComputerVerification('{"success":"true","note":"Видно результат"}')).toEqual({ done: true, reason: 'Видно результат' });
    expect(parseComputerVerification('не JSON')).toBeUndefined();
  });
  it('detects more natural speech variants in instant grammar', () => {
    expect(parseInstantCommand('нажми ENTER')).toMatchObject({ actions: [{ type: 'key', key: 'ENTER' }] });
    expect(parseInstantCommand('нажми ctrl+shift+t')).toMatchObject({ actions: [{ type: 'hotkey', keys: ['CTRL', 'SHIFT', 'T'] }] });
    expect(parseInstantCommand('введи "abc 123"')).toMatchObject({ actions: [{ type: 'type', text: 'abc 123' }] });
    expect(parseInstantCommand('прокрути вниз')).toMatchObject({ scroll: { direction: 'down', amount: 3 } });
    expect(parseInstantCommand('пауза')).toMatchObject({ control: 'pause', controlOnly: true });
    expect(parseInstantCommand('стоп')).toMatchObject({ control: 'stop', controlOnly: true });
    expect(parseInstantCommand('type a long email to john')).toBeUndefined();
  });
  it('working memory deduplicates consecutive entries and trims screenshot history', () => {
    const memory = new WorkingMemory(3);
    memory.add({ at: '1', kind: 'action', text: 'Клик выполнен', ok: true });
    memory.add({ at: '2', kind: 'action', text: 'Клик выполнен', ok: true });
    memory.add({ at: '3', kind: 'outcome', text: 'Экран изменился', ok: true });
    memory.add({ at: '4', kind: 'outcome', text: 'Экран не изменился', ok: false });
    expect(memory.snapshot()).toHaveLength(3);
    expect(memory.format()).toContain('Экран не изменился');
    const history: Array<{ role: 'user' | 'assistant'; content: string; parts?: Array<{ type: string; dataUrl?: string }> }> = [];
    for (let i = 0; i < 8; i++) {
      history.push({ role: 'user', content: `S${i}`, parts: [{ type: 'image', dataUrl: `data:image/jpeg;base64,${i}` }] });
      history.push({ role: 'assistant', content: `A${i}` });
    }
    trimHistory(history as never, 2, 20);
    expect(history.filter((h) => h.parts?.some((p) => p.type === 'image'))).toHaveLength(2);
    expect(history.at(-1)?.content).toBe('A7');
    expect(buildPlannerSystem('guide', { width: 1920, height: 1080 }, 'Будь краток')).toContain('GUIDE');
    expect(buildPlannerSystem('act', { width: 1280, height: 720 }, '')).toContain('1280×720');
    expect(redactAction('мой password: secret')).toBe('[секрет скрыт]');
    expect(redactAction('обычный текст')).toBe('обычный текст');
  });
});
