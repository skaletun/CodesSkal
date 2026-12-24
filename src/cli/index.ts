#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import type { AgentEvent, AppConfig, ApprovalDecision, ApprovalRequest, Attachment, ModeDefinition, PluginManifest, Session } from '../core/types.js';
import { createRuntime, type AppRuntime } from '../server/context.js';
import { runAgent, quickCompletion } from '../core/agent.js';
import {
  getActiveProfile,
  getHomeDir,
  loadConfig,
  providerReadiness,
  redactKey,
  saveConfig,
} from '../core/config.js';
import { loadContext } from '../core/context.js';
import { checkMediaTools } from '../core/media/audio.js';
import { probeComputer } from '../core/computer.js';
import { getGitDiff, getGitStatus } from '../core/git.js';
import { writeFileAtomic, safeJsonParse, nowIso, truncate } from '../core/util.js';
import { makePalette, TerminalRenderer, printApproval, toolHint, type Palette } from './ui.js';
import { MarketplaceService } from '../core/marketplace.js';
import type { MarketplaceItem } from '../core/marketplace-types.js';

const VERSION = '0.6.1-latest.1';

function makeColors(argv: string[] = process.argv): Palette {
  const enabled = !!process.stdout.isTTY && !process.env.NO_COLOR && !argv.includes('--no-color');
  return makePalette(enabled);
}

function printHelp(c: Palette): void {
  const b = c.bold;
  const l = c.lime;
  console.log(`
${l('◆')} ${b('CodesSkal')} ${c.dim(`v${VERSION}`)} — локальный ИИ-агент для разработки

${b('ИСПОЛЬЗОВАНИЕ')}
  codeskal                         Интерактивный чат в терминале
  codeskal "задача"                Один запуск без вопросов (то же, что codeskal run)
  codeskal run [опции] "задача"    Выполнить задачу и выйти
  codeskal serve [опции]           Открыть веб-студию (Чат · Файлы · Диффы · SkalDeep)
  codeskal skaldeep [опции] "цель" Управление компьютером из терминала
  codeskal doctor [опции]          Проверить окружение, модель, ffmpeg, экран, MCP
  codeskal models                  Провайдеры, модели и готовность ключей
  codeskal config [get|set|path]   Настройки CodesSkal
  codeskal sessions [list|show|export|fork|delete]
  codeskal plugin [list|add|enable|disable|remove|example]
  codeskal marketplace [search|list|install|remove|installed]  Каталог MCP, навыков и плагинов

${b('RUN')}
  -C, --cwd <dir>        Рабочая папка (по умолчанию текущая)
  -m, --mode <id>        plan | agent | auto | ask | review | <свой режим>. По умолчанию auto
  -p, --profile <id>     Профиль провайдера (deepseek, openai, anthropic, ollama, …)
      --model <name>     Переопределить модель
  -s, --session <id>     Продолжить сессию
  -c, --continue         Продолжить последнюю сессию этой папки
      --max-steps <n>    Максимум шагов агента
      --json             Поток событий NDJSON (для скриптов)
      --no-color         Без ANSI-цветов

${b('SERVE')}
  --port <n> (по умолчанию 4317) · --host <addr> · --open · --no-open

${b('ПРИМЕРЫ')}
  codeskal "объясни архитектуру проекта и предложи, что улучшить"
  codeskal run --mode plan "спроектируй кэширование для API"
  codeskal run --mode auto "добавь тесты для парсера и запусти их"
  codeskal serve --open
  codeskal config set profiles.deepseek.apiKey sk-...
  codeskal plugin example release-kit

${c.dim('Ключи также читаются из DEEPSEEK_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY, OPENROUTER_API_KEY.')}
`);
}

function validateCwd(dir: string): string {
  const abs = path.resolve(dir);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    throw new Error(`Рабочая папка не найдена: ${abs}`);
  }
  return abs;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function askApprovalInteractive(palette: Palette, question: (prompt: string) => Promise<string>, request: ApprovalRequest): Promise<ApprovalDecision> {
  printApproval(palette, request);
  while (true) {
    let answer: string;
    try {
      answer = (await question(palette.lime('  Разрешить? [y] да · [n] нет · [a] всегда в этой сессии: '))).trim().toLowerCase();
    } catch {
      return { approved: false };
    }
    if (['y', 'yes', 'д', 'да'].includes(answer)) return { approved: true };
    if (['n', 'no', 'н', 'нет', ''].includes(answer)) return { approved: false };
    if (['a', 'always', 'в', 'всегда'].includes(answer)) return { approved: true, remember: true };
    output.write(palette.dim('  Ответьте y, n или a.\n'));
  }
}

