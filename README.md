# CodesSkal 0.2.1

**Локальный ИИ-агент для разработки — веб-студия, CLI и нативное приложение.** CodesSkal читает и правит код, запускает команды в настоящем PTY-терминале, работает с Git, MCP, плагинами, субагентами и медиа. SkalDeep управляет компьютером по живому потоку кадров и остаётся в режиме наблюдения после завершения этапа.

Интерфейс по умолчанию — русский, переключается на English в один клик.

![CodesSkal — стартовый экран](docs/screenshots/01-hero.png)

## Что нового

- **Настоящий PTY-терминал** в студии: `xterm.js` + `node-pty` + WebSocket, интерактивные `vim`, `top`, REPL, изменение размера, несколько клиентов на одну сессию. Это уже не «консоль после завершения».
- **Непрерывный SkalDeep**: фоновый поток кадров экрана (1–10 к/с), живой предпросмотр в студии, статус **«Наблюдает»** после `finish`, новая цель/подсказка без перезапуска, плавный останов. В Electron — прозрачный click-through оверлей поверх всего рабочего стола: указатель, кольца клика, линии перетаскивания, подписи действий и субтитры.
- **Автоматическое сжатие контекста**: при приближении к порогу агент суммирует старые ходы в структурированное резюме (цель, решения, файлы, проверки, следующие шаги) и продолжает с ними. Полная история остаётся в SQLite; в чате есть баннер с раскрываемым резюме. Порог и бюджет настраиваются.
- **Встроенный локальный Whisper** (Transformers.js + ONNX Runtime): распознавание речи работает без API-ключей и без передачи аудио наружу. Модель скачивается один раз в `~/.codeskal/models/transformers`. Голос в SkalDeep в Electron записывает клип через `MediaRecorder` и распознаёт его локальным (или настроенным удалённым) STT.
- **MCP: stdio + Streamable HTTP + legacy HTTP+SSE**, Bearer-токен или `${ENV_VAR}`, произвольные заголовки, OAuth 2.1 с discovery метаданных, PKCE, динамической регистрацией клиента и автоматическим refresh токена.
- **Плагины стали глубже**: кроме `session.start` / `user.prompt` работают перехватчики `tool.before` (переписать аргументы или заблокировать вызов), `tool.after` (переписать/дополнить результат), `assistant.response` (переписать финальный ответ) и `session.end`.
- **Полноценные установщики**: Windows NSIS + portable, Linux AppImage + `.deb`, macOS `.dmg` + `.zip` (CI). Приложение самодостаточно: сервер внутри Electron запускается тем же бинарём в режиме `ELECTRON_RUN_AS_NODE`, системный Node.js не требуется. Проверено на Windows с полностью удалённым из `PATH` Node.js.
- **Реальный редизайн и оптимизация**: новая нейтральная палитра, сдержанный акцент, «командная колода» подсказок вместо маркетингового баннера, переработанные сайдбар, чат, настройки и SkalDeep. Начальный JS-бандл уменьшен примерно на 45% в gzip, тяжёлые модули (xterm, Markdown, подсветка синтаксиса, настройки, SkalDeep) загружаются по требованию.

## Скриншоты

Все изображения сняты автоматическим Playwright-тестом из реального интерфейса против локального mock-провайдера.

| | |
|---|---|
| ![Чат и инструменты](docs/screenshots/03-chat.png) Чат: план, инструменты, ответ | ![Автосжатие контекста](docs/screenshots/03b-compaction.png) Автосжатие контекста |
| ![PTY-терминал](docs/screenshots/05b-terminal.png) Настоящий PTY-терминал | ![SkalDeep наблюдает](docs/screenshots/15b-skaldeep-watch.png) SkalDeep: живой поток и наблюдение |
| ![Настройки](docs/screenshots/07-settings-appearance.png) Внешний вид | ![Бумажная тема](docs/screenshots/08-settings-paper.png) Тема «Бумага» |
| ![Electron](docs/screenshots/19-desktop-packaged.png) Упакованный CodesSkal (без Node.js в PATH) | ![Mobile](docs/screenshots/16-mobile-hero.png) Мобильный экран |
| ![Проверка моделей провайдера](docs/screenshots/09b-provider-discovery.png) Автоматическая проверка моделей провайдера | ![MCP HTTP и OAuth](docs/screenshots/11b-settings-mcp.png) MCP: Streamable HTTP и OAuth |

Остальные кадры — в [docs/screenshots](docs/screenshots): подтверждения с diff, Git, предпросмотр файлов, палитра команд, провайдеры, агент, диагностика, English UI, SkalDeep, MCP/OAuth и STT.

