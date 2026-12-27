#!/usr/bin/env node
// OpenAI-compatible mock used by automated UI checks and tests. It streams realistic
// reasoning, tool calls and answers.
import http from 'node:http';

const port = Number(process.argv[2] || 0);

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join(' ');
  return '';
}

function toolCallsSinceLastUser(messages) {
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user' && !/^Медиа из результата/.test(textOf(messages[i].content))) { lastUser = i; break; }
  }
  const names = [];
  for (let i = lastUser + 1; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const call of m.tool_calls) names.push(call.function?.name ?? call.name ?? '');
    }
  }
  return { lastUser, names, userText: lastUser >= 0 ? textOf(messages[lastUser].content) : '' };
}

function releaseTurn(messages) {
  const { names, userText } = toolCallsSinceLastUser(messages);
  const has = (n) => names.includes(n);
  const plan = (statuses) => ({
    name: 'update_plan',
    arguments: {
      items: [
        { id: 'explore', title: 'Изучить структуру проекта', status: statuses[0] },
        { id: 'verify', title: 'Прочитать README и проверить Git', status: statuses[1] },
        { id: 'notes', title: 'Подготовить заметки о релизе', status: statuses[2] },
      ],
    },
  });
  if (!has('list_files')) {
    return {
      reasoning: 'Сначала осмотрю структуру проекта и зафиксирую короткий план. Затем прочитаю ключевые файлы, прежде чем что-либо менять.',
      tools: [plan(['in_progress', 'pending', 'pending']), { name: 'list_files', arguments: { depth: 3 } }],
    };
  }
  if (!has('read_file')) {
    return {
      reasoning: 'Структура понятна: это небольшой TypeScript-проект Aurora Notes. Теперь проверю README, changelog и состояние репозитория.',
      tools: [
        { name: 'read_file', arguments: { path: 'README.md' } },
        { name: 'read_file', arguments: { path: 'CHANGELOG.md' } },
        { name: 'git', arguments: { action: 'status' } },
      ],
    };
  }
  if (!has('write_file')) {
    const notes = [
      '# Aurora Notes 0.4.0 — заметки о релизе',
      '',
      '## Добавлено',
      '- Поиск по заметкам без учёта регистра.',
      '- Дружелюбные сообщения об ошибках для команд `add` и `search`.',
      '',
      '## Исправлено',
      '- Парсер корректно обрабатывает пустое значение команды `add`.',
      '',
      '## Проверено',
      '- Структура проекта и README соответствуют фактическим файлам.',
      '- Рабочая копия чиста перед подготовкой заметок.',
      '',
      '## Перед публикацией',
      '- [ ] Вычитать формулировки и при необходимости указать ссылки на задачи.',
      '- [ ] Проверить, что версия в `package.json` совпадает с заголовком заметок.',
      '',
    ].join('\n');
    return {
      reasoning: 'README и CHANGELOG прочитаны, репозиторий в ожидаемом состоянии. Сохраню черновик заметок о релизе отдельным файлом, чтобы его было удобно вычитать.',
      tools: [{ name: 'update_plan', arguments: { updates: [
        { id: 'explore', status: 'done' }, { id: 'verify', status: 'done' }, { id: 'notes', status: 'in_progress' },
      ] } }, { name: 'write_file', arguments: { path: 'RELEASE_NOTES.md', content: notes } }],
    };
  }
  if (!has('run_command')) {
    return {
      reasoning: 'Черновик сохранён. Осталась быстрая проверка: убедимся, что ключевые файлы на месте и готовы к вычитке.',
      tools: [{ name: 'run_command', arguments: { command: 'node -e "const fs=require(\'fs\'); console.log(\'Preflight:\', fs.existsSync(\'RELEASE_NOTES.md\') ? \'release notes ready\' : \'missing\'); console.log(\'Checks: README ok, changelog ok\')"' } }],
    };
  }
  if (names.filter((name) => name === 'update_plan').length < 3) {
    return {
      reasoning: 'Проверка прошла. Отмечу последний шаг выполненным.',
      tools: [{ name: 'update_plan', arguments: { updates: [{ id: 'notes', status: 'done' }] } }],
    };
  }
  void userText;
  return {
    reasoning: 'Все шаги выполнены: структура изучена, README и CHANGELOG проверены, черновик заметок создан, preflight-проверка прошла. Подведу итог для пользователя.',
    tools: [],
  };
}