async function runOneShot(argv: string[]): Promise<number> {
  const c = makeColors(argv);
  const flags: { cwd?: string; mode?: string; profile?: string; model?: string; session?: string; cont?: boolean; json?: boolean; maxSteps?: number; readOnly?: boolean; allowAll?: boolean; prompt: string[]; } = { prompt: [] };
  let passthrough = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (passthrough) {
      flags.prompt.push(arg);
    } else if (arg === '--') {
      passthrough = true;
    } else if (arg === '-C' || arg === '--cwd') {
      flags.cwd = argv[++i];
    } else if (arg.startsWith('--cwd=')) {
      flags.cwd = arg.slice(6);
    } else if (arg === '-m' || arg === '--mode') {
      flags.mode = argv[++i];
    } else if (arg.startsWith('--mode=')) {
      flags.mode = arg.slice(7);
    } else if (arg === '-p' || arg === '--profile') {
      flags.profile = argv[++i];
    } else if (arg.startsWith('--profile=')) {
      flags.profile = arg.slice(10);
    } else if (arg === '--model') {
      flags.model = argv[++i];
    } else if (arg.startsWith('--model=')) {
      flags.model = arg.slice(8);
    } else if (arg === '-s' || arg === '--session') {
      flags.session = argv[++i];
    } else if (arg === '-c' || arg === '--continue') {
      flags.cont = true;
    } else if (arg === '--json') {
      flags.json = true;
    } else if (arg === '--read-only' || arg === '--readonly') {
      flags.readOnly = true;
    } else if (arg === '--allow-all' || arg === '--yolo') {
      flags.allowAll = true;
    } else if (arg === '--max-steps') {
      flags.maxSteps = Number(argv[++i]);
    } else if (arg.startsWith('--max-steps=')) {
      flags.maxSteps = Number(arg.slice(12));
    } else if (arg === '--no-color') {
      // handled by makeColors
    } else if (arg === '-h' || arg === '--help') {
      printHelp(c);
      return 0;
    } else if (arg.startsWith('-') && arg !== '-') {
      output.write(c.yellow(`Неизвестный флаг: ${arg}\n`));
      return 2;
    } else {
      flags.prompt.push(arg);
    }
  }
  let promptText = flags.prompt.join(' ').trim();
  if (!promptText && !input.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of input) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    promptText = Buffer.concat(chunks).toString('utf8').trim();
  }
  if (!promptText) {
    output.write(c.yellow('Не указана задача.\n\n') + c.dim('Пример: codeskal run --mode auto "добавь тесты для парсера"\n'));
    return 2;
  }
  const runtime = createRuntime();
  runtime.reloadConfig();
  const baseCwd = validateCwd(flags.cwd || process.cwd());
  let session: Session | undefined;
  if (flags.session) {
    session = runtime.store.getSession(flags.session);
    if (!session) {
      output.write(c.red(`Сессия не найдена: ${flags.session}\n`));
      runtime.close();
      return 2;
    }
  } else if (flags.cont) {
    session = runtime.store.listSessions({ cwd: baseCwd, limit: 1 })[0];
    if (!session) output.write(c.dim('Предыдущих сессий в этой папке нет — начну новую.\n'));
  }
  const profileId = flags.profile || session?.provider || runtime.config.provider;
  const profile = getActiveProfile(runtime.config, profileId);
  const readiness = providerReadiness(profile);
  if (!readiness.ready) {
    output.write(c.red(`Провайдер ${profile.name} не готов: ${readiness.reason}\n`));
    output.write(c.dim(`Настройте ключ: codeskal config set profiles.${profile.id}.apiKey <ключ>  ·  или откройте codeskal serve → Настройки.\n`));
    runtime.close();
    return 2;
  }
  const mode = flags.mode || (flags.readOnly ? 'plan' : session?.mode || 'auto');
  const interactive = !!input.isTTY && !!output.isTTY;
  const rl = interactive && !flags.json ? readline.createInterface({ input, output }) : undefined;
  const renderer = new TerminalRenderer(c);
  const controller = new AbortController();
  let interrupted = false;
  const onSigint = () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    controller.abort();
    output.write(c.dim('\n  Останавливаю…\n'));
  };
  process.on('SIGINT', onSigint);
  if (!flags.json) output.write(`${c.dim('Запуск')} ${c.bold(profile.name)}/${flags.model || session?.model || profile.model} ${c.dim('· режим')} ${mode} ${c.dim('· папка')} ${session?.cwd || baseCwd}\n`);
  let approvalNoticeShown = false;
  const approve = async (request: ApprovalRequest): Promise<ApprovalDecision> => {
    if (flags.json) return { approved: false };
    if (rl) return askApprovalInteractive(c, (p) => rl.question(p), request);
    if (!approvalNoticeShown) {
      approvalNoticeShown = true;
      output.write(c.dim(`  Действие «${request.title}» не подтверждено: нет TTY. Используйте --mode auto или --read-only.\n`));
    }
    return { approved: false };
  };
  const emit = (event: AgentEvent) => {
    if (flags.json) output.write(`${JSON.stringify(event)}\n`);
    else renderer.onEvent(event);
  };
  let exitCode = 0;
  try {
    const result = await runAgent(runtime, {
      sessionId: session?.id,
      prompt: promptText,
      cwd: session?.cwd || baseCwd,
      mode,
      profileId: profile.id,
      model: flags.model || (session && session.provider === profile.id ? session.model : undefined) || profile.model,
      maxSteps: Number.isFinite(flags.maxSteps) ? flags.maxSteps : undefined,
      signal: controller.signal,
      emit,
      approve,
    });
    if (!flags.json) {
      renderer.finish();
      const usage = result.usage;
      if (usage) {
        output.write(c.dim(`  ${usage.inputTokens.toLocaleString('ru-RU')} → ${usage.outputTokens.toLocaleString('ru-RU')} токенов · сессия ${result.session.id.slice(-8)}${result.error ? ' · с ошибкой' : result.aborted ? ' · остановлено' : ''}\n`));
      }
    }
    if (result.error) exitCode = 1;
    if (result.aborted) exitCode = 130;
  } catch (error) {
    output.write(`${flags.json ? '' : c.red('Ошибка: ')}${errorText(error)}\n`);
    exitCode = 1;
  } finally {
    process.off('SIGINT', onSigint);
    rl?.close();
    runtime.close();
  }
  return exitCode;
}

interface ChatState {
  sessionId?: string;
  cwd: string;
  modeId?: string;
  profileId?: string;
  model?: string;
}