## Установка и запуск

### Готовые сборки (папка `release/`)

| Платформа | Файлы | Примечание |
|---|---|---|
| Windows x64 | `CodesSkal-Setup-0.2.1-x64.exe` — установщик, 176,6 МБ (NSIS: выбор папки, ярлыки, деинсталлятор); `CodesSkal-Portable-0.2.1-x64.exe` — портативный, 147,5 МБ | Собрано, установлено и проверено локально на Windows 11 |
| Linux x64 | `linux/CodesSkal-0.2.1-linux-x86_64.AppImage` (185,5 МБ), `linux/CodesSkal-0.2.1-linux-amd64.deb` (142,9 МБ) | Собрано в Ubuntu 24.04 (WSL) реальным `electron-builder`; приложение запущено под Xvfb, CI собирает на Ubuntu 22.04 |
| macOS Apple Silicon / Intel | `.dmg` и `.zip` для `arm64` и `x64` (CI) | Собираются workflow `.github/workflows/build.yml` на `macos-14` и `macos-15-intel`; локально Mac-сборка не выполнялась |

Сборки **не подписаны** (нет сертификатов Apple/Microsoft). Windows SmartScreen и macOS Gatekeeper могут предупредить: на macOS откройте приложение через «Открыть» в контекстном меню или `xattr -dr com.apple.quarantine /Applications/CodesSkal.app`. Для подписи добавьте сертификаты в секреты CI.

**Приложение не требует системного Node.js.** Сервер, `node-pty`, `sharp` и захват экрана работают внутри Electron. Для инструментов `listen_audio`/`watch_video` нужен `ffmpeg`/`ffprobe` в `PATH` (или путь в настройках); диагностика подскажет, если их нет. Ollama, если используется, запускается отдельно.

Linux: сделайте файл исполняемым (`chmod +x CodesSkal-*.AppImage`) или установите `sudo apt install ./CodesSkal-0.2.1-linux-amd64.deb`. Для SkalDeep в X11/Wayland (через XWayland) могут понадобиться права на захват экрана и эмуляцию ввода.

### Из исходников

Требования: Node.js 24+, npm, Git. Для медиа — ffmpeg. `node-pty` под Windows/Linux/macOS ставит или собирает нативный модуль при `npm install` (на Linux нужны `build-essential` и `python3`).

```bash
npm install
npm run build          # веб-студия + сервер + CLI
npm start              # http://127.0.0.1:4317
npm run desktop        # Electron-приложение (самодостаточное)
```

Разработка: `npm run dev` поднимает API и Vite одновременно. CLI: `node dist/cli.js`.

### Установщики и CI

```bash
npm run dist:win       # NSIS + portable (Windows x64)
npm run dist:mac       # dmg + zip (на macOS; arch — текущая)
npm run dist:linux     # AppImage + deb (на Linux x64)
```

Workflow `.github/workflows/build.yml`: `test` (typecheck, build, Vitest, CLI-check), `ui` (Playwright-проверка и скриншоты), `build` (матрица Windows x64, macOS arm64, macOS x64, Linux x64), `release` по тегу `v*` — прикрепляет все артефакты к GitHub Release. Сборка macOS запускается только на macOS-раннерах, поэтому `.dmg` создаётся в CI; в этом рабочем окружении без macOS-хоста он не проверялся. Linux-артефакты в `release/linux` собраны локально в WSL Ubuntu 24.04.

На Windows/Linux для кросс-сборки удобно использовать готовые скрипты: `scripts/wsl-setup-node.sh`, `scripts/wsl-build-linux.sh`.

## CLI

```bash
codeskal                          # интерактивный REPL (RU/EN, /help, /compact, /mode, /skill, /plugin)
codeskal "Объясни архитектуру"    # одноразовый запрос
codeskal run --mode auto "Исправь тесты и проверь"   # --json, --cwd, --session, --continue, --max-steps
codeskal serve                    # сервер студии
codeskal doctor                   # окружение, медиа, компьютер, провайдер, MCP, STT
codeskal models / config show|get|set|path
codeskal sessions list|show|export|fork|delete
codeskal plugin list|add|enable|disable|remove|example
codeskal skaldeep [--yes]         # запуск SkalDeep из терминала
```

Slash-команды, режимы Plan / Agent / Auto (по умолчанию правки и команды требуют подтверждения), пользовательские режимы из `.codeskal/modes/*.json`, навыки, глобальные и проектные инструкции `AGENTS.md` / `CODESKAL.md` / `CLAUDE.md` — как в 0.1.0.

## SkalDeep