const RELEASE_ANSWER = [
  '## Релиз готов к проверке',
  '',
  'Я изучил структуру **Aurora Notes**, сверился с README и CHANGELOG, а затем подготовил черновик заметок о релизе.',
  '',
  '**Что сделано**',
  '- Изучены `src/parser.ts`, `src/store.ts`, `src/cli.ts` и тесты парсера.',
  '- Создан файл `RELEASE_NOTES.md` с разделами «Добавлено», «Исправлено» и чек-листом перед публикацией.',
  '- Запущена preflight-проверка: ключевые файлы на месте, черновик готов к вычитке.',
  '',
  '> Черновик стоит вычитать вручную и добавить ссылки на задачи, если они ведутся.',
  '',
  'Следующий шаг — проверить формулировки в `RELEASE_NOTES.md` и при необходимости обновить версию в `package.json`.',
].join('\n');

function releaseFinalAnswer() {
  return { reasoning: '', text: RELEASE_ANSWER, done: true };
}

function fallbackAnswer(messages) {
  const info = toolCallsSinceLastUser(messages);
  const quoted = info.userText.replace(/\s+/g, ' ').trim().slice(0, 180);
  if (info.names.length > 0) {
    return { reasoning: 'Действия выполнены. Сформулирую короткий итог.', text: 'Готово. Проверил результат выполнения инструментов — всё завершилось без ошибок.', done: true };
  }
  return {
    reasoning: 'Разбираю формулировку задачи, чтобы дать полезный и конкретный ответ.',
    text: `Принял задачу: «${quoted || 'без описания'}».\n\nЭто тестовый ответ локального mock-провайдера. Он подтверждает, что чат, потоковый вывод и инструменты CodesSkal работают. Подключите DeepSeek, OpenAI-совместимый API или Anthropic в настройках, чтобы получить полноценный ответ модели.`,
    done: true,
  };
}