async function runChat(argv: string[]): Promise<number> {
  const c = makeColors(argv);
  let cwd: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '-C' || argv[i] === '--cwd') cwd = argv[++i];
    else if (argv[i].startsWith('--cwd=')) cwd = argv[i].slice(6);
    else if (argv[i] === '-h' || argv[i] === '--help') {
      printHelp(c);
      return 0;
    }
  }
  const runtime = createRuntime();
  runtime.reloadConfig();
  let state: ChatState = { cwd: validateCwd(cwd || process.cwd()) };
  const rl = readline.createInterface({ input, output, terminal: true, historySize: 200 });
  const question = (prompt: string) => rl.question(prompt);
  let running: AbortController | undefined;
  rl.on('SIGINT', () => {
    if (running) {
      running.abort();
    } else {
      output.write('\n');
      rl.close();
    }
  });

  const profileName = () => {
    const p = getActiveProfile(runtime.config, state.profileId);
    return `${p.name}/${state.model || p.model}`;
  };
  const modeName = () => {
    const ctx = loadContext(state.cwd, runtime.config);
    return ctx.modes.find((m) => m.id === state.modeId)?.name ?? state.modeId ?? runtime.config.agent.defaultMode;
  };

  output.write(`\n${c.lime('◆')} ${c.bold('CodesSkal')} ${c.dim(`v${VERSION}`)} ${c.dim('· локальный инженер-агент')}\n`);
  output.write(`${c.dim('  Папка:')} ${state.cwd}\n${c.dim('  Модель:')} ${profileName()} ${c.dim('· режим:')} ${modeName()}\n`);
  const activeProfile = getActiveProfile(runtime.config, state.profileId);
  const readiness = providerReadiness(activeProfile);
  if (!readiness.ready) {
    output.write(`${c.yellow('  ⚠')} ${activeProfile.name}: ${readiness.reason}\n${c.dim(`    Настройте: codeskal config set profiles.${activeProfile.id}.apiKey <ключ> или codeskal serve → Настройки.\n`)}\n`);
  } else {
    output.write(c.dim('  /help — команды · Ctrl+C — остановить ответ · /exit — выход\n\n'));
  }

  const printSessions = (search?: string) => {
    const sessions = runtime.store.listSessions({ search, cwd: state.cwd, limit: 15 });
    if (!sessions.length) {
      output.write(c.dim('  Сессий пока нет.\n'));
      return;
    }
    for (const s of sessions) {
      const active = s.id === state.sessionId ? c.lime('● ') : '  ';
      const when = new Date(s.updatedAt).toLocaleString('ru-RU', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
      output.write(`${active}${c.bold(s.id.slice(-10))}  ${truncate(s.title, 58, '…')}  ${c.dim(`${when} · ${s.mode}${s.messageCount ? ` · ${s.messageCount} сообщ.` : ''}`)}\n`);
    }
  };

  const handleSlash = async (line: string): Promise<boolean> => {
    const [rawName, ...restParts] = line.slice(1).split(/\s+/);
    const name = rawName.toLowerCase();
    const rest = restParts.join(' ').trim();
    switch (name) {
      case 'exit':
      case 'quit':
      case 'q':
        return false;
      case 'help':
        output.write(`
  ${c.bold('Команды CodesSkal')}
  /new                     Новая сессия
  /sessions [поиск]        Список сессий
  /resume <id>             Продолжить сессию (можно последние символы id)
  /mode [id]               Показать или сменить режим (plan, agent, auto, ask, review, …)
  /model [name]            Показать или сменить модель
  /profile [id]            Показать или сменить провайдера
  /cwd [path]              Показать или сменить рабочую папку (только без активной сессии)
  /diff [файл]             Показать незакоммиченные изменения (git diff)
  /status                  Текущая сессия, модель, режим, использование токенов
  /compact                 Сжать историю в краткое резюме (начинает новую ветку)
  /export [файл]           Экспортировать сессию в Markdown
  /clear                   Очистить экран
  /exit                    Выйти
  ${c.dim('Любая строка, начинающаяся с /, сначала ищется среди ваших команд из .codeskal/commands и плагинов.')}
`);
        return true;
      case 'new':
        state = { cwd: state.cwd, profileId: state.profileId, modeId: state.modeId, model: state.model };
        output.write(c.dim('  Начата новая сессия.\n'));
        return true;
      case 'sessions':
        printSessions(rest || undefined);
        return true;
      case 'resume': {
        if (!rest) {
          output.write(c.yellow('  Укажите id сессии: /resume <id>\n'));
          return true;
        }
        const sessions = runtime.store.listSessions({ limit: 500 });
        const found = sessions.find((s) => s.id === rest) ?? sessions.find((s) => s.id.endsWith(rest)) ?? sessions.find((s) => s.id.toLowerCase().includes(rest.toLowerCase()));
        if (!found) {
          output.write(c.red(`  Сессия «${rest}» не найдена. Список: /sessions\n`));
          return true;
        }
        state = { sessionId: found.id, cwd: found.cwd, modeId: found.mode, profileId: found.provider, model: found.model };
        output.write(`${c.lime('  ●')} ${c.bold(found.title)} ${c.dim(`· ${found.mode} · ${found.provider}/${found.model} · ${found.cwd}`)}\n`);
        return true;
      }
      case 'mode': {
        const ctx = loadContext(state.cwd, runtime.config);
        if (!rest) {
          for (const m of ctx.modes) output.write(`  ${m.id === (state.modeId || runtime.config.agent.defaultMode) ? c.lime('●') : ' '} ${c.bold(m.id.padEnd(9))} ${m.name} ${c.dim('— ' + m.description)}\n`);
          return true;
        }
        const mode = ctx.modes.find((m) => m.id === rest);
        if (!mode) {
          output.write(c.red(`  Неизвестный режим «${rest}». Доступны: ${ctx.modes.map((m) => m.id).join(', ')}\n`));
          return true;
        }
        state.modeId = mode.id;
        if (state.sessionId) runtime.store.updateSession(state.sessionId, { mode: mode.id });
        output.write(c.dim(`  Режим: ${mode.name} (${mode.permission})\n`));
        return true;
      }
      case 'model': {
        const p = getActiveProfile(runtime.config, state.profileId);
        if (!rest) {
          output.write(`  Модель: ${c.bold(state.model || p.model)} ${c.dim(`· профиль ${p.name}`)}\n  Подсказки: ${p.models.join(', ') || '—'}\n`);
          return true;
        }
        state.model = rest;
        if (state.sessionId) runtime.store.updateSession(state.sessionId, { model: rest });
        output.write(c.dim(`  Модель: ${rest}\n`));
        return true;
      }
      case 'profile': {
        if (!rest) {
          for (const p of Object.values(runtime.config.profiles)) {
            const r = providerReadiness(p);
            const active = p.id === (state.profileId || runtime.config.provider);
            output.write(`  ${active ? c.lime('●') : ' '} ${c.bold(p.id.padEnd(11))} ${p.name} ${c.dim(`· ${p.kind} · ${p.baseUrl} · ${r.ready ? 'готов' : r.reason}`)}\n`);
          }
          return true;
        }
        if (!runtime.config.profiles[rest]) {
          output.write(c.red(`  Профиль «${rest}» не найден. Доступны: ${Object.keys(runtime.config.profiles).join(', ')}\n`));
          return true;
        }
        state.profileId = rest;
        state.model = runtime.config.profiles[rest].model;
        if (state.sessionId) runtime.store.updateSession(state.sessionId, { provider: rest, model: state.model });
        output.write(c.dim(`  Профиль: ${runtime.config.profiles[rest].name} · модель ${state.model}\n`));
        return true;
      }
      case 'cwd': {
        if (!rest) {
          output.write(`  ${state.cwd}\n`);
          return true;
        }
        try {
          state.cwd = validateCwd(rest);
          state.sessionId = undefined;
          output.write(c.dim(`  Рабочая папка: ${state.cwd} (новая сессия)\n`));
        } catch (error) {
          output.write(c.red(`  ${errorText(error)}\n`));
        }
        return true;
      }
      case 'diff': {
        if (!getGitStatus(state.cwd).isRepo) {
          output.write(c.dim('  Папка не является git-репозиторием.\n'));
          return true;
        }
        const diff = getGitDiff(state.cwd, { file: rest || undefined });
        output.write(diff ? `${truncate(diff, 40_000)}\n` : c.dim('  Изменений нет.\n'));
        return true;
      }
      case 'status': {
        const s = state.sessionId ? runtime.store.getSession(state.sessionId) : undefined;
        output.write(`  Сессия: ${s ? `${s.id} · ${s.title}` : 'ещё не создана'}\n  Модель: ${profileName()} · режим: ${modeName()}\n  Папка: ${state.cwd}\n`);
        if (s?.meta.usage) output.write(`  Токены сессии: ${s.meta.usage.inputTokens.toLocaleString('ru-RU')} → ${s.meta.usage.outputTokens.toLocaleString('ru-RU')}\n`);
        return true;
      }
      case 'clear':
        output.write('\x1b[2J\x1b[H');
        return true;
      case 'export': {
        if (!state.sessionId) {
          output.write(c.dim('  Сессия ещё не создана.\n'));
          return true;
        }
        const session = runtime.store.getSession(state.sessionId);
        if (!session) return true;
        const messages = runtime.store.getMessages(session.id);
        const lines = [`# ${session.title}`, '', `Проект: \`${session.cwd}\` · модель: ${session.provider}/${session.model} · режим: ${session.mode}`, ''];
        for (const m of messages) {
          if (m.meta?.toolMedia) continue;
          if (m.role === 'user') lines.push('## Пользователь', '', m.content, '');
          else if (m.role === 'assistant') {
            if (m.meta?.error) { lines.push(`> ${m.content}`, ''); continue; }
            lines.push('## CodesSkal', '', m.content, '');
            for (const call of m.toolCalls ?? []) lines.push(`- Вызов \`${call.name}\`: \`${JSON.stringify(call.arguments).slice(0, 300)}\``);
            lines.push('');
          } else if (m.role === 'tool') lines.push(`<details><summary>${m.toolName}</summary>`, '', '```', m.content, '```', '', '</details>', '');
        }
        const target = path.resolve(rest || `${session.id}.md`);
        writeFileAtomic(target, `${lines.join('\n')}\n`);
        output.write(c.dim(`  Экспортировано: ${target}\n`));
        return true;
      }
      case 'compact': {
        if (!state.sessionId) {
          output.write(c.dim('  Нечего сжимать: сессия пуста.\n'));
          return true;
        }
        const session = runtime.store.getSession(state.sessionId);
        if (!session) return true;
        const p = getActiveProfile(runtime.config, state.profileId);
        const messages = runtime.store.getMessages(session.id).filter((m) => m.role === 'user' || (m.role === 'assistant' && !m.meta?.error && m.content)).slice(-30);
        if (messages.length < 2) {
          output.write(c.dim('  История ещё слишком короткая для сжатия.\n'));
          return true;
        }
        const transcriptText = messages.map((m) => `${m.role === 'user' ? 'Пользователь' : 'Агент'}: ${m.content}`).join('\n\n').slice(-40_000);
        output.write(c.dim('  Сжимаю историю…\n'));
        try {
          const summary = await quickCompletion(runtime, {
            profile: p,
            model: state.model || p.model,
            system: 'Ты сжимаешь историю диалога инженерного агента. Верни структурированное резюме на языке диалога: цель, принятые решения, изменённые файлы и пути, результаты проверок, открытые вопросы и следующие шаги. Не теряй конкретные имена файлов, команд и договорённостей.',
            messages: [{ role: 'user', content: `Сделай компактное, но полное резюме этой сессии:\n\n${transcriptText}` }],
            maxTokens: 2200,
          });
          const fork = runtime.store.createSession({
            title: `${session.title} — сжато`,
            cwd: session.cwd,
            provider: p.id,
            model: state.model || session.model,
            mode: state.modeId || session.mode,
            meta: { forkedFrom: session.id, compactedFrom: session.id },
          });
          runtime.store.addMessage(fork.id, {
            role: 'user',
            content: 'Краткое резюме предыдущей части сессии (контекст для продолжения):',
            meta: { expandedText: `Краткое резюме предыдущей части сессии. Продолжай работу с учётом этих договорённостей:\n\n${summary.text}` },
          });
          runtime.store.addMessage(fork.id, { role: 'assistant', content: 'Контекст восстановлен. Продолжаем.' });
          state.sessionId = fork.id;
          output.write(c.dim(`  История сжата в новую сессию ${fork.id.slice(-10)}. Продолжайте диалог.\n`));
        } catch (error) {
          output.write(c.red(`  Не удалось сжать: ${errorText(error)}\n`));
        }
        return true;
      }
      default:
        return true;
    }
  };

  try {
    while (true) {
      let line: string;
      try {
        line = await question(`${c.lime('codeskal')}${c.dim(' ›')} `);
      } catch {
        break;
      }
      let text = line.trim();
      if (!text) continue;
      if (text === '/exit' || text === '/quit' || text === '/q') break;
      if (text.startsWith('/')) {
        // Built-in commands take precedence; otherwise a slash command from .codeskal/commands/plugins is expanded by the agent.
        const slashName = text.slice(1).split(/\s+/)[0].toLowerCase();
        const builtinNames = new Set(['help', 'new', 'sessions', 'resume', 'mode', 'model', 'profile', 'cwd', 'diff', 'status', 'clear', 'export', 'compact', 'exit', 'quit', 'q']);
        if (builtinNames.has(slashName)) {
          const keepGoing = await handleSlash(text);
          if (!keepGoing) break;
          continue;
        }
      }
      // Backslash at line end continues on the next line.
      while (text.endsWith('\\')) {
        let more: string;
        try {
          more = await question(c.dim('… '));
        } catch {
          break;
        }
        text = `${text.slice(0, -1)}\n${more}`;
      }
      const renderer = new TerminalRenderer(c);
      running = new AbortController();
      const started = Date.now();
      let result;
      try {
        result = await runAgent(runtime, {
          sessionId: state.sessionId,
          prompt: text,
          cwd: state.cwd,
          mode: state.modeId,
          profileId: state.profileId,
          model: state.model,
          signal: running.signal,
          emit: (event) => {
            if (event.type === 'session_created') {
              state.sessionId = event.session.id;
              state.cwd = event.session.cwd;
              state.modeId = event.session.mode;
              state.profileId = event.session.provider;
            }
            renderer.onEvent(event);
          },
          approve: (request) => askApprovalInteractive(c, question, request),
        });
        renderer.finish();
        if (result.session) {
          state.sessionId = result.session.id;
          state.cwd = result.session.cwd;
          state.modeId = result.session.mode;
          state.profileId = result.session.provider;
          state.model = result.session.model;
        }
        const seconds = ((Date.now() - started) / 1000).toFixed(1);
        if (result.usage) output.write(c.dim(`  ${result.usage.inputTokens.toLocaleString('ru-RU')} → ${result.usage.outputTokens.toLocaleString('ru-RU')} токенов · ${seconds} с\n`));
        else output.write(c.dim(`  ${seconds} с\n`));
      } catch (error) {
        renderer.finish();
        output.write(c.red(`Ошибка: ${errorText(error)}\n`));
      } finally {
        running = undefined;
      }
    }
  } finally {
    rl.close();
    runtime.close();
    output.write(c.dim('\nДо встречи в CodesSkal.\n'));
  }
  return 0;
}