SkalDeep — кросс-платформенный аналог SkyDive: агент видит экран, двигает курсор, кликает, печатает, перетаскивает, прокручивает, комментирует и озвучивает. Доступен в веб-студии и Electron; в Electron `Ctrl+Shift+Space` открывает кокпит из любого приложения.

- **Обычный режим**: шаг → скриншот → JSON-решение → действия → новый скриншот; после `finish` статус `done`.
- **Непрерывный режим** (переключатель «Поток» в кокпите или Настройки → SkalDeep): независимый цикл захвата идёт с частотой 1–10 к/с, кадры уходят в студию отдельными SSE-событиями `frame` (троттлинг: только изменившиеся кадры + heartbeat раз в секунду). После `finish` агент переходит в `watching` — поток продолжается, а новая цель или подсказка мгновенно запускает новый этап с самым свежим кадром. «Стоп» завершает сеанс, «Поток» можно выключить на лету.
- **Steering, pause/resume, stop, Esc Esc** работают как раньше; в режиме наблюдения steer становится новой целью. В кокпите видны шаги, действия, указатель, статус, fps и субтитры.
- **Оверлей Electron** (`public/overlay.html`): прозрачное always-on-top окно на весь экран, не перехватывающее мышь. Рисует кольца клика, кольца двойного клика, пунктирные линии drag, подписи действий и субтитр текущей реплики; исчезает, когда SkalDeep не активен.
- **Голос**: в браузере — Web Speech API; в Electron и без SpeechRecognition — запись через `MediaRecorder` → `POST /api/stt/transcribe` → встроенный/удалённый STT. Озвучка — `speechSynthesis`.
- **Конфигурация**: `computer.continuous`, `computer.continuousFps`, `computer.maxSteps`, `mouseSpeed`, `stepDelayMs`, личные инструкции, автоозвучка.

## SkalDeep Sense: изображения, видео, музыка и звук

- **`view_image`** — читает PNG/JPEG/WebP/GIF/BMP и другие форматы через sharp, готовит JPEG 1800px и прикладывает к следующему ходу модели.
- **`watch_video`** — ffmpeg извлекает кадры (по умолчанию 6, до 12) и звуковую дорожку; кадры идут как изображения, аудио analysed через DSP + STT.
- **`listen_audio`** — реальный анализ сигнала: громкость EBU R128 LUFS, peak/RMS, BPM (автокорреляция спектрального потока), тональность (Krumhansl), спектральный центроид/rolloff/flatness, полосы, паузы, энергетический таймлайн и waveform. Речь расшифровывается встроенным Whisper или удалённым `/audio/transcriptions`. Если у профиля задана `audioModel`, аудио прикладывается нативно (`input_audio`).
- **STT**: `media.stt.engine` = `auto` (настроенный remote → OpenAI-фолбэк → локальный Whisper), `local` или `remote`. Локальный движок — `@huggingface/transformers` + ONNX Runtime, модель по умолчанию `onnx-community/whisper-tiny` (квантизация q8), кэш в `~/.codeskal/models/transformers`. В тесте на синтезированной фразе «Hello world. This is a local speech recognition test…» модель выдала «Hello world.»; качество `tiny` скромнее у длинной речи — выберите `whisper-base` / `Xenova/whisper-small` в настройках.
- Медиа-инструменты работают, только если установлен ffmpeg; диагностика показывает его версию.

## Плагины, хуки, навыки, команды и режимы

Плагин — папка с `plugin.json` и/или структурой `skills/`, `commands/`, `modes/`, `hooks.json`, `mcp.json`, `INSTRUCTIONS.md`. Установка: Настройки → Плагины и навыки, либо `codeskal plugin add <папка|git-url|...>`; пример — `examples/plugins/release-kit/`.

Хук — shell-команда; получает JSON в stdin (`event`, `at`, `pluginId`, `sessionId`, `cwd` и полезная нагрузка), а также `CODESKAL_EVENT`, `CODESKAL_CWD`, `CODESKAL_PAYLOAD`. Рабочий каталог — папка плагина. Таймаут 15 с.

| Событие | Когда | Что может вернуть в stdout |
|---|---|---|
| `session.start` | начало запуска агента | текст → контекст системного промпта |
| `user.prompt` | перед ответом на сообщение | текст → контекст системного промпта |
| `tool.before` | до подтверждения и выполнения инструмента | JSON `{"args":{…}}` — дополнить/переписать аргументы; `{"block":true,"reason":"…"}` или `{"allow":false}` — заблокировать вызов |
| `tool.after` | после выполнения инструмента | JSON `{"output":"…"}` — заменить результат; `{"append":"…"}` — дополнить результат |
| `assistant.response` | перед сохранением финального ответа | JSON `{"text":"…"}` или непустой текст — заменить ответ |
| `session.end` | завершение запуска (fire-and-forget) | результат не влияет; удобно для уведомлений/логов |

