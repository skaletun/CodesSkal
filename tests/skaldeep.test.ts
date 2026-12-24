import { afterEach, describe, expect, it } from 'vitest';
import { SkalDeepEngine, normalizeDecision, parseComputerDecision, type SkalDeepComputer } from '../src/core/skaldeep.js';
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

  it('runs a real multi-step control loop, executes actions, narrates and finishes', async () => {
    const env = setupTestEnv();
    cleanups.push(env.cleanup);
    const config = defaultConfig();
    config.provider = 'deepseek';
    config.profiles.deepseek.apiKey = 'test-key';
    config.computer.stepDelayMs = 0;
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
});