function getNested(obj: unknown, keys: string[]): unknown {
  let current: unknown = obj;
  for (const key of keys) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function setNested(obj: Record<string, unknown>, keys: string[], value: unknown): void {
  let current = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    const key = keys[i];
    if (!current[key] || typeof current[key] !== 'object' || Array.isArray(current[key])) current[key] = {};
    current = current[key] as Record<string, unknown>;
  }
  current[keys[keys.length - 1]] = value;
}

function runConfigCommand(argv: string[], c: Palette): number {
  const sub = argv[0] || 'show';
  if (sub === 'path') {
    output.write(`${path.join(getHomeDir(), 'config.json')}\n`);
    return 0;
  }
  const runtime = createRuntime();
  try {
    runtime.reloadConfig();
    if (sub === 'show' || sub === 'list' || sub === 'get' && !argv[1]) {
      const stored = JSON.parse(fs.readFileSync(path.join(getHomeDir(), 'config.json'), 'utf8'));
      output.write(`${JSON.stringify(stored, null, 2)}\n`);
      return 0;
    }
    if (sub === 'get') {
      const value = getNested(runtime.config, (argv[1] || '').split('.').filter(Boolean));
      if (value === undefined) {
        output.write(c.yellow('Ключ не найден.\n'));
        return 1;
      }
      output.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);
      return 0;
    }
    if (sub === 'set') {
      const key = argv[1];
      const raw = argv.slice(2).join(' ');
      if (!key || !raw) {
        output.write(c.yellow('Использование: codeskal config set <ключ> <значение>\nПример: codeskal config set profiles.deepseek.apiKey sk-...\n'));
        return 2;
      }
      const parsed = safeJsonParse<unknown>(raw, raw);
      const keys = key.split('.').filter(Boolean);
      const storedPath = path.join(getHomeDir(), 'config.json');
      let stored: Record<string, unknown> = {};
      try {
        stored = JSON.parse(fs.readFileSync(storedPath, 'utf8')) as Record<string, unknown>;
      } catch {
        stored = {};
      }
      // Start from the full default config merged with stored so nested set always persists complete data.
      const base = JSON.parse(JSON.stringify(loadConfig())) as Record<string, unknown>;
      setNested(base, keys, parsed);
      delete base.version;
      const saved = saveConfig({ ...(base as unknown as AppConfig), version: 1 });
      void stored;
      output.write(c.dim(`Сохранено: ${key} = ${typeof saved.provider === 'string' && key.includes('apiKey') ? redactKey(String(parsed)) : JSON.stringify(parsed)}\n`));
      return 0;
    }
    output.write(c.yellow('Использование: codeskal config [show|path|get <ключ>|set <ключ> <значение>]\n'));
    return 2;
  } finally {
    runtime.close();
  }
}