Например, хук `tool.before` может запретить `run_command` с опасными флагами, а `tool.after` — отредактировать длинный вывод или добавить ссылку на артефакт. Несколько плагинов выполняются по порядку; структурированные ответы применяются последовательно. Полноценного маркетплейса с рейтингами нет — установка локальная/по URL, каталог примеров в репозитории.

## MCP-серверы

Поддерживаются три транспорта (Настройки → MCP-серверы или `mcpServers` в конфиге):

- **stdio** — `command`, `args`, `env`, `cwd` (как раньше);
- **Streamable HTTP** — `transport: "streamable-http"`, `url`; POST JSON-RPC, ответы `application/json` или `text/event-stream`, заголовок `Mcp-Session-Id`, `MCP-Protocol-Version: 2025-06-18`;
- **HTTP + SSE (legacy)** — `transport: "sse"`, `url`; долгоживущий GET-поток, событие `endpoint`, POST сообщений.

Авторизация: `bearerToken`, `bearerTokenEnv` (имя переменной окружения), произвольные `headers`, либо OAuth 2.1. Кнопка «Войти через OAuth» в настройках запускает поток: discovery `/.well-known/oauth-protected-resource` → metadata authorization server → dynamic client registration (если нужна) → Authorization Code + PKCE S256 → callback CodesSkal → сохранение access/refresh токенов → автоматический refresh перед истечением. Можно задать `authorizationUrl`, `tokenUrl`, `registrationUrl`, `clientId`, `clientSecret`, `scopes` вручную в `oauth`. Токены хранятся в `config.json` (как и API-ключи).

Инструменты MCP видны агенту как `mcp__<server>__<tool>`, учитываются `annotations.readOnlyHint`, возвращаются текст, изображения, аудио, ресурсы и `structuredContent`. Диагностика: «Проверить» в настройках или `GET /api/doctor`.

## Сжатие контекста

- Включается в Настройках → Агент и режимы (по умолчанию включено). «Бюджет контекста» — рабочий лимит токенов (по умолчанию 64 000), «Порог сжатия» — доля бюджета (по умолчанию 72%).
- Перед обращением к модели агент оценивает системный промпт, инструменты и сообщения. При превышении порога старые ходы суммируются отдельным вызовом (без инструментов) в структурированное резюме: цель, решения, файлы, проверки, следующие шаги. Синтетическое резюме + сохранённый «хвост» заменяют старые сообщения только в запросе к провайдеру.
- В SQLite остаются все исходные сообщения; `session.meta.compaction` хранит резюме, `cutoffMessageId` (первое сохранённое сообщение после резюме), статистику и модель. В веб-чате показывается баннер с раскрываемым Markdown-резюме; в CLI выводится строка о сжатии. Расход суммаризатора учитывается в usage. При ошибке суммаризатора агент продолжает с обрезкой старых сообщений. Ручной `/compact` и `POST /api/sessions/:id/compact` по-прежнему доступны.
- Для маленьких локальных моделей уменьшите бюджет (например, 16 000–32 000) и при необходимости поднимите порог до 80–85%.

## Провайдеры

