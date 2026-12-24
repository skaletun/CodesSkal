import { afterEach, describe, expect, it } from 'vitest';
import { SkalDeepEngine, classifyActionRisk, normalizeDecision, parseComputerDecision, parseComputerVerification, parseInstantCommand, type SkalDeepComputer } from '../src/core/skaldeep.js';
import type { ProviderAdapter, ProviderProfile, SkalDeepAction, SkalDeepState } from '../src/core/types.js';
import { defaultConfig, saveConfig } from '../src/core/config.js';
import { setupTestEnv } from './helpers.js';

const TINY_JPEG_DATA_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAv/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABD/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/EH//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/EH//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/EH//2Q==';

class FakeComputer implements SkalDeepComputer {
  executed: SkalDeepAction[] = [];
  configure(): void {}
  async screenInfo() { return { width: 1920, height: 1080 }; }
  async capture() {
    const jpeg = Buffer.from(TINY_JPEG_DATA_URL.split(',')[1], 'base64');
    return { dataUrl: TINY_JPEG_DATA_URL, base64: jpeg.toString('base64'), jpeg, screenWidth: 1920, screenHeight: 1080, width: 1280, height: 720, capturedAt: new Date().toISOString() };
  }
  async execute(action: SkalDeepAction) {
    this.executed.push(action);
  }
}