function runModelsCommand(c: Palette): number {
  const config = loadConfig();
  output.write(`\n${c.bold('Провайдеры и модели')}\n`);
  for (const p of Object.values(config.profiles)) {
    const readiness = providerReadiness(p);
    const active = p.id === config.provider;
    output.write(`\n${active ? c.lime('●') : '○'} ${c.bold(p.name)} ${c.dim(`(${p.id} · ${p.kind})`)} — ${readiness.ready ? c.green('готов') : c.yellow(readiness.reason || 'не готов')}\n`);
    output.write(`  Base URL: ${p.baseUrl || '—'}\n  Модель:   ${p.model || '—'}${p.visionModel ? c.dim(` · vision: ${p.visionModel}`) : ''}${p.audioModel ? c.dim(` · audio: ${p.audioModel}`) : ''}\n`);
    if (p.apiKey) output.write(`  Ключ:     ${redactKey(p.apiKey)}${p.envKey && process.env[p.envKey] === p.apiKey ? c.dim(` (из ${p.envKey})`) : ''}\n`);
    if (p.notes) output.write(c.dim(`  ${p.notes}\n`));
  }
  output.write(`\n${c.dim('Сменить активного: codeskal config set provider openai  ·  Настроить ключ: codeskal config set profiles.openai.apiKey sk-...')}\n\n`);
  return 0;
}

async function runDoctorCommand(argv: string[], c: Palette): Promise<number> {
  let cwd = process.cwd();
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '-C' || argv[i] === '--cwd') cwd = argv[++i];
    else if (argv[i].startsWith('--cwd=')) cwd = argv[i].slice(6);
    else if (argv[i] === '--json') json = true;
  }
  cwd = validateCwd(cwd);
  const runtime = createRuntime();
  runtime.reloadConfig();
  try {
    const config = runtime.config;
    const profile = getActiveProfile(config);
    const ctx = loadContext(cwd, config);
    const media = await checkMediaTools(config);
    const computer = await probeComputer(config);
    const git = getGitStatus(cwd);
    const mcpResults = await runtime.mcp.inspect(Object.fromEntries(Object.entries(ctx.mcpServers).filter(([, s]) => s.enabled !== false))).catch(() => []);
    const report = {
      version: VERSION,
      node: process.version,
      platform: `${process.platform}/${process.arch}`,
      home: getHomeDir(),
      cwd,
      provider: { id: profile.id, name: profile.name, model: profile.model, visionModel: profile.visionModel || null, audioModel: profile.audioModel || null, ...providerReadiness(profile) },
      media,
      computer,
      git: { isRepo: git.isRepo, branch: git.branch, root: git.root },
      mcp: mcpResults,
      plugins: ctx.plugins.map((p) => ({ id: p.id, name: p.name, enabled: p.enabled })),
        stt: (() => {
          const engine = String(config.media.stt.engine || 'auto');
          const remote = Boolean(config.media.stt.baseUrl && config.media.stt.model);
          const local = engine === 'local' || (engine === 'auto' && !remote && config.provider !== 'openai');
          return { configured: local || (engine !== 'local' && remote), model: local ? `встроенный Whisper · ${config.media.stt.localModel || 'onnx-community/whisper-tiny'}` : config.media.stt.model };
        })(),
      hooks: ctx.hookErrors ?? [],
    };
    if (json) {
      output.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      const mark = (ok: boolean) => (ok ? c.green('✓') : c.yellow('!'));
      output.write(`\n${c.lime('◆')} ${c.bold('CodesSkal doctor')} ${c.dim(`v${VERSION}`)}\n\n`);
      output.write(`  ${c.green('✓')} Node ${process.version} · ${process.platform}/${process.arch}\n`);
      output.write(`  ${c.green('✓')} Данные: ${getHomeDir()}\n`);
      output.write(`  ${mark(report.provider.ready)} Провайдер ${report.provider.name}/${report.provider.visionModel || report.provider.model}: ${report.provider.ready ? 'готов' : report.provider.reason}${profile.apiKey ? c.dim(` · ключ ${redactKey(profile.apiKey)}`) : ''}\n`);
      output.write(`  ${mark(media.available)} ffmpeg/ffprobe: ${media.available ? media.version ?? 'доступны' : media.error || 'не найдены (установите ffmpeg или задайте CODESKAL_FFMPEG_PATH)'}\n`);
      output.write(`  ${mark(computer.ok)} Захват экрана (SkalDeep): ${computer.ok ? `${computer.screen?.width}×${computer.screen?.height}, кадр ${Math.round((computer.captureBytes ?? 0) / 1024)} КБ` : computer.error}\n`);
      output.write(`  ${mark(git.isRepo)} Git: ${git.isRepo ? `репозиторий, ветка ${git.branch ?? '—'}` : 'папка не является репозиторием'}\n`);
      output.write(`  ${mark(report.stt.configured)} Распознавание речи (STT): ${report.stt.configured ? report.stt.model : 'не настроено — речь в аудио/видео не расшифровывается'}\n`);
      output.write(`  ${c.green('✓')} Навыков: ${ctx.skills.length} · команд: ${ctx.commands.length} · режимов: ${ctx.modes.length} · плагинов: ${ctx.plugins.length}\n`);
      if (Object.keys(ctx.mcpServers).length) {
        for (const r of mcpResults as Array<{ id: string; ok: boolean; error?: string; tools?: unknown[] }>) {
          output.write(`  ${mark(r.ok)} MCP «${r.id}»: ${r.ok ? `${r.tools?.length ?? 0} инструментов` : r.error}\n`);
        }
      } else output.write(`  ${c.dim('·')} MCP-серверы не настроены\n`);
      for (const hookError of ctx.hookErrors ?? []) output.write(`  ${c.yellow('!')} ${hookError}\n`);
      output.write(`\n${c.dim('Совет: codeskal serve --open — визуальная студия, SkalDeep и настройки.')}\n\n`);
    }
    return 0;
  } finally {
    runtime.close();
  }
}