Встроенные профили: **DeepSeek**, **OpenAI**, **Anthropic**, **OpenRouter**, **Ollama** (локально, без ключа), плюс свои OpenAI-совместимые и Anthropic-совместимые профили. Поддерживаются streaming SSE, reasoning/thinking-дельты, tool calls, usage, vision и нативный звук (`audioModel`), повторы при несовместимых параметрах. Ключи можно задать в настройках или через `DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `CODESKAL_API_KEY`. **Демо-провайдера нет**: без настроенного профиля приложение подсказывает, что подключить; mock-провайдер используется только в тестах.

**Проверка моделей.** Заполните Base URL и API-ключ в карточке провайдера (для нового профиля — «Добавить свой API») и нажмите «Проверить модели» или Enter в поле Base URL / API-ключа. Сервер (`POST /api/providers/discover-models`) сам определяет протокол:

- OpenAI-совместимые API и шлюзы: `GET {base}/models` (при 404 — `{base}/v1/models`), Bearer-токен; понимает форматы `data`, `models`, `items` и plain-array, включая метаданные OpenRouter (`architecture.input_modalities`, `supported_parameters`, `context_length`).
- Anthropic: `GET {base}/v1/models` с `x-api-key` и `anthropic-version`, постраничная выборка (`has_more` / `last_id` → `after_id`).
- Ollama: `/v1/models` и/или нативные `/api/tags` + `/api/show` (capabilities `tools`, `vision`, `thinking`); работает даже на старых версиях Ollama без OpenAI-эндпоинта.

Найденные модели (все, включая embedding, TTS, Whisper и image-модели) записываются в «Подсказки моделей». Для чата по умолчанию выбирается сильнейшая подходящая модель (исключаются embedding/whisper/TTS/image/realtime/rerank и т.п.); текущая модель сохраняется, если она есть в новом списке. Vision- и аудиомодель выбираются по метаданным провайдера, а при их отсутствии — по именам (`-vl`, `vision`, `omni`, `audio-preview`, Claude/Gemini/GPT-4o и т. д.); невалидные прежние значения заменяются или очищаются. В форме появляются счётчик найденного, предупреждения, кликабельные чипы (клик делает модель основной) и выпадающие списки для vision/audio. Изменения уже подставлены в форму — проверьте их и нажмите «Сохранить провайдера». При ошибке (401/403, пустой список, 404, таймаут, нет соединения) показывается конкретная причина с подсказкой, что проверить. Живой каталог OpenRouter (490 моделей на момент проверки) был разобран без ключа; полный сценарий для своего провайдера проверяется в UI-тесте.

## Настройки, данные и безопасность

`~/.codeskal/`: `config.json` (настройки, профили, ключи, MCP), `codeskal.db` (SQLite WAL), `artifacts/`, `uploads/`, `models/transformers/` (локальный Whisper), `plugins/`, `skills/`, `commands/`, `modes/`, глобальные `AGENTS.md`/`CODESKAL.md`.

- Внешний вид: «Обсидиан», «Бумага», «Полночь»; шесть акцентов; плотность (компактно/сбалансированно/просторно); масштаб текста; шрифты Manrope/System и JetBrains Mono/System; анимации, зерно, серифный логотип, отображение рассуждений, токенов, времени, аргументов инструментов, перенос кода.
- Настройки разделов: Внешний вид, Модель и провайдеры, Агент и режимы, SkalDeep, Медиа и голос, MCP, Плагины и навыки, Горячие клавиши, Система и данные.
- Локальный сервер слушает `127.0.0.1:4317` (или `CODESKAL_PORT`, `--port`); аутентификации нет — при `--host 0.0.0.0` публикуйте только в доверенной сети. API-ключи и OAuth-токены хранятся в `config.json` в открытом виде; не коммитьте `~/.codeskal`. Сервер рассчитан на доверенного локального пользователя; инструменты файловой системы ограничены рабочей папкой и каталогами вложений.
- Переменные: `CODESKAL_HOME`, `CODESKAL_PORT`, `CODESKAL_HOST`, `CODESKAL_FFMPEG_PATH`, `CODESKAL_FFPROBE_PATH`, `CODESKAL_API_KEY`, `CODESKAL_NODE` (запустить десктоп-сервер системным Node вместо встроенного), `CODESKAL_DESKTOP_DEVTOOLS=1`.

## Производительность

Замеры сделаны на этой машине (Windows 11, Node 24.14.1) по отчёту `vite build`:

| | 0.1.0 | 0.2.1 |
|---|---|---|
| Основной JS (min) | 896 КБ | 479,1 КБ |
| Основной JS (gzip) | 262 КБ | 146,8 КБ |
| CSS (gzip) | ~158 КБ min | 29,1 КБ gzip |
| Тяжёлые части | всё в одном чанке | Markdown/GFM 49,7 КБ gzip, xterm 86,2 КБ gzip, настройки 21,6 КБ, SkalDeep 7,4 КБ — по требованию |
| Подсветка кода | все языки в основном чанке | highlight.js core + 17 грамматик отдельными ленивыми чанками |

Что изменено по существу:

- **Загрузка**: ленивые маршруты `/settings` и `/skaldeep`, ленивый `TerminalTab` (xterm монтируется только при первом открытии вкладки и остаётся жив при переключении вкладок), ленивый Markdown и ленивая подсветка кода. Шрифты — только латиница и кириллица локальными WOFF2, без внешних CDN. Service worker кэширует оболочку и хешированные ассеты; API и SSE всегда идут в сеть.
- **Рендер**: дельты стрима батчатся в Zustand примерно раз в 24 мс вместо `setState` на каждый токен; готовые сообщения мемоизированы (`React.memo`), стабильный обработчик форка не ломает мемоизацию; строки таймлайна SkalDeep мемоизированы, кадры обновляют только скриншот и счётчики. В xterm — FitAddon, ResizeObserver и rAF-коалесцинг resize.
- **Сеть/SkalDeep**: кадры потока передаются отдельными SSE-событиями, дубликаты отбрасываются по SHA-1, состояние не перепубликуется на каждый кадр; live-предпросмотр хранит только последний кадр. В маршрутах PTY WebSocket бинарные кадры без permessage-deflate; на сервере heartbeat.
- **Сервер**: SQLite WAL + `synchronous=NORMAL`, кэш страниц 16 МБ, `temp_store=MEMORY`, авто check-point; индексы по сессиям/сообщениям/родителю; статика с `Cache-Control: immutable` для хешированных ассетов, `no-cache` для `index.html`/`sw.js`; `sw.js` версионируется.
- **Установщик**: `npmRebuild: false` для Electron (нативные модули уже N-API/пребилды), сервер использует Electron как Node, не требуется внешний рантайм; native-зависимости остаются в `node_modules`.
- **Размер установщиков**: хук `scripts/after-pack.cjs` после упаковки оставляет только ONNX Runtime целевой платформы/архитектуры, удаляет ненужный браузерный `onnxruntime-web`, web-сборку Transformers.js и 327-МБ CUDA-провайдер на Linux. Это уменьшило Windows Setup с 242 до 176,6 МБ, portable с 183 до 147,5 МБ, Linux AppImage примерно с 456 до 185,5 МБ, `.deb` с 282 до 143 МБ. Локальный Whisper после обрезки проверен в упакованном Windows-приложении.

Узкие места, которые честно остаются: ffmpeg и ML-инференс локального Whisper выполняются в процессе Node (не в отдельных worker-потоках) и могут кратковременно занимать CPU; непрерывный захват экрана на Windows ограничен скоростью `nut-js`/кодировщика (реалистично 4–10 к/с, зависит от разрешения); виртуализации DOM для тысяч сообщений нет — вместо неё батчинг стрима, мемоизация и компактный рендер.

## Проверка качества

```bash
npm run typecheck    # TypeScript strict: backend + web
npm test             # Vitest: ядро, агент, провайдеры, MCP, hooks, SkalDeep, PTY, сервер
npm run cli:check    # сквозные проверки CLI через реальный HTTP mock-провайдер
npm run ui:check     # сборка + Playwright: 37 проверок, 25 скриншотов
node scripts/desktop-check.mjs --packaged --minimal-path   # упакованный Electron без Node в PATH
npm run check        # typecheck + build + test + cli:check + ui:check
```

Что реально проверено в этом окружении (Windows 11, Node 24.14.1, ffmpeg 8.1.1, Electron 45.8.2):

- **51/51 Vitest в 8 файлах**: SQLite, контекст/плагины, файловые инструменты, shell, Git; `view_image` с реальным PNG; аудио-анализ на реальном MP3; кадры из MP4; OpenAI-совместимый и Anthropic SSE; MCP stdio (текст/изображения), MCP Streamable HTTP (JSON и SSE-ответы, session id, bearer, заголовки), legacy HTTP+SSE, OAuth discovery + DCR + PKCE + refresh; агентный цикл с подтверждениями, памятью разрешений, субагентами, vision-переключением, ошибками, лимитом шагов; автосжатие (порог, резюме, сохранность истории, повторное использование, отключение); плагинные перехватчики `tool.before`/`tool.after`/`assistant.response`/`session.end`; SkalDeep с непрерывным потоком кадров, `watching`, новой целью, остановкой; PTY (реальный shell, ввод, resize, exit) и WebSocket-мост (несколько клиентов); проверка моделей провайдера: OpenAI-совместимый `/v1/models`, fallback `/models` → `/v1/models`, классификация по метаданным и именам, Ollama `/api/tags` + `/api/show`, пагинация Anthropic, сохранение валидного текущего выбора, 401/404/пустой список/неверный URL; HTTP API.
- **CLI**: 18/18 проверок, включая версию, config, полный Auto-прогон с созданием файла, Plan без изменений, сессии, плагины; ручной smoke `npm run serve`.
- **UI**: Playwright 1440×920 и 390×844 — hero, чат, два подтверждения с diff, 9 инструментальных карточек, план, автосжатие с баннером и раскрытием резюме, Git-diff, просмотр файла, настоящий PTY-ввод, палитра, темы, провайдеры, **добавление своего провайдера с кнопкой «Проверить модели»: получение 8 моделей, автозаполнение default/vision/audio и подсказок, сохранение каталога в профиль**, агент, диагностика, MCP HTTP/OAuth-поля, локальный STT-выбор, English/RU, SkalDeep: непрерывный поток → `watching` → новая цель (6 шагов) → стоп, мобильные drawer/ввод; ошибок консоли и страницы нет. Скриншоты в `docs/screenshots`.
- **Electron/установщики**: `npm run desktop` и `release/win-unpacked/CodesSkal.exe` запускаются; проверка `--packaged --minimal-path` с PATH без Node.js: встроенный backend поднялся, `/api/doctor` показал рабочий захват экрана 1920×1080, PTY-терминал подключился и выполнил `Write-Output ('SKAL_PKG_' + (6*7))` → `SKAL_PKG_42`, загрузилось второе окно оверлея. Тот же набор проверок прошёл для копии, установленной из NSIS-установщика (тихая установка → запуск → тихое удаление). Linux-сборка (AppImage и `.deb`, Ubuntu 24.04 WSL) распакована и запущена под Xvfb: `/api/health` вернул `ok`, `version 0.2.1`, `platform linux`, backend Node `v24.24.0`; `/api/doctor` показал `computerOk: true`; загрузились главное окно и `overlay.html`.
- **Локальный Whisper**: реальная транскрипция синтезированной речи (SAPI WAV) через `@huggingface/transformers` + `onnxruntime-node`; модель `onnx-community/whisper-tiny` скачалась при первом запуске и выдала «Hello world.». Тот же путь через `POST /api/stt/transcribe` проверен внутри упакованного Electron с `PATH` без Node.js и ffmpeg (ffmpeg передан явным путём) — результат «Hello world.».

Что не проверено локально и требует вашей машины/CI:

- реальные облачные ответы DeepSeek / OpenAI / Anthropic / OpenRouter и качество tool-use конкретных моделей (протоколы проверены на локальных серверах);
- микрофон вживую (Web Speech и MediaRecorder требуют разрешения браузера/пользователя) и системное воспроизведение TTS;
- управление реальным рабочим столом в SkalDeep: в тестах использован fake-компьютер, а в desktop-check — только чтение экрана; реальные клики/ввод не выполнялись, чтобы не мешать рабочему столу;
- macOS-сборка `.dmg`/`.zip` (нет macOS-хоста); работа Linux-приложения на реальном рабочем столе с GTK/Wayland и системным вводом-выводом (проверен только headless-запуск под Xvfb);
- платформенные разрешения macOS (Screen Recording / Accessibility) и подпись/нотаризация сборок;
- реальный OAuth-вход в сторонний MCP-сервер (протокол проверен end-to-end на локальном OAuth-сервере).

## Честные границы 0.2.1

- **SkalDeep** — это не поток токенов модели: кадры экрана идут непрерывно, но модель по-прежнему решает шагами по скриншоту. Оверлей рисует аннотации поверх рабочего стола в Electron; в браузерной версии — указатель, ripple и текстовые аннотации на сцене. В браузере голос — Web Speech API; локальный Whisper подключён для Electron/записи клипов. Реальные манипуляции мышью на вашей ОС зависят от прав и `nut-js`.
- **Mac/Linux** собираются workflow; локально проверены Windows (включая установку/удаление из NSIS) и Linux-сборка в WSL (headless-запуск под Xvfb). macOS-сборки появятся после запуска CI на macOS-раннере; подпись отсутствует.
- **MCP** реализует stdio, Streamable HTTP, legacy SSE и OAuth 2.1 (discovery, DCR, PKCE, refresh). Не реализованы MCP resources/prompts как отдельные инструменты и Elicitation; sampling-запросы сервера не поддерживаются.
- **Проверка моделей** использует то, что отдаёт провайдер: OpenAI-совместимый `/models` часто не содержит модальностей, поэтому vision/audio определяются по именам; у нестандартных названий возможна ручная правка. Anthropic и OpenRouter сообщают метаданные, Ollama — capabilities через `/api/show`. Модель по умолчанию выбирается эвристическим рейтингом, а не замером качества; в спорных случаях выберите чипом вручную.
- **Плагины** — лёгкий собственный формат с шестью событиями и структурированными перехватчиками. Маркетплейса с рейтингами и автоматических обновлений нет; управление — через UI/CLI и файлы.
- **STT** встроенный Whisper — модель `tiny` по умолчанию; качество и скорость зависят от выбранной ONNX-модели и CPU. Скачивание модели при первом использовании требует сети; офлайн — после скачивания. Распознавание длинных файлов идёт до 30 минут.
- **Медиа**: смысл музыки без аудио-модели — это измеренные темп, тональность, LUFS, спектр, структура и расшифровка речи, а не «узнавание песни по названию». Нативное прослушивание зависит от `audioModel` провайдера.
- **Установщики** не подписаны; Windows установщик и portable больше из-за встроенного ONNX Runtime и node_modules (asar отключён ради нативных модулей).
- **Производительность**: начальный бандл и рендер оптимизированы, но это не формальный Lighthouse-бенчмарк; замеры даны по размеру чанков и функциональным тестам. Локальный Electron-сервер — доверенная однопользовательская среда без аутентификации.
- **Демо-провайдера нет** намеренно.

## Дизайн

Направление 0.2.x — **«тихий измерительный прибор»**: спокойная нейтральная графика, тёплый костяной текст, один сдержанный сигнальный акцент и редакторская типографика. От Codex взяты дисциплина, плотность и ясность действия; от Claude Code — тёплая бумажная тема, выразительный серифный акцент и уважение к чтению; от DSH — командный центр с инспектором, прозрачной работой инструментов и живым потоком состояний. Стартовый экран — не баннер, а «командная колода» из четырёх сценариев с категориями; статусы, планы и подтверждения оформлены как рабочие документы, а не карточки-украшения. Три темы (Обсидиан, Бумага, Полночь), шесть акцентов, настраиваемая плотность и масштаб; все стили написаны вручную в `src/web/styles/` на CSS-переменных, без внешних CDN и декоративных градиентных пятен. Шрифты — Manrope Variable, JetBrains Mono Variable и Instrument Serif (локальные WOFF2, латиница + кириллица). Движение объясняет состояние (появление, прогресс, ripple) и отключается настройкой или `prefers-reduced-motion`.

## Архитектура

```text
src/
  core/          agent.ts, store.ts, config.ts, context.ts, mcp.ts, mcp-oauth.ts, pty.ts,
                 provider-models.ts, computer.ts, skaldeep.ts, approval.ts, git.ts, util.ts
    providers/   openai.ts, anthropic.ts, sse.ts, index.ts
    tools/       fs.ts, shell.ts, git-tools.ts, media.ts, index.ts, types.ts
    media/       audio.ts (DSP + STT remote/local), video.ts, attachments.ts
  server/        app.ts (Express API + SSE + OAuth callback), context.ts, index.ts, pty-socket.ts (ws)
  cli/           index.ts, ui.ts
  web/           main.tsx, App.tsx, pages/, components/ (MessageView, RightPanel, TerminalTab,
                 LazyMarkdown, Markdown, ToolCard, SkalDeepPage…), store/useAppStore.ts,
                 lib/highlight.ts, lib/i18n.ts, styles/