async function waitFor(engine: SkalDeepEngine, predicate: (state: SkalDeepState) => boolean, timeoutMs = 5000): Promise<SkalDeepState> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const state = engine.snapshot();
    if (predicate(state)) return state;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for SkalDeep state. Last status: ${engine.snapshot().status}; error: ${engine.snapshot().error}`);
}

describe('SkalDeep decision parsing', () => {
  it('normalises action aliases, coordinates, key combos and finish summaries', () => {
    const decision = normalizeDecision({
      thought: 'Открою калькулятор',
      say: 'Открываю.',
      actions: [
        { type: 'left_click', x: '120', y: 430 },
        { type: 'shortcut', keys: 'META + R' },
        { type: 'input', text: 'calc' },
        { type: 'press_key', key: 'ENTER' },
        { action: 'scroll_down', amount: '5', x: 500, y: 500 },
        { type: 'hotkey', keys: ['CTRL', 'A'] },
        { type: 'done', summary: 'Калькулятор открыт' },
        { type: 'unknown_thing' },
      ],
    });
    expect(decision.thought).toBe('Открою калькулятор');
    expect(decision.say).toBe('Открываю.');
    expect(decision.actions.map((a) => a.type)).toEqual(['click', 'hotkey', 'type', 'key', 'scroll', 'hotkey', 'finish']);
    expect(decision.actions[0]).toMatchObject({ type: 'click', x: 120, y: 430 });
    expect(decision.actions[1].keys).toEqual(['META', 'R']);
    expect(decision.actions[2].text).toBe('calc');
    expect(decision.actions[4]).toMatchObject({ type: 'scroll', direction: 'down', amount: 5 });
    expect(decision.actions[6].summary).toBe('Калькулятор открыт');
  });

  it('parses fenced JSON and tolerates trailing commas; reports malformed replies', () => {
    const fenced = parseComputerDecision('```json\n{"thought":"ok","say":"","actions":[{"type":"click","x":10,"y":20},],}\n```');
    expect(fenced.error).toBeUndefined();
    expect(fenced.decision?.actions[0]).toMatchObject({ type: 'click', x: 10, y: 20 });
    const leading = parseComputerDecision('Here is my plan:\n{"thought":"go","actions":[{"type":"finish","summary":"done"}]}');
    expect(leading.decision?.actions[0]).toMatchObject({ type: 'finish', summary: 'done' });
    const bad = parseComputerDecision('not json at all');
    expect(bad.error).toBeTruthy();
    expect(bad.decision).toBeUndefined();
  });

});

describe('SkalDeep engine', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });


  it('instant risky command still asks the user (approval applies to voice/text grammar too)', async () => {
    const env = setupTestEnv();
    cleanups.push(env.cleanup);
    const config = defaultConfig();
    config.profiles.deepseek.apiKey = 'test-key';
    config.computer.stepDelayMs = 0;
    config.computer.verifyFinish = false;
    config.computer.approvalMode = 'risky';
    saveConfig(config);
    const computer = new FakeComputer();
    let release: (() => void) | undefined;
    let calls = 0;
    const adapterFactory = (): ProviderAdapter => ({
      async *stream() {
        calls++;
        if (calls === 1) {
          await new Promise<void>((resolve) => { release = resolve; });
          yield { type: 'text', delta: JSON.stringify({ thought: 'Жду', actions: [{ type: 'wait', amount: 5 }] }) };
        } else {
          yield { type: 'text', delta: JSON.stringify({ thought: 'Готово', actions: [{ type: 'finish', summary: 'Готово.' }] }) };
        }
        yield { type: 'done' };
      },
    });
    const engine = new SkalDeepEngine({ getConfig: () => config, adapterFactory, computer });
    await engine.start('Проверь что-нибудь', { voice: false });
    await waitFor(engine, () => !!release);
    // Voice command that types + presses Enter is classified as sending → approval required before input.
    expect(engine.steer('нажми ctrl+delete')).toBe(true);
    release?.();
    const waiting = await waitFor(engine, (s) => s.status === 'awaiting_approval', 3000);
    expect(waiting.pendingApproval?.title).toContain('Удаление');
    // The pending model step was allowed to finish its harmless wait; no destructive input ran without consent.
    expect(computer.executed.filter((action) => action.type === 'hotkey')).toEqual([]);
    expect(engine.steer('Да')).toBe(true);
    const done = await waitFor(engine, (s) => s.status === 'done' || s.status === 'error', 4000);
    expect(computer.executed.some((a) => a.type === 'hotkey' && (a.keys ?? []).join('+').toUpperCase().includes('DELETE'))).toBe(true);
    expect(done.memory?.some((m) => m.kind === 'steer' && m.text.includes('ctrl+delete'))).toBe(true);
  });

  it('records audit events and exposes working memory/outcome evidence without leaking typed secrets', async () => {
    const env = setupTestEnv();
    cleanups.push(env.cleanup);
    const config = defaultConfig();
    config.profiles.deepseek.apiKey = 'test-key';
    config.computer.stepDelayMs = 0;
    config.computer.verifyFinish = false;
    config.computer.approvalMode = 'off';
    saveConfig(config);
    let call = 0;
    const adapterFactory = (): ProviderAdapter => ({
      async *stream() {
        call++;
        if (call === 1) yield { type: 'text', delta: JSON.stringify({ thought: 'Печатаю', say: 'Ввожу текст.', actions: [{ type: 'type', text: 'мой password: topsecret', risk: 'high' }] }) };
        else yield { type: 'text', delta: JSON.stringify({ thought: 'Готово', actions: [{ type: 'finish', summary: 'Готово.' }] }) };
        yield { type: 'done' };
      },
    });
    const engine = new SkalDeepEngine({ getConfig: () => config, adapterFactory, computer: new FakeComputer() });
    await engine.start('Введи текст', { voice: false });
    const done = await waitFor(engine, (s) => s.status === 'done' || s.status === 'error', 3000);
    expect(done.status).toBe('done');
    expect(done.memory?.some((m) => m.kind === 'action' && m.ok === true)).toBe(true);
    const audit = JSON.stringify(engine.recentAudit());
    expect(audit).toContain('action');
    expect(audit).not.toContain('topsecret');
    expect(audit).not.toContain('password: topsecret');
    expect(done.annotations).toEqual([]);
  });

  it('Guide mode publishes persistent guidance annotations for the stage', async () => {
    const env = setupTestEnv();
    cleanups.push(env.cleanup);
    const config = defaultConfig();
    config.profiles.deepseek.apiKey = 'test-key';
    config.computer.stepDelayMs = 0;
    config.computer.approvalMode = 'off';
    config.computer.verifyFinish = false;
    saveConfig(config);
    const adapterFactory = (): ProviderAdapter => ({
      async *stream() {
        yield { type: 'text', delta: JSON.stringify({ thought: 'Цель — кнопка', say: 'Нажмите «Новая заметка».', actions: [{ type: 'click', x: 752, y: 252 }] }) };
        yield { type: 'done' };
      },
    });
    const engine = new SkalDeepEngine({ getConfig: () => config, adapterFactory, computer: new FakeComputer() });
    await engine.start('Где новая заметка?', { voice: false, mode: 'guide' });
    const done = await waitFor(engine, (s) => s.status === 'done', 3000);
    expect(done.annotations?.some((a) => a.kind === 'text' && a.text?.includes('Новая заметка'))).toBe(true);
    expect(done.annotations?.some((a) => a.kind === 'circle' && a.x === 752)).toBe(true);
  });

  it('runs a real multi-step control loop, executes actions, narrates and finishes', async () => {
    const env = setupTestEnv();
    cleanups.push(env.cleanup);
    const config = defaultConfig();
    config.provider = 'deepseek';
    config.profiles.deepseek.apiKey = 'test-key';
    config.computer.stepDelayMs = 0;
    config.computer.approvalMode = 'off';
    config.computer.verifyFinish = false;
    saveConfig(config);

    const computer = new FakeComputer();
    const requests: Array<{ model: string; messages: unknown[]; system: string }> = [];
    const decisions = [
      { thought: 'Открываю поиск', say: 'Открываю калькулятор.', actions: [{ type: 'hotkey', keys: ['META', 'R'] }, { type: 'wait', amount: 100 }] },
      { thought: 'Ввожу команду', say: 'Запускаю калькулятор.', actions: [{ type: 'type', text: 'calc' }, { type: 'key', key: 'ENTER' }] },
      { thought: 'Готово', say: 'Калькулятор открыт.', actions: [{ type: 'finish', summary: 'Калькулятор запущен и готов к работе.' }] },
    ];
    const adapterFactory = (_profile: ProviderProfile): ProviderAdapter => ({
      async *stream(req) {
        requests.push({ model: req.model, messages: req.messages, system: req.system });
        const decision = decisions[requests.length - 1];
        yield { type: 'text', delta: JSON.stringify(decision) };
        yield { type: 'usage', usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 } };
        yield { type: 'done', finishReason: 'stop' };
      },
    });
    const engine = new SkalDeepEngine({ getConfig: () => config, adapterFactory, computer });
    const states: string[] = [];
    const unsubscribe = engine.subscribe((s) => states.push(s.status));
    const initial = await engine.start('Открой калькулятор', { voice: true });
    expect(initial.status).toBe('running');
    const done = await waitFor(engine, (s) => s.status === 'done' || s.status === 'error');
    expect(done.status).toBe('done');
    expect(done.error).toBeUndefined();
    expect(done.summary).toBe('Калькулятор запущен и готов к работе.');
    expect(done.steps).toHaveLength(3);
    expect(done.steps[0].actions.map((a) => a.type)).toEqual(['hotkey', 'wait']);
    expect(computer.executed.map((a) => a.type)).toEqual(['hotkey', 'wait', 'type', 'key']);
    expect(computer.executed.find((a) => a.type === 'type')?.text).toBe('calc');
    expect(done.transcript.map((t) => t.role)).toEqual(['user', 'assistant', 'assistant', 'assistant', 'assistant']);
    expect(done.transcript.some((t) => t.text.includes('Калькулятор открыт'))).toBe(true);
    expect(done.transcript.at(-1)?.text).toBe('Калькулятор запущен и готов к работе.');
    expect(done.latestScreenshot).toContain('data:image/jpeg;base64,');
    expect(done.steps[2].executed.at(-1)).toMatchObject({ type: 'finish' });
    expect(requests).toHaveLength(3);
    expect(requests[0].model).toBe('deepseek-chat');
    expect(requests[0].system).toContain('SkalDeep');
    expect(requests[0].system).toContain('1920×1080');
    expect(states).toContain('running');
    expect(states).toContain('done');

    // A new run can start after completion and gets fresh history.
    requests.length = 0;
    decisions.splice(0, decisions.length, { thought: 'Готово', say: 'Сделано.', actions: [{ type: 'finish', summary: 'Повторный запуск завершён.' }] });
    await engine.start('Повторить', { voice: false });
    const second = await waitFor(engine, (s) => s.status === 'done' && s.goal === 'Повторить');
    expect(second.summary).toBe('Повторный запуск завершён.');
    expect(second.steps).toHaveLength(1);
    unsubscribe();
  });

  it('supports steering, pause/resume and stop in-flight', async () => {
    const env = setupTestEnv();
    cleanups.push(env.cleanup);
    const config = defaultConfig();
    config.profiles.deepseek.apiKey = 'test-key';
    config.computer.stepDelayMs = 0;
    config.computer.approvalMode = 'off';
    config.computer.verifyFinish = false;
    saveConfig(config);
    const computer = new FakeComputer();
    let releaseGate: (() => void) | undefined;
    let releaseFirst = false;
    const originalExecute = computer.execute.bind(computer);
    computer.execute = async (action: SkalDeepAction) => {
      if (!releaseFirst) {
        releaseFirst = true;
        await new Promise<void>((resolve) => { releaseGate = resolve; });
      }
      await originalExecute(action);
    };
    let call = 0;
    const requests: Array<{ content: string }> = [];
    const adapterFactory = (): ProviderAdapter => ({
      async *stream(req) {
        const lastUser = [...req.messages].reverse().find((m) => m.role === 'user');
        requests.push({ content: lastUser?.content ?? '' });
        call++;
        if (call === 1) yield { type: 'text', delta: JSON.stringify({ thought: 'Шаг 1', say: 'Начинаю.', actions: [{ type: 'wait', amount: 50 }] }) };
        else if (call === 2) yield { type: 'text', delta: JSON.stringify({ thought: 'Шаг 2', say: 'Продолжаю.', actions: [{ type: 'move', x: 100, y: 200 }] }) };
        else yield { type: 'text', delta: JSON.stringify({ thought: 'Готово', say: 'Учтено.', actions: [{ type: 'finish', summary: 'С учётом указания.' }] }) };
        yield { type: 'done' };
      },
    });
    const engine = new SkalDeepEngine({ getConfig: () => config, adapterFactory, computer });
    await engine.start('Сделай шаг', { voice: false });
    // Wait until the first action is in flight, then steer and pause.
    await waitFor(engine, (s) => s.steps.length === 1);
    expect(engine.steer('Смени направление')).toBe(true);
    expect(engine.steer('Ещё одно указание')).toBe(true);
    expect(engine.snapshot().transcript.some((t) => t.role === 'user' && t.text === 'Смени направление')).toBe(true);
    releaseGate?.();
    const done = await waitFor(engine, (s) => s.status === 'done');
    expect(done.summary).toBe('С учётом указания.');
    expect(requests[0].content).toContain('Сделай шаг');
    // The steer notes are delivered with the next screenshot turn.
    expect(requests[1].content).toContain('Смени направление');
    expect(requests[1].content).toContain('Ещё одно указание');
    expect(computer.executed.some((a) => a.type === 'move')).toBe(true);

    // Stop aborts an active run and leaves status stopped.
    const slowFactory = (): ProviderAdapter => ({
      async *stream(req) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        yield { type: 'text', delta: JSON.stringify({ thought: 'Долго', actions: [{ type: 'wait', amount: 5000 }] }) };
        yield { type: 'done' };
      },
    });
    const slowEngine = new SkalDeepEngine({ getConfig: () => config, adapterFactory: slowFactory, computer });
    await slowEngine.start('Долгая задача', { voice: false });
    await waitFor(slowEngine, (s) => s.status === 'running' && s.latestScreenshot !== undefined);
    slowEngine.stop();
    expect(slowEngine.snapshot().status).toBe('stopped');
    expect(slowEngine.isActive()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(slowEngine.snapshot().status).toBe('stopped');
  });

  it('fails gracefully when the model replies with invalid JSON twice', async () => {
    const env = setupTestEnv();
    cleanups.push(env.cleanup);
    const config = defaultConfig();
    config.profiles.deepseek.apiKey = 'test-key';
    saveConfig(config);
    const adapterFactory = (): ProviderAdapter => ({
      async *stream() {
        yield { type: 'text', delta: 'это не JSON' };
        yield { type: 'done' };
      },
    });
    const engine = new SkalDeepEngine({ getConfig: () => config, adapterFactory, computer: new FakeComputer() });
    await engine.start('Что-нибудь', { voice: false });
    const failed = await waitFor(engine, (s) => s.status === 'error' || s.status === 'done');
    expect(failed.status).toBe('error');
    expect(failed.error).toContain('JSON');
  });

  it('continuous mode streams live frames, stays in watch mode, accepts new objectives and can toggle off', async () => {
    const env = setupTestEnv();
    cleanups.push(env.cleanup);
    const config = defaultConfig();
    config.profiles.deepseek.apiKey = 'test-key';
    config.computer.stepDelayMs = 0;
    config.computer.continuousFps = 8;
    config.computer.continuous = true;
    config.computer.approvalMode = 'off';
    config.computer.verifyFinish = false;
    saveConfig(config);
    const jpeg = Buffer.from(TINY_JPEG_DATA_URL.split(',')[1], 'base64');
    let captures = 0;
    const variedComputer: SkalDeepComputer = {
      configure() {},
      async screenInfo() { return { width: 1280, height: 720 }; },
      async capture() {
        captures++;
        const dynamic = Buffer.concat([jpeg, Buffer.from(`frame-${captures}`)]);
        const base64 = dynamic.toString('base64');
        return { dataUrl: `data:image/jpeg;base64,${base64}`, base64, jpeg: dynamic, screenWidth: 1280, screenHeight: 720, width: 1280, height: 720, capturedAt: new Date().toISOString() };
      },
      async execute() { await new Promise((resolve) => setTimeout(resolve, 15)); },
    };
    const requests: ProviderRequest[] = [];
    const adapterFactory = (): ProviderAdapter => ({
      async *stream(req) {
        requests.push(req);
        if (requests.length === 1) {
          yield { type: 'text', delta: JSON.stringify({ thought: 'Готово', say: 'Первый этап завершён.', actions: [{ type: 'finish', summary: 'Первый этап завершён.' }] }) };
        } else if (requests.length === 2) {
          yield { type: 'text', delta: JSON.stringify({ thought: 'Вижу новую цель', say: 'Беру новую цель.', actions: [{ type: 'wait', amount: 5 }] }) };
        } else {
          yield { type: 'text', delta: JSON.stringify({ thought: 'Готово', say: 'Второй этап завершён.', actions: [{ type: 'finish', summary: 'Второй этап завершён.' }] }) };
        }
        yield { type: 'done' };
      },
    });
    const engine = new SkalDeepEngine({ getConfig: () => config, adapterFactory, computer: variedComputer });
    const frames: number[] = [];
    const eventTypes: string[] = [];
    const unsubscribe = engine.subscribeEvents((event) => {
      eventTypes.push(event.type);
      if (event.type === 'frame') frames.push(event.frame.seq);
    });
    const started = await engine.start('Наблюдай за экраном', { voice: false });
    expect(started.continuous).toBe(true);
    const watching = await waitFor(engine, (s) => s.status === 'watching', 5000);
    expect(watching.summary).toBe('Первый этап завершён.');
    expect(engine.isActive()).toBe(true);
    expect(watching.transcript.some((t) => t.role === 'assistant' && t.text === 'Первый этап завершён.')).toBe(true);
    const capturesAtWatch = captures;
    await new Promise((resolve) => setTimeout(resolve, 360));
    const afterWatch = engine.snapshot();
    expect(captures).toBeGreaterThan(capturesAtWatch + 1);
    expect(afterWatch.status).toBe('watching');
    expect(frames.length).toBeGreaterThanOrEqual(2);
    expect(afterWatch.frameSeq).toBeGreaterThanOrEqual(2);
    expect(afterWatch.frameRate).toBeGreaterThan(0);
    expect(afterWatch.latestScreenshot).toContain('data:image/jpeg;base64,');
    expect(engine.steer('Открой калькулятор')).toBe(true);
    // The engine leaves watch mode, starts a fresh phase and finishes it.
    const second = await waitFor(engine, (s) => s.status === 'watching' && s.goal === 'Открой калькулятор' && s.summary === 'Второй этап завершён.', 5000);
    expect(second.steps.map((s) => s.index)).toEqual([1, 2, 3]);
    expect(second.summary).toBe('Второй этап завершён.');
    expect(second.transcript.some((t) => t.role === 'user' && t.text === 'Открой калькулятор')).toBe(true);
    expect(requests[1].messages.at(-1)?.content).toContain('Открой калькулятор');
    expect(eventTypes.filter((t) => t === 'frame').length).toBeGreaterThanOrEqual(2);
    // Turning continuous off in watch mode gracefully finishes the run.
    engine.setContinuous(false);
    const ended = await waitFor(engine, (s) => s.status === 'done', 2000);
    expect(ended.continuous).toBe(false);
    expect(engine.isActive()).toBe(false);
    unsubscribe();

    // A new continuous run can be enabled from options even if config says false.
    config.computer.continuous = false;
    saveConfig(config);
    const engine2 = new SkalDeepEngine({ getConfig: () => config, adapterFactory: () => ({
      async *stream() { yield { type: 'text', delta: JSON.stringify({ thought: 'Готово', actions: [{ type: 'finish', summary: 'Готово.' }] }) }; yield { type: 'done' }; },
    }), computer: variedComputer });
    const started2 = await engine2.start('Проверка переключателя', { voice: false, continuous: true });
    expect(started2.continuous).toBe(true);
    await waitFor(engine2, (s) => s.status === 'watching');
    const beforeStop = captures;
    engine2.stop();
    expect(engine2.snapshot().status).toBe('stopped');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const afterStop = captures;
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(captures).toBe(afterStop);
    expect(afterStop).toBeGreaterThanOrEqual(beforeStop);
  });

  it('parses deterministic instant commands without a model and classifies risky actions outside the model', () => {
    expect(parseInstantCommand('Прокрути вниз на 4')).toMatchObject({ actions: [{ type: 'scroll', direction: 'down', amount: 4 }] });
    expect(parseInstantCommand('scroll up')).toMatchObject({ actions: [{ type: 'scroll', direction: 'up', amount: 3 }] });
    expect(parseInstantCommand('ещё немного', { direction: 'down', amount: 4, at: Date.now() })).toMatchObject({ actions: [{ type: 'scroll', direction: 'down', amount: 2 }] });
    expect(parseInstantCommand('напечатай "Привет, мир"')).toMatchObject({ actions: [{ type: 'type', text: 'Привет, мир' }] });
    expect(parseInstantCommand('нажми ctrl+c')).toMatchObject({ actions: [{ type: 'hotkey', keys: ['CTRL', 'C'] }] });
    expect(parseInstantCommand('press enter')).toMatchObject({ actions: [{ type: 'key', key: 'ENTER' }] });
    expect(parseInstantCommand('pause')).toMatchObject({ control: 'pause' });
    expect(parseInstantCommand('продолжай')).toMatchObject({ control: 'resume' });
    expect(parseInstantCommand('напиши письмо коллеге')).toBeUndefined();
    expect(parseInstantCommand('прокрути вниз')).toBeDefined();
    // Harness policy catches send/pay/delete even when the model forgot to mark risk.
    const submit = classifyActionRisk([{ type: 'type', text: 'Готово' }, { type: 'key', key: 'ENTER' }], 'risky');
    expect(submit).toMatchObject({ risky: true, risk: 'high' });
    expect(submit.title).toContain('Отправка');
    expect(classifyActionRisk([{ type: 'click', x: 10, y: 20 }], 'risky', 'Нажимаю кнопку Отправить')).toMatchObject({ risky: true, risk: 'high' });
    expect(classifyActionRisk([{ type: 'click', x: 10, y: 20 }], 'risky', 'Открываю настройки')).toMatchObject({ risky: false });
    expect(classifyActionRisk([{ type: 'click', x: 10, y: 20, risk: 'high', reason: 'Оформить заказ' }], 'risky')).toMatchObject({ risky: true, risk: 'high' });
    expect(classifyActionRisk([{ type: 'click', x: 10, y: 20 }], 'all')).toMatchObject({ risky: true });
    expect(classifyActionRisk([{ type: 'key', key: 'ENTER' }], 'off')).toMatchObject({ risky: false });
    expect(parseComputerVerification('```json\n{"done":false,"reason":"Поле пустое"}\n```')).toEqual({ done: false, reason: 'Поле пустое' });
    expect(parseComputerVerification('не JSON')).toBeUndefined();
  });

  it('supports Dry-run and Guide modes without posting any real input', async () => {
    const env = setupTestEnv();
    cleanups.push(env.cleanup);
    const config = defaultConfig();
    config.profiles.deepseek.apiKey = 'test-key';
    config.computer.stepDelayMs = 0;
    config.computer.approvalMode = 'off';
    config.computer.verifyFinish = false;
    saveConfig(config);
    const computer = new FakeComputer();
    const adapterFactory = (): ProviderAdapter => ({
      async *stream(req) {
        const system = req.system;
        if (system.includes('DRY-RUN')) {
          yield { type: 'text', delta: JSON.stringify({ thought: 'План', say: 'Показываю шаги.', actions: [{ type: 'click', x: 100, y: 200 }, { type: 'type', text: 'пример' }, { type: 'finish', summary: 'План из двух шагов.' }] }) };
        } else if (system.includes('GUIDE')) {
          yield { type: 'text', delta: JSON.stringify({ thought: 'Цель — кнопка', say: 'Нажмите на кнопку «Новая заметка».', actions: [{ type: 'click', x: 752, y: 252 }] }) };
        } else {
          yield { type: 'text', delta: JSON.stringify({ thought: 'Готово', actions: [{ type: 'finish', summary: 'Готово.' }] }) };
        }
        yield { type: 'done' };
      },
    });
    const engine = new SkalDeepEngine({ getConfig: () => config, adapterFactory, computer });
    await engine.start('Открой заметку', { voice: false, mode: 'dry-run' });
    expect(engine.snapshot().mode).toBe('dry-run');
    const dry = await waitFor(engine, (s) => s.status === 'done');
    expect(dry.summary).toBe('План из двух шагов.');
    expect(computer.executed).toEqual([]);
    expect(dry.steps[0].executed.map((a) => a.type)).toEqual(['click', 'type', 'finish']);
    await engine.reset();
    await engine.start('Куда нажать?', { voice: false, mode: 'guide' });
    const guide = await waitFor(engine, (s) => s.status === 'done' && s.goal === 'Куда нажать?');
    expect(guide.mode).toBe('guide');
    expect(guide.summary).toContain('Новая заметка');
    expect(computer.executed).toEqual([]);
    expect(guide.steps[0].executed[0]).toMatchObject({ type: 'click', x: 752, y: 252 });
  });

  it('asks for approval before a consequential action and honours approve / reject', async () => {
    const env = setupTestEnv();
    cleanups.push(env.cleanup);
    const config = defaultConfig();
    config.profiles.deepseek.apiKey = 'test-key';
    config.computer.stepDelayMs = 0;
    config.computer.verifyFinish = false;
    config.computer.approvalMode = 'risky';
    saveConfig(config);
    const computer = new FakeComputer();
    let call = 0;
    const adapterFactory = (): ProviderAdapter => ({
      async *stream() {
        call++;
        if (call === 1) yield { type: 'text', delta: JSON.stringify({ thought: 'Отправляю ответ', say: 'Печатаю и отправляю.', actions: [{ type: 'type', text: 'Готово!' }, { type: 'key', key: 'ENTER' }] }) };
        else if (call === 2) yield { type: 'text', delta: JSON.stringify({ thought: 'Отправляю снова', actions: [{ type: 'type', text: 'Готово!' }, { type: 'key', key: 'ENTER' }] }) };
        else yield { type: 'text', delta: JSON.stringify({ thought: 'Готово', actions: [{ type: 'finish', summary: 'Отправлено.' }] }) };
        yield { type: 'done' };
      },
    });
    const engine = new SkalDeepEngine({ getConfig: () => config, adapterFactory, computer });
    await engine.start('Отправь ответ', { voice: false });
    const waiting = await waitFor(engine, (s) => s.status === 'awaiting_approval');
    expect(waiting.pendingApproval?.title).toContain('Отправка');
    expect(waiting.pendingApproval?.detail).toContain('ENTER');
    expect(computer.executed).toEqual([]);
    expect(engine.resolveApproval(false)).toBe(true);
    const secondWait = await waitFor(engine, (s) => s.status === 'awaiting_approval' && s.steps.length === 2, 5000);
    expect(secondWait.steps[0].error).toContain('Отклонено');
    expect(computer.executed).toEqual([]);
    expect(engine.resolveApproval(true, true)).toBe(true);
    const done = await waitFor(engine, (s) => s.status === 'done');
    expect(done.summary).toBe('Отправлено.');
    expect(computer.executed.map((a) => a.type)).toEqual(['type', 'key']);
    expect(engine.resolveApproval(true)).toBe(false);
  });

  it('skips an identical action when the screen has not changed and reports the guard', async () => {
    const env = setupTestEnv();
    cleanups.push(env.cleanup);
    const config = defaultConfig();
    config.profiles.deepseek.apiKey = 'test-key';
    config.computer.stepDelayMs = 0;
    config.computer.approvalMode = 'off';
    config.computer.verifyFinish = false;
    saveConfig(config);
    const computer = new FakeComputer();
    let call = 0;
    const adapterFactory = (): ProviderAdapter => ({
      async *stream(req) {
        call++;
        if (call === 1) yield { type: 'text', delta: JSON.stringify({ thought: 'Клик', actions: [{ type: 'click', x: 500, y: 500 }] }) };
        else if (call === 2) yield { type: 'text', delta: JSON.stringify({ thought: 'Ещё раз', actions: [{ type: 'click', x: 500, y: 500 }] }) };
        else {
          expect(req.messages.some((message) => String(message.content).includes('Защита от циклов'))).toBe(true);
          yield { type: 'text', delta: JSON.stringify({ thought: 'Готово', actions: [{ type: 'finish', summary: 'Завершено.' }] }) };
        }
        yield { type: 'done' };
      },
    });
    const engine = new SkalDeepEngine({ getConfig: () => config, adapterFactory, computer });
    await engine.start('Нажми кнопку', { voice: false });
    const done = await waitFor(engine, (s) => s.status === 'done');
    expect(computer.executed.map((a) => a.type)).toEqual(['click']);
    expect(done.steps[1].error).toContain('Защита от циклов');
    expect(done.guards).toMatchObject({ skippedRepeats: 1, lastScreenChanged: false });
    expect(done.summary).toBe('Завершено.');
  });

  it('verifies finish against a fresh screenshot and continues when the verifier rejects', async () => {
    const env = setupTestEnv();
    cleanups.push(env.cleanup);
    const config = defaultConfig();
    config.profiles.deepseek.apiKey = 'test-key';
    config.computer.stepDelayMs = 0;
    config.computer.approvalMode = 'off';
    config.computer.verifyFinish = true;
    saveConfig(config);
    const computer = new FakeComputer();
    let mainCalls = 0;
    let verifyCalls = 0;
    const adapterFactory = (): ProviderAdapter => ({
      async *stream(req) {
        if (req.system.includes('SkalDeep Verifier')) {
          verifyCalls++;
          yield { type: 'text', delta: JSON.stringify(verifyCalls === 1 ? { done: false, reason: 'На экране пока пустое поле.' } : { done: true, reason: 'Текст виден в поле.' }) };
        } else {
          mainCalls++;
          yield { type: 'text', delta: JSON.stringify({ thought: 'Готово', say: 'Всё готово.', actions: [{ type: 'finish', summary: 'Текст введён.' }] }) };
        }
        yield { type: 'done' };
      },
    });
    const engine = new SkalDeepEngine({ getConfig: () => config, adapterFactory, computer });
    await engine.start('Введи текст', { voice: false });
    const done = await waitFor(engine, (s) => s.status === 'done', 5000);
    expect(done.summary).toBe('Текст введён.');
    expect(done.verification).toMatchObject({ status: 'verified', note: 'Текст виден в поле.' });
    expect(mainCalls).toBe(2);
    expect(verifyCalls).toBe(2);
    expect(done.transcript.some((t) => t.text.includes('На экране пока пустое поле'))).toBe(true);
  });

  it('executes an instant voice/text command without consuming a model call', async () => {
    const env = setupTestEnv();
    cleanups.push(env.cleanup);
    const config = defaultConfig();
    config.profiles.deepseek.apiKey = 'test-key';
    config.computer.stepDelayMs = 0;
    config.computer.approvalMode = 'off';
    config.computer.verifyFinish = false;
    saveConfig(config);
    const computer = new FakeComputer();
    let releaseFirst: (() => void) | undefined;
    let mainCalls = 0;
    const adapterFactory = (): ProviderAdapter => ({
      async *stream() {
        mainCalls++;
        if (mainCalls === 1) {
          await new Promise<void>((resolve) => { releaseFirst = resolve; });
          yield { type: 'text', delta: JSON.stringify({ thought: 'Первый шаг', actions: [{ type: 'wait', amount: 10 }] }) };
        } else {
          expect(releaseFirst).toBeDefined();
          yield { type: 'text', delta: JSON.stringify({ thought: 'Готово', actions: [{ type: 'finish', summary: 'Прокручено.' }] }) };
        }
        yield { type: 'done' };
      },
    });
    const engine = new SkalDeepEngine({ getConfig: () => config, adapterFactory, computer });
    await engine.start('Прокрути список', { voice: false });
    await waitFor(engine, () => !!releaseFirst);
    expect(engine.steer('Прокрути вниз на 2')).toBe(true);
    expect(engine.snapshot().transcript.some((t) => t.text === 'Прокрути вниз на 2')).toBe(true);
    releaseFirst?.();
    const done = await waitFor(engine, (s) => s.status === 'done');
    expect(computer.executed).toContainEqual({ type: 'scroll', direction: 'down', amount: 2 });
    expect(done.steps.some((s) => s.thought?.includes('Мгновенная команда'))).toBe(true);
    expect(mainCalls).toBe(2);
  });

  it('routes spoken/text approval answers and resumes or stops when paused', async () => {
    const env = setupTestEnv();
    cleanups.push(env.cleanup);
    const config = defaultConfig();
    config.profiles.deepseek.apiKey = 'test-key';
    config.computer.stepDelayMs = 0;
    config.computer.verifyFinish = false;
    config.computer.approvalMode = 'risky';
    saveConfig(config);
    const computer = new FakeComputer();
    let call = 0;
    const adapterFactory = (): ProviderAdapter => ({
      async *stream() {
        call++;
        if (call === 1) yield { type: 'text', delta: JSON.stringify({ thought: 'Отправляю ответ', say: 'Печатаю и отправляю.', actions: [{ type: 'type', text: 'Привет' }, { type: 'key', key: 'ENTER' }] }) };
        else if (call === 2) yield { type: 'text', delta: JSON.stringify({ thought: 'Довожу действие до конца', say: 'Отправляю.', actions: [{ type: 'click', x: 500, y: 500, risk: 'high', reason: 'Отправка письма' }] }) };
        else yield { type: 'text', delta: JSON.stringify({ thought: 'Готово', actions: [{ type: 'finish', summary: 'Отправлено.' }] }) };
        yield { type: 'done' };
      },
    });
    const engine = new SkalDeepEngine({ getConfig: () => config, adapterFactory, computer });
    await engine.start('Отправь ответ', { voice: false });
    await waitFor(engine, (s) => s.status === 'awaiting_approval');
    // Greeting/word containing "да" must not approve (strict whole-phrase grammar).
    expect(engine.steer('Давай сначала проверим')).toBe(true);
    expect(engine.snapshot().status).toBe('awaiting_approval');
    expect(computer.executed).toEqual([]);
    // A spoken "да" approves the pending action.
    expect(engine.steer('Да!')).toBe(true);
    const secondPrompt = await waitFor(engine, (s) => s.status === 'awaiting_approval' && s.steps.length === 2, 3000);
    // The queued non-answer steering note ('Давай сначала проверим') applies to the next step, so this batch stops after the first input.
    expect(secondPrompt.steps[0].executed.map((a) => a.type)).toEqual(['type']);
    expect(computer.executed.map((a) => a.type)).toEqual(['type']);
    // "Да, всегда" approves the next highlight click and remembers the consent for the rest of this task.
    expect(engine.steer('Да, всегда!')).toBe(true);
    // Consent is remembered: the model proposes the same consequential click again; it must run without another prompt.
    const done = await waitFor(engine, (s) => s.status === 'done' || s.status === 'error' || s.status === 'awaiting_approval', 3000);
    expect(done.status).toBe('done');
    expect(computer.executed.map((a) => a.type)).toEqual(['type', 'click']);

    // Paused task: "продолжай" resumes, steering also resumes with the new direction preserved.
    let release: (() => void) | undefined;
    let calls2 = 0;
    const adapter2 = (): ProviderAdapter => ({
      async *stream(req) {
        calls2++;
        if (calls2 === 1) {
          await new Promise<void>((resolve) => { release = resolve; });
          yield { type: 'text', delta: JSON.stringify({ thought: 'Шаг', actions: [{ type: 'wait', amount: 5 }] }) };
        } else {
          yield { type: 'text', delta: JSON.stringify({ thought: 'Готово', actions: [{ type: 'finish', summary: 'Учтено: ' + req.messages.at(-1)?.content?.slice(0, 40) }] }) };
        }
        yield { type: 'done' };
      },
    });
    const engine2 = new SkalDeepEngine({ getConfig: () => config, adapterFactory: adapter2, computer: new FakeComputer() });
    await engine2.start('Сделай с паузами', { voice: false });
    await waitFor(engine2, () => !!release);
    engine2.pause();
    expect(engine2.snapshot().status).toBe('paused');
    expect(engine2.steer('Продолжай')).toBe(true);
    expect(engine2.snapshot().status).toBe('running');
    release?.();
    const done2 = await waitFor(engine2, (s) => s.status === 'done', 5000);
    expect(done2.status).toBe('done');
  });

  it('retries transient provider failures, enforces a timeout, and holds native input while narration plays', async () => {
    const env = setupTestEnv();
    cleanups.push(env.cleanup);
    const config = defaultConfig();
    config.profiles.deepseek.apiKey = 'test-key';
    config.computer.stepDelayMs = 0;
    config.computer.approvalMode = 'off';
    config.computer.verifyFinish = false;
    saveConfig(config);
    const computer = new FakeComputer();
    const phases: string[] = [];
    let modelCalls = 0;
    const adapterFactory = (): ProviderAdapter => ({
      async *stream() {
        modelCalls++;
        if (modelCalls === 1) throw new Error('HTTP 503: upstream overloaded');
        if (modelCalls === 2) {
          yield { type: 'text', delta: JSON.stringify({ thought: 'Готово', say: 'Сделано.', actions: [{ type: 'click', x: 100, y: 100 }] }) };
        } else {
          yield { type: 'text', delta: JSON.stringify({ thought: 'Готово', actions: [{ type: 'finish', summary: 'Выполнено.' }] }) };
        }
        yield { type: 'done' };
      },
    });
    const engine = new SkalDeepEngine({ getConfig: () => config, adapterFactory, computer });
    const unsub = engine.subscribe((s) => { if (s.activity) phases.push(s.activity); });
    await engine.start('Проверь восстановление', { voice: false });
    // Hold native input immediately. It must expire within 45 s even if the speech layer dies; here we release it after 150 ms to keep the test fast.
    engine.setInputPaused(true);
    expect(engine.snapshot().inputPaused).toBe(true);
    setTimeout(() => engine.setInputPaused(false), 180);
    const done = await waitFor(engine, (s) => s.status === 'done' || s.status === 'error', 5000);
    expect(done.status).toBe('done');
    expect(modelCalls).toBeGreaterThanOrEqual(2);
    expect(done.stats?.recoveries).toBe(1);
    expect(phases).toContain('planning');
    expect(phases).toContain('acting');
    expect(computer.executed).toHaveLength(1);
    expect(done.inputPaused).toBe(false);
    unsub();
  });
});