function runSessionsCommand(argv: string[], c: Palette): number {
  const runtime = createRuntime();
  runtime.reloadConfig();
  const sub = argv[0] || 'list';
  try {
    if (sub === 'list') {
      const searchIdx = argv.indexOf('--search');
      const search = searchIdx >= 0 ? argv[searchIdx + 1] : undefined;
      const sessions = runtime.store.listSessions({ search, limit: 40 });
      if (!sessions.length) {
        output.write(c.dim('Сессий пока нет. Начните: codeskal "задача" или codeskal serve.\n'));
        return 0;
      }
      for (const s of sessions) {
        const when = new Date(s.updatedAt).toLocaleString('ru-RU', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
        output.write(`${c.lime(s.id.slice(-10))}  ${c.bold(truncate(s.title, 54, '…'))}\n  ${c.dim(`${when} · ${s.mode} · ${s.provider}/${s.model} · ${s.cwd} · сообщений: ${s.messageCount ?? 0}`)}\n`);
      }
      return 0;
    }
    const idArg = argv[1];
    if (!idArg) {
      output.write(c.yellow(`Укажите id сессии: codeskal sessions ${sub} <id>\n`));
      return 2;
    }
    const sessions = runtime.store.listSessions({ limit: 500 });
    const session = sessions.find((s) => s.id === idArg) ?? sessions.find((s) => s.id.endsWith(idArg));
    if (!session) {
      output.write(c.red('Сессия не найдена.\n'));
      return 1;
    }
    if (sub === 'show') {
      output.write(`\n${c.bold(session.title)} ${c.dim(`· ${session.id} · ${session.provider}/${session.model} · ${session.mode}`)}\n\n`);
      for (const m of runtime.store.getMessages(session.id)) {
        if (m.meta?.toolMedia) {
          output.write(c.dim(`  [медиа: ${m.content}]\n\n`));
        } else if (m.role === 'user') {
          output.write(`${c.lime('▸ Вы')}  ${m.content}\n\n`);
        } else if (m.role === 'assistant') {
          if (m.meta?.error) output.write(`${c.red('⚠ Ошибка')}  ${m.content}\n\n`);
          else if (m.content || m.toolCalls?.length) {
            if (m.content) output.write(`${c.bold('◆ CodesSkal')}  ${m.content}\n`);
            for (const call of m.toolCalls ?? []) output.write(c.dim(`  ⚒ ${call.name} ${toolHint(call)}\n`));
            output.write('\n');
          }
        } else if (m.role === 'tool') {
          output.write(c.dim(`  ↳ ${truncate((m.content || '').split('\n')[0] ?? '', 120)} ${m.toolResult?.ok === false ? c.red('(ошибка)') : ''}\n`));
        }
      }
      output.write('\n');
      return 0;
    }
    if (sub === 'delete' || sub === 'rm') {
      runtime.store.deleteSession(session.id);
      output.write(c.dim(`Удалена сессия ${session.id}.\n`));
      return 0;
    }
    if (sub === 'fork') {
      const fork = runtime.store.forkSession(session.id);
      output.write(`Создана ветка: ${fork?.id}\n`);
      return 0;
    }
    if (sub === 'export') {
      const messages = runtime.store.getMessages(session.id);
      const lines = [`# ${session.title}`, '', `Проект: \`${session.cwd}\` · модель: ${session.provider}/${session.model}`, ''];
      for (const m of messages) {
        if (m.meta?.toolMedia) continue;
        if (m.role === 'user') lines.push('## Пользователь', '', m.content, '');
        else if (m.role === 'assistant') {
          if (m.meta?.error) { lines.push(`> ${m.content}`, ''); continue; }
          lines.push('## CodesSkal', '', m.content, '');
          for (const call of m.toolCalls ?? []) lines.push(`- Вызов \`${call.name}\`: \`${JSON.stringify(call.arguments).slice(0, 300)}\``);
          if (m.toolCalls?.length) lines.push('');
        } else if (m.role === 'tool') lines.push(`<details><summary>${m.toolName}</summary>`, '', '```', m.content, '```', '', '</details>', '');
      }
      const target = path.resolve(argv[2] || `${session.id}.md`);
      writeFileAtomic(target, `${lines.join('\n')}\n`);
      output.write(`Экспортировано: ${target}\n`);
      return 0;
    }
    output.write(c.yellow('Использование: codeskal sessions [list|show <id>|export <id> [файл]|fork <id>|delete <id>]\n'));
    return 2;
  } finally {
    runtime.close();
  }
}

function runPluginCommand(argv: string[], c: Palette): number {
  const cwd = process.cwd();
  const config = loadConfig();
  const ctx = loadContext(cwd, config);
  const sub = argv[0] || 'list';
  const globalDir = path.join(getHomeDir(), 'plugins');
  if (sub === 'list') {
    if (!ctx.plugins.length) output.write(c.dim('Плагины не установлены. Пример: codeskal plugin example release-kit\n'));
    for (const p of ctx.plugins) {
      output.write(`${p.enabled ? c.lime('●') : c.dim('○')} ${c.bold(p.name)} ${c.dim(`v${p.version} · ${p.id} · ${p.source} · ${p.enabled ? 'включён' : 'выключен'}`)}\n  ${p.description}\n  ${c.dim(`навыков: ${p.skills} · команд: ${p.commands} · режимов: ${p.modes} · MCP: ${p.mcpServers.join(', ') || '—'} · хуков: ${Object.values(p.hooks).flat().length}`)}\n  ${c.dim(p.path)}\n`);
    }
    return 0;
  }
  if (sub === 'example') {
    const example = argv[1] || 'release-kit';
    const examplesRoot = [
      path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'examples', 'plugins'),
      path.resolve(process.cwd(), 'examples', 'plugins'),
    ];
    const src = examplesRoot.map((root) => path.join(root, example)).find((p) => fs.existsSync(p));
    if (!src) {
      output.write(c.red(`Пример «${example}» не найден. Доступные примеры лежат в examples/plugins. Запустите из папки CodesSkal.\n`));
      return 1;
    }
    const manifest = safeJsonParse<Record<string, unknown>>(fs.readFileSync(path.join(src, 'plugin.json'), 'utf8'), {});
    const id = String(manifest.id ?? example).replace(/[^a-z0-9_-]/gi, '-').toLowerCase();
    const dest = path.join(globalDir, id);
    if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(src, dest, { recursive: true });
    config.plugins.enabled[id] = true;
    saveConfig(config);
    output.write(c.dim(`Плагин «${id}» установлен в ${dest}.\n`));
    return 0;
  }
  if (sub === 'add' || sub === 'install') {
    const source = argv[1];
    if (!source) {
      output.write(c.yellow('Использование: codeskal plugin add <папка-с-plugin.json>\n'));
      return 2;
    }
    const src = path.resolve(source);
    const manifestFile = path.join(src, 'plugin.json');
    if (!fs.existsSync(manifestFile)) {
      output.write(c.red('В папке нет plugin.json.\n'));
      return 1;
    }
    const manifest = safeJsonParse<Record<string, unknown>>(fs.readFileSync(manifestFile, 'utf8'), {});
    if (!manifest.name) {
      output.write(c.red('В plugin.json отсутствует поле name.\n'));
      return 1;
    }
    const id = String(manifest.id ?? manifest.name).replace(/[^a-z0-9_-]/gi, '-').toLowerCase();
    const dest = path.join(globalDir, id);
    if (fs.existsSync(dest)) {
      output.write(c.red(`Плагин «${id}» уже установлен. Сначала удалите его: codeskal plugin remove ${id}\n`));
      return 1;
    }
    fs.cpSync(src, dest, { recursive: true });
    config.plugins.enabled[id] = true;
    saveConfig(config);
    output.write(c.dim(`Установлен плагин «${id}».\n`));
    return 0;
  }
  if (sub === 'enable' || sub === 'disable') {
    const id = argv[1];
    if (!id) return 2;
    if (!ctx.plugins.some((p) => p.id === id)) {
      output.write(c.red(`Плагин «${id}» не найден.\n`));
      return 1;
    }
    config.plugins.enabled[id] = sub === 'enable';
    saveConfig(config);
    output.write(c.dim(`Плагин «${id}» ${sub === 'enable' ? 'включён' : 'выключен'}.\n`));
    return 0;
  }
  if (sub === 'remove' || sub === 'rm') {
    const id = argv[1];
    if (!id) return 2;
    const dest = path.join(globalDir, id);
    if (!fs.existsSync(dest)) {
      output.write(c.red(`Глобальный плагин «${id}» не найден.\n`));
      return 1;
    }
    fs.rmSync(dest, { recursive: true, force: true });
    delete config.plugins.enabled[id];
    saveConfig(config);
    output.write(c.dim(`Плагин «${id}» удалён.\n`));
    return 0;
  }
  output.write(c.yellow('Использование: codeskal plugin [list|add <путь>|enable <id>|disable <id>|remove <id>|example [id]]\n'));
  return 2;
}