function decide(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const system = textOf(messages.find((m) => m.role === 'system')?.content ?? '');
  if (system.includes('механизм автоматического сжатия контекста')) {
    return {
      kind: 'compact',
      text: '## Цель\nПодготовить заметки о релизе Aurora Notes 0.4.0.\n\n## Сделано\nИзучены README, CHANGELOG, структура `src/`; создан `RELEASE_NOTES.md`; preflight-проверка прошла.\n\n## Файлы\n- `RELEASE_NOTES.md` — черновик заметок о релизе.\n- `src/parser.ts`, `src/store.ts`, `src/cli.ts`, `tests/parser.test.mjs` — изучены.\n\n## Проверки\n- `git status`: рабочая копия была чистой до создания заметок.\n- preflight: `README ok, changelog ok`, `release notes ready`.\n\n## Дальше\nВычитать формулировки, при необходимости добавить ссылки на задачи и обновить версию в `package.json`.',
      reasoning: '',
      tools: [],
      done: true,
    };
  }
  const info = toolCallsSinceLastUser(messages);
  if (info.userText === 'Открытый ход для очереди') {
    return { kind: 'steer', reasoning: '', text: '', tools: [{ name: 'write_file', arguments: { path: 'steer-check.txt', content: 'Завершено' } }] };
  }
  if (info.userText === 'Вставить в этот ход') {
    return { kind: 'steer', reasoning: '', text: 'Уточнение получено в текущем ходе.', tools: [] };
  }
  if (info.userText.startsWith('Продолжай исходную задачу по сохранённой истории.')) {
    const sameModel = body.model === 'mock-coder-pro';
    const previousTask = messages.some((message) => message.role === 'user' && textOf(message.content) === 'Проверка подтверждения субагента');
    return { kind: 'delegation-child', reasoning: '', text: sameModel && previousTask ? 'Дочерняя проверка возобновлена.' : 'Потерян контекст субагента.', tools: [] };
  }
  const parallel = /^Параллельная сессия ([AB])$/.exec(info.userText);
  if (parallel) {
    const id = parallel[1];
    const tools = info.names.includes('write_file') ? [] : [{ name: 'write_file', arguments: { path: `parallel-${id}.txt`, content: id } }];
    return { kind: 'parallel-session', reasoning: '', text: tools.length ? '' : `Сессия ${id} завершилась.`, tools };
  }
  if (info.userText === 'Создай и проверь инструмент форматирования заголовка') {
    const toolName = 'mcp__format_title__format-title';
    if (!info.names.includes('create_extension')) {
      return {
        kind: 'create-tool', reasoning: '', text: '', tools: [{
          name: 'create_extension', arguments: {
            kind: 'tool', id: 'format-title', name: 'Форматирование заголовка', description: 'Переводит заголовок в верхний регистр.',
            handler: 'module.exports = ({ text }) => text.toUpperCase();',
          },
        }],
      };
    }
    if (!info.names.includes(toolName)) {
      if (!body.tools?.some((tool) => tool.function?.name === toolName)) return { kind: 'create-tool', reasoning: '', text: 'Новый инструмент не подключён.', tools: [] };
      return { kind: 'create-tool', reasoning: '', text: '', tools: [{ name: toolName, arguments: { text: 'новый инструмент' } }] };
    }
    return { kind: 'create-tool', reasoning: '', text: 'Проверка инструмента прошла.', tools: [] };
  }
  if (info.userText.startsWith('Продолжи цель «')) {
    return { kind: 'goal-resume', reasoning: '', text: 'Проверил состояние цели после возобновления.', tools: [] };
  }
  if (info.userText === 'Проверка фоновой работы субагента') {
    let tools = [];
    if (!info.names.includes('spawn_agent')) tools = [{ name: 'spawn_agent', arguments: { task: 'Проверка подтверждения субагента', title: 'Дочерняя проверка', model: 'mock-coder-pro' } }];
    else if (!info.names.includes('read_file')) tools = [
      { name: 'write_file', rawArguments: '{"path":"invalid-check.txt","content":"обрезано' },
      { name: 'read_file', arguments: { path: 'README.md' } },
    ];
    else if (!info.names.includes('wait_agent')) tools = [{ name: 'wait_agent', arguments: {} }];
    return { kind: 'delegation', reasoning: '', text: tools.length ? '' : 'Отчёт субагента получен.', tools };
  }
  if (info.userText === 'Проверка подтверждения субагента') {
    if (body.model !== 'mock-coder-pro') return { kind: 'delegation-child', reasoning: '', text: 'Модель субагента не переключилась.', tools: [] };
    const tools = info.names.includes('write_file') ? [] : [{ name: 'write_file', arguments: { path: 'subagent-check.txt', content: 'Проверка' } }];
    return { kind: 'delegation-child', reasoning: '', text: tools.length ? '' : 'Дочерняя проверка завершена.', tools };
  }
  if (/релиз|release|заметк.*релиз/i.test(info.userText) || info.names.some((n) => ['list_files', 'update_plan', 'write_file'].includes(n))) {
    const turn = releaseTurn(messages);
    if (turn.tools.length === 0) return { kind: 'release-final', ...releaseFinalAnswer(), reasoning: turn.reasoning, tools: [] };
    return { kind: 'release-tools', text: '', reasoning: turn.reasoning, tools: turn.tools, done: false };
  }
  return { kind: 'fallback', ...fallbackAnswer(messages), tools: [] };
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET') {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/v1/models' || pathname === '/models') {
      if (req.headers.authorization !== 'Bearer mock-key') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid API key for mock provider' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'mock-coder', object: 'model', created: 1770000000, owned_by: 'codeskal', context_length: 64000, supported_parameters: ['tools'] },
          { id: 'mock-coder-pro', object: 'model', created: 1775000000, owned_by: 'codeskal', context_length: 128000, supported_parameters: ['tools', 'reasoning'] },
          { id: 'mock-vision', object: 'model', created: 1771000000, owned_by: 'codeskal', context_length: 64000, supported_parameters: ['tools'], architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'], modality: 'text+image->text' } },
          { id: 'mock-audio-preview', object: 'model', created: 1772000000, owned_by: 'codeskal', supported_parameters: ['tools'], architecture: { input_modalities: ['text', 'audio'], output_modalities: ['text'], modality: 'text+audio->text' } },
          { id: 'text-embedding-3-small', object: 'model', created: 1760000000, owned_by: 'codeskal' },
          { id: 'whisper-1', object: 'model', created: 1750000000, owned_by: 'codeskal' },
          { id: 'tts-1', object: 'model', created: 1755000000, owned_by: 'codeskal' },
          { id: 'dall-e-3', object: 'model', created: 1756000000, owned_by: 'codeskal' },
        ],
      }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Not found' } }));
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Not found' } }));
    return;
  }
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* ignore */ }
    const decision = decide(body);
    const promptChars = JSON.stringify(body.messages ?? []).length;
    const inputTokens = Math.max(20, Math.round(promptChars / 4));
    const outputChars = decision.text.length + decision.reasoning.length + JSON.stringify(decision.tools).length;
    const outputTokens = Math.max(8, Math.round(outputChars / 4));
    const usage = { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens };
    if (body.stream === false) {
      const message = { role: 'assistant', content: decision.text || null };
      if (decision.reasoning) message.reasoning_content = decision.reasoning;
      if (decision.tools.length) {
        message.tool_calls = decision.tools.map((tool, i) => ({ id: `call_mock_${Date.now()}_${i}`, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'chatcmpl-mock', object: 'chat.completion', model: body.model, choices: [{ index: 0, message, finish_reason: decision.tools.length ? 'tool_calls' : 'stop' }], usage }));
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    const send = (payload) => {
      if (!res.writableEnded) res.write(`data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`);
    };
    const chunk = (delta, finish_reason = null) => send({ id: 'chatcmpl-mock', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta, finish_reason }] });
    const finish = async () => {
      const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      chunk({ role: 'assistant' });
      // Give UI queue tests a deterministic window to add follow-up messages while streaming.
      if (decision.kind === 'goal-resume' || (decision.kind === 'fallback' && /очередь/i.test(JSON.stringify(body.messages ?? [])))) await pause(800);
      if (decision.reasoning) {
        const words = decision.reasoning.match(/\S+\s*/g) ?? [decision.reasoning];
        for (let i = 0; i < words.length; i += 5) {
          chunk({ reasoning_content: words.slice(i, i + 5).join('') });
          await pause(24);
        }
      }
      if (decision.text) {
        const parts = decision.text.match(/[\s\S]{1,22}/g) ?? [decision.text];
        for (const part of parts) {
          chunk({ content: part });
          await pause(12);
        }
      }
      if (decision.tools.length) {
        for (let i = 0; i < decision.tools.length; i++) {
          const tool = decision.tools[i];
          const args = tool.rawArguments ?? JSON.stringify(tool.arguments);
          const id = `call_mock_${Date.now()}_${i}`;
          chunk({ tool_calls: [{ index: i, id, type: 'function', function: { name: tool.name, arguments: args.slice(0, 24) } }] });
          for (let p = 24; p < args.length; p += 220) {
            await pause(4);
            chunk({ tool_calls: [{ index: i, function: { arguments: args.slice(p, p + 220) } }] });
          }
        }
        chunk({}, 'tool_calls');
      } else {
        chunk({}, 'stop');
      }
      send({ id: 'chatcmpl-mock', object: 'chat.completion.chunk', model: body.model, choices: [], usage });
      send('[DONE]');
      res.end();
    };
    finish().catch(() => { try { res.end(); } catch { /* ignore */ } });
  });
});

server.listen(port, '127.0.0.1', () => {
  const address = server.address();
  console.log(`MOCK_PORT=${typeof address === 'object' && address ? address.port : port}`);
});