desktop/         main.mjs (Electron, overlay, Electron-as-Node backend), preload.cjs, icon.png
public/          favicon.svg, manifest.webmanifest, sw.js, overlay.html, fonts/
examples/        demo-project/ (Aurora Notes), plugins/release-kit/
scripts/         mock-provider.mjs, ui-check.mjs, cli-check.mjs, desktop-check.mjs,
                 wsl-setup-node.sh, wsl-build-linux.sh
tests/           core, agent, providers, mcp, skaldeep, pty, server
docs/screenshots/
release/         Windows Setup/Portable + win-unpacked; linux/ AppImage и .deb
.github/workflows/build.yml
```

**Поток запроса в студии:** `POST /api/chat/stream` → `runAgent` → провайдер (SSE) → события `text_delta`, `reasoning_delta`, `tool_start`, `tool_end`, `plan`, `compaction`, `usage`… → при необходимости `approval_required` → карточка подтверждения → `POST /api/approvals/:id` → инструмент → сообщения в SQLite. Клиент батчит дельты и по `done` перечитывает сессию.

**Новые API 0.2.x:** `POST /api/providers/discover-models`; `GET /api/pty/shells`, `POST /api/pty`, `DELETE /api/pty/:id`, `GET /api/pty`, WebSocket `/api/pty/:id`; `POST /api/skaldeep/continuous {enabled}`, `POST /api/skaldeep/start {goal,voice,continuous}`, SSE `/api/skaldeep/events` (`state` и `frame`); `POST /api/stt/transcribe`; `POST /api/mcp/oauth/start`, `GET /api/mcp/oauth/callback`.

## Лицензия

MIT. См. [LICENSE](LICENSE).
- **Проверка моделей у провайдера**: в карточке любого провайдера (и особенно нового, своего API) появилась кнопка **«Проверить модели»**. Она запрашивает каталог у OpenAI-совместимого `/models`, Anthropic `/v1/models` или Ollama `/api/tags`, определяет назначение моделей и автоматически заполняет подсказки, модель по умолчанию, vision- и аудиомодель.