async function runSkalDeepCli(argv: string[], c: Palette): Promise<number> {
  let yes = false;
  let help = false;
  const goalParts: string[] = [];
  for (const arg of argv) {
    if (arg === '--yes' || arg === '-y') yes = true;
    else if (arg === '--help' || arg === '-h') help = true;
    else goalParts.push(arg);
  }
  if (help || !goalParts.length) {
    output.write(`\n${c.bold('SkalDeep')} — управление компьютером по цели\n\n  codeskal skaldeep [--yes] "цель"\n\nSkalDeep видит экран, двигает мышь, печатает и нажимает клавиши на реальном рабочем столе.\nДля голоса, живого скриншота, паузы и подсказок по ходу используйте веб-студию: codeskal serve → SkalDeep.\n\nЦель нужно описывать конкретно. Без --yes спросит подтверждение перед управлением.\n`);
    return help ? 0 : 2;
  }
  const goal = goalParts.join(' ').trim();
  const runtime = createRuntime();
  runtime.reloadConfig();
  if (!yes) {
    const rl = readline.createInterface({ input, output });
    const answer = (await rl.question(c.yellow('SkalDeep начнёт управлять мышью и клавиатурой этого компьютера. Продолжить? [y/N] '))).trim().toLowerCase();
    rl.close();
    if (!['y', 'yes', 'д', 'да'].includes(answer)) {
      runtime.close();
      return 0;
    }
  }
  const engine = runtime.skaldeep;
  output.write(`${c.dim('SkalDeep запущен. Экран используется в реальном времени — не трогайте мышь без необходимости. Ctrl+C остановит.')}\n`);
  let lastStep = 0;
  try {
    await engine.start(goal, { voice: false });
    let lastStatus = '';
    let ticks = 0;
    while (true) {
      const state = engine.snapshot();
      if (state.status !== lastStatus) {
        lastStatus = state.status;
        if (state.status === 'done') output.write(`${c.green('✓')} ${state.summary || 'Готово.'}\n`);
        if (state.status === 'error') output.write(`${c.red('✗')} ${state.error}\n`);
        if (state.status === 'stopped') output.write(c.dim(`${state.summary || 'Остановлено.'}\n`));
      }
      for (const step of state.steps.slice(lastStep)) {
        if (step.say) output.write(`${c.lime('◆')} ${step.say}\n`);
        else if (step.thought) output.write(c.dim(`  ✧ ${step.thought}\n`));
        for (const action of step.actions) {
          output.write(c.dim(`    ${step.executed.length ? '✓' : '·'} ${action.type}${action.x !== undefined ? ` (${action.x}, ${action.y})` : ''}${action.text ? ` "${truncate(action.text, 50)}"` : ''}${action.key ? ` ${action.key}` : ''}${action.keys ? ` ${action.keys.join('+')}` : ''}${action.summary ? ` — ${action.summary}` : ''}\n`));
        }
        lastStep = step.index;
      }
      if (!engine.isActive() || ++ticks > 36000) break;
      await new Promise((resolve) => setTimeout(resolve, 160));
    }
    const final = engine.snapshot();
    if (final.latestScreenshot) {
      const base64 = final.latestScreenshot.replace(/^data:image\/jpeg;base64,/, '');
      const shot = path.join(getHomeDir(), 'artifacts', `skaldeep-${final.id.slice(-8)}.jpg`);
      fs.mkdirSync(path.dirname(shot), { recursive: true });
      fs.writeFileSync(shot, Buffer.from(base64, 'base64'));
      output.write(c.dim(`Последний скриншот: ${shot}\n`));
    }
    return final.status === 'error' ? 1 : 0;
  } finally {
    if (engine.isActive()) engine.stop();
    runtime.close();
  }
}

async function runServe(argv: string[], c: Palette): Promise<number> {
  const { startServer } = await import('../server/index.js');
  let port: number | undefined;
  let host: string | undefined;
  let open = true;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' || arg === '-p') port = Number(argv[++i]);
    else if (arg.startsWith('--port=')) port = Number(arg.slice(7));
    else if (arg === '--host') host = argv[++i];
    else if (arg.startsWith('--host=')) host = arg.slice(7);
    else if (arg === '--open') open = true;
    else if (arg === '--no-open') open = false;
    else if (arg === '--help' || arg === '-h') {
      output.write('\nИспользование: codeskal serve [--port 4317] [--host 127.0.0.1] [--open|--no-open]\n\n');
      return 0;
    }
  }
  if (port !== undefined && (!Number.isFinite(port) || port < 0 || port > 65535)) {
    output.write(c.red('Некорректный порт.\n'));
    return 2;
  }
  let running;
  try {
    running = await startServer({ port, host, open, quiet: true });
  } catch (error) {
    output.write(c.red(`${errorText(error)}\n`));
    return 1;
  }
  output.write(`\n${c.lime('◆')} ${c.bold('CodesSkal')} ${c.dim(`v${VERSION}`)}\n  ${c.bold('Студия:')} ${c.lime(running.url)}\n  ${c.dim(`Данные: ${running.runtime.store.file}`)}\n  ${c.dim('Остановить: Ctrl+C')}\n\n`);
  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  await running.close();
  return 0;
}

async function runMarketplaceCommand(argv: string[], c: Palette): Promise<number> {
  const sub = (argv[0] || 'list').toLowerCase();
  const service = new MarketplaceService();
  const usage = () => {
    output.write(`${c.bold('Маркетплейс CodesSkal')}\n\n`);
    output.write('  codeskal marketplace list mcp|skill|plugin [поиск]     Обзор каталога\n');
    output.write('  codeskal marketplace search mcp|skill|plugin <запрос>  Поиск\n');
    output.write('  codeskal marketplace install <itemId> [--method <id>] [--env KEY=VALUE] [--header Name=Value]\n');
    output.write('  codeskal marketplace installed                        Установленные элементы\n');
    output.write('  codeskal marketplace remove <itemId>                 Удалить установленное\n\n');
    output.write(c.dim('Источники: Official MCP Registry, Anthropic Skills, OpenAI Skills, Superpowers, Vercel Skills, Claude Plugins Official/Community.\n'));
  };
  try {
    if (sub === 'list' || sub === 'search') {
      const kindRaw = (argv[1] || 'mcp').toLowerCase();
      const kind = kindRaw === 'mcp' ? 'mcp' : kindRaw === 'skill' || kindRaw === 'skills' ? 'skill' : kindRaw === 'plugin' || kindRaw === 'plugins' ? 'plugin' : undefined;
      if (!kind) { usage(); return 1; }
      const q = argv.slice(2).filter((arg) => !arg.startsWith('--')).join(' ').trim();
      let items: MarketplaceItem[] = [];
      let total = 0;
      if (kind === 'mcp') {
        const page = await service.browseMcp({ q, all: Boolean(q || sub === 'search'), limit: 12 });
        items = page.items; total = page.total;
      } else if (kind === 'skill') {
        const page = await service.browseSkills({ q });
        items = page.items.slice(0, 20); total = page.total;
      } else {
        const page = await service.browsePlugins({ q, limit: 12 });
        items = page.items; total = page.total;
      }
      output.write(`${c.bold(kind === 'mcp' ? 'MCP Registry' : kind === 'skill' ? 'Открытые навыки' : 'Плагины Claude Code')}${q ? ` · «${q}»` : ''} · найдено: ${total}\n\n`);
      if (!items.length) output.write(c.dim('Ничего не найдено.\n'));
      for (const item of items) {
        const installed = item.installed ? c.green(' ✓ установлено') : '';
        output.write(`${c.lime('◆')} ${c.bold(item.title || item.name)}${installed}\n`);
        output.write(`   ${c.dim(item.description.split('\n')[0].slice(0, 150))}\n`);
        output.write(`   ${c.dim(`${item.id} · ${item.source}${item.kind === 'mcp' ? ` · v${item.version}` : ''}`)}\n`);
      }
      if (total > items.length) output.write(c.dim(`\n…и ещё ${total - items.length}. Используйте поиск, чтобы уточнить запрос.\n`));
      output.write(c.dim('\nУстановка: codeskal marketplace install <itemId> [--method <id>] [--env KEY=VALUE]\n'));
      return 0;
    }
    if (sub === 'install') {
      const itemId = argv[1];
      if (!itemId || itemId.startsWith('--')) { usage(); return 1; }
      let methodId: string | undefined;
      const env: Record<string, string> = {};
      const headers: Record<string, string> = {};
      for (let i = 2; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--method') methodId = argv[++i];
        else if (arg === '--env') { const pair = argv[++i] || ''; const eq = pair.indexOf('='); if (eq > 0) env[pair.slice(0, eq)] = pair.slice(eq + 1); }
        else if (arg === '--header') { const pair = argv[++i] || ''; const eq = pair.indexOf('='); if (eq > 0) headers[pair.slice(0, eq)] = pair.slice(eq + 1); }
      }
      const result = await service.install(itemId, { methodId, values: { env, headers } });
      output.write(`${c.green('✓')} Установлено: ${c.bold(result.record.name)} (${result.record.kind})\n`);
      output.write(`  ID: ${result.record.installId}${result.record.version ? ` · версия ${result.record.version}` : ''}\n`);
      for (const warning of result.warnings ?? []) output.write(c.yellow(`  ! ${warning}\n`));
      if (result.record.kind === 'mcp') output.write(c.dim('  Настройки MCP: codeskal serve → MCP-серверы или config.json → mcpServers.\n'));
      return 0;
    }
    if (sub === 'remove' || sub === 'uninstall') {
      const itemId = argv[1];
      if (!itemId) { usage(); return 1; }
      await service.uninstall(itemId);
      output.write(`${c.green('✓')} Удалено: ${itemId}\n`);
      return 0;
    }
    if (sub === 'installed' || sub === 'list-installed') {
      const records = await service.listInstalled();
      if (!records.length) output.write(c.dim('Из маркетплейса пока ничего не установлено.\n'));
      for (const record of records) output.write(`${c.lime('◆')} ${c.bold(record.name)} ${c.dim(`[${record.kind}] ${record.itemId} → ${record.installId}${record.version ? ` · v${record.version}` : ''}`)}\n`);
      return 0;
    }
    usage();
    return sub === 'help' || sub === '--help' || sub === '-h' ? 0 : 1;
  } catch (error) {
    output.write(c.red(`Маркетплейс: ${errorText(error)}\n`));
    return 1;
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const c = makeColors(argv);
  const first = argv[0];
  if (first === '--version' || first === '-v' || first === 'version') {
    output.write(`CodesSkal ${VERSION}\n`);
    process.exitCode = 0;
    return;
  }
  if (first === '--help' || first === '-h' || first === 'help') {
    printHelp(c);
    process.exitCode = 0;
    return;
  }
  let code = 0;
  if (!first || first === 'chat') code = await runChat(argv.slice(first === 'chat' ? 1 : 0));
  else if (first === 'run' || first === 'exec' || first === 'r') code = await runOneShot(argv.slice(1));
  else if (first === 'serve' || first === 'web' || first === 'studio') code = await runServe(argv.slice(1), c);
  else if (first === 'doctor' || first === 'check') code = await runDoctorCommand(argv.slice(1), c);
  else if (first === 'models' || first === 'providers') code = runModelsCommand(c);
  else if (first === 'config') code = runConfigCommand(argv.slice(1), c);
  else if (first === 'sessions') code = runSessionsCommand(argv.slice(1), c);
  else if (first === 'plugin' || first === 'plugins') code = runPluginCommand(argv.slice(1), c);
  else if (first === 'marketplace' || first === 'market' || first === 'mkt') code = await runMarketplaceCommand(argv.slice(1), c);
  else if (first === 'skaldeep' || first === 'deep') code = await runSkalDeepCli(argv.slice(1), c);
  else if (first.startsWith('-')) code = await runChat(argv);
  else code = await runOneShot(argv); // shorthand: codeskal "задача"
  process.exitCode = code;
}

main().catch((error) => {
  output.write(`\nОшибка CodesSkal: ${errorText(error)}\n`);
  process.exitCode = 1;
});
