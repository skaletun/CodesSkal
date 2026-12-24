/**
 * SkalDeep wire protocol: model decisions, action normalisation, safety policy and
 * streaming line parsing. Pure functions only — no I/O, no timers, fully testable.
 */
import type { SkalDeepAction, SkalDeepApprovalMode, SkalDeepMode, SkalDeepRiskDecision } from '../types.js';

export interface SkalDeepDecision {
  thought: string;
  say: string;
  actions: SkalDeepAction[];
}

const VALID_ACTION_TYPES = new Set<SkalDeepAction['type']>([
  'move', 'click', 'double_click', 'right_click', 'middle_click', 'drag', 'scroll', 'type', 'key', 'hotkey', 'wait', 'say', 'finish', 'inspect',
]);

function coerceNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function clampCoord(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  return Math.max(0, Math.min(1000, Math.round(value)));
}

/** Normalise one raw action object/alias (Claude, UI-TARS, OpenSkydive, Freefall styles are all accepted). */
export function normalizeAction(item: unknown): SkalDeepAction | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const a = item as Record<string, unknown>;
  const rawType = String(a.type ?? a.action ?? a.action_type ?? a.verb ?? '').toLowerCase().replace(/[\s-]+/g, '_');
  const type = (
    rawType === 'left_click' || rawType === 'single_click' || rawType === 'tap' || rawType === 'click_element' ? 'click'
      : rawType === 'doubleclick' || rawType === 'doubletap' ? 'double_click'
        : rawType === 'rightclick' || rawType === 'context_click' ? 'right_click'
          : rawType === 'middleclick' || rawType === 'middle' ? 'middle_click'
            : rawType === 'keypress' || rawType === 'press_key' || rawType === 'press' ? 'key'
              : rawType === 'shortcut' || rawType === 'hot_key' || rawType === 'combination' ? 'hotkey'
                : rawType === 'input' || rawType === 'write' || rawType === 'typing' || rawType === 'text' ? 'type'
                  : rawType === 'drag_and_drop' || rawType === 'drag_and_drop_to' ? 'drag'
                    : rawType === 'wheel' || rawType === 'scroll_down' || rawType === 'scroll_up' ? 'scroll'
                      : rawType === 'done' || rawType === 'complete' || rawType === 'completed' || rawType === 'finished' ? 'finish'
                        : rawType === 'observe' || rawType === 'look' || rawType === 'screenshot' || rawType === 'zoom' ? 'inspect'
                          : rawType
  ) as SkalDeepAction['type'];
  if (!VALID_ACTION_TYPES.has(type)) return undefined;
  const action: SkalDeepAction = { type };
  const x = clampCoord(coerceNumber(a.x ?? a.left ?? a.startX ?? a.start_x));
  const y = clampCoord(coerceNumber(a.y ?? a.top ?? a.startY ?? a.start_y));
  if (x !== undefined) action.x = x;
  if (y !== undefined) action.y = y;
  const toX = clampCoord(coerceNumber(a.toX ?? a.endX ?? a.x2 ?? a.to_x));
  const toY = clampCoord(coerceNumber(a.toY ?? a.endY ?? a.y2 ?? a.to_y));
  if (toX !== undefined) action.toX = toX;
  if (toY !== undefined) action.toY = toY;
  if (typeof a.button === 'string' && ['left', 'right', 'middle'].includes(a.button.toLowerCase())) action.button = a.button.toLowerCase() as SkalDeepAction['button'];
  if (typeof a.text === 'string') action.text = a.text;
  else if (type === 'type' && typeof a.value === 'string') action.text = a.value;
  if (typeof a.key === 'string') action.key = a.key;
  else if (typeof a.key === 'number') action.key = String(a.key);
  if (Array.isArray(a.keys)) action.keys = a.keys.map(String);
  else if (typeof a.keys === 'string') action.keys = a.keys.split(/\s*[+,\s]\s*/).filter(Boolean);
  // A hotkey given as key "CTRL+C" is treated as combo.
  if (type === 'hotkey' && !action.keys?.length && action.key) action.keys = action.key.split(/\s*\+\s*/).filter(Boolean);
  if (type === 'hotkey' && action.keys?.length) delete action.key;
  if (typeof a.direction === 'string' && ['up', 'down', 'left', 'right'].includes(a.direction.toLowerCase())) {
    action.direction = a.direction.toLowerCase() as SkalDeepAction['direction'];
  }
  if (/^scroll_(up|down|left|right)$/.test(rawType)) action.direction = rawType.endsWith('left') ? 'left' : rawType.endsWith('right') ? 'right' : rawType.endsWith('up') ? 'up' : 'down';
  const amount = coerceNumber(a.amount ?? a.steps ?? a.count ?? a.ms ?? a.duration_ms);
  if (amount !== undefined) action.amount = amount;
  if (type === 'scroll' && !action.direction) action.direction = amount !== undefined && amount < 0 ? 'up' : 'down';
  if (typeof a.summary === 'string') action.summary = a.summary;
  if (typeof a.risk === 'string' && ['low', 'medium', 'high'].includes(a.risk.toLowerCase())) action.risk = a.risk.toLowerCase() as SkalDeepAction['risk'];
  if (typeof a.reason === 'string') action.reason = a.reason;
  else if (typeof a.riskReason === 'string') action.reason = a.riskReason;
  if (type === 'finish' && !action.summary && typeof a.text === 'string') action.summary = a.text;
  if (type === 'say' && !action.text && typeof a.message === 'string') action.text = a.message;
  if (type === 'finish' && !action.summary) action.summary = '';
  if (type === 'inspect') {
    // Region inspect: x,y,w,h (normalized) or zoom "in/out" shortcut via amount; no coords means full screenshot observation.
    const w = clampCoord(coerceNumber(a.w ?? a.width)); const h = clampCoord(coerceNumber(a.h ?? a.height));
    if (w !== undefined) (action as SkalDeepAction & { w?: number }).w = w;
    if (h !== undefined) (action as SkalDeepAction & { h?: number }).h = h;
  }
  // Clicks without x/y are allowed: they act at the current pointer position (useful after scroll/hover).
  if (type === 'type' && !action.text) return undefined;
  if (type === 'key' && !action.key) return undefined;
  if (type === 'hotkey' && !action.keys?.length) return undefined;
  if (type === 'wait') action.amount = Math.min(10_000, Math.max(30, Math.round(action.amount ?? 500)));
  return action;
}

/** Normalise a model decision in any common dialect (direct JSON, wrapped action, aliases). */
export function normalizeDecision(raw: unknown): SkalDeepDecision {
  if (!raw || typeof raw !== 'object') throw new Error('Ответ модели не является JSON-объектом.');
  const obj = raw as Record<string, unknown>;
  let rawActions: unknown[] = [];
  if (Array.isArray(obj.actions)) rawActions = obj.actions;
  else if (Array.isArray(obj.action)) rawActions = obj.action;
  else if (obj.action && typeof obj.action === 'object') rawActions = [obj.action];
  else if (typeof obj.type === 'string') rawActions = [obj];
  const actions: SkalDeepAction[] = [];
  for (const item of rawActions.slice(0, 8)) {
    const action = normalizeAction(item);
    if (action) actions.push(action);
  }
  if (obj.confirm === true || obj.needConfirmation === true) {
    const target = actions.find((action) => !['wait', 'say', 'finish', 'inspect'].includes(action.type));
    if (target) {
      target.risk = 'high';
      target.reason = String(obj.riskReason ?? obj.confirmReason ?? obj.reason ?? 'Модель просит подтвердить действие.').trim();
    }
  }
  return {
    thought: String(obj.thought ?? obj.reasoning ?? obj.observation ?? '').trim(),
    say: String(obj.say ?? obj.message ?? obj.narration ?? '').trim(),
    actions,
  };
}

/** Tolerantly parse the JSON decision (code fences, surrounding prose, trailing commas, single quotes). */
export function parseComputerDecision(text: string): { decision?: SkalDeepDecision; error?: string } {
  let cleaned = text.trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) cleaned = cleaned.slice(start, end + 1);
  const attempts: string[] = [cleaned, cleaned.replace(/,\s*([}\]])/g, '$1'), cleaned.replace(/,\s*([}\]])/g, '$1').replace(/'([^']+)'\s*:/g, '"$1":')];
  for (const candidate of attempts) {
    try { return { decision: normalizeDecision(JSON.parse(candidate)) }; } catch { /* next */ }
  }
  // Recovery: models sometimes emit JSON split over lines with raw newlines inside strings.
  try {
    const compact = cleaned.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ');
    return { decision: normalizeDecision(JSON.parse(compact)) };
  } catch (error) {
    return { error: `Не удалось разобрать JSON действия: ${(error as Error).message}. Ответ начинался с: ${text.slice(0, 200)}` };
  }
}

/** Parse the strict JSON of the final-screen verifier. */
export function parseComputerVerification(text: string): { done: boolean; reason?: string } | undefined {
  let cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) cleaned = cleaned.slice(start, end + 1);
  try {
    const obj = JSON.parse(cleaned.replace(/,\s*([}\]])/g, '$1')) as Record<string, unknown>;
    const rawDone = obj.done ?? obj.success ?? obj.completed ?? obj.verified;
    if (typeof rawDone !== 'boolean' && rawDone !== 'true' && rawDone !== 'false') return undefined;
    const done = rawDone === true || rawDone === 'true';
    const reason = String(obj.reason ?? obj.note ?? obj.summary ?? '').trim();
    return { done, ...(reason ? { reason: reason.slice(0, 600) } : {}) };
  } catch {
    return undefined;
  }
}

export function describeRiskAction(action: SkalDeepAction): string {
  if (action.type === 'type') return `Напечатать «${(action.text ?? '').slice(0, 90)}${(action.text ?? '').length > 90 ? '…' : ''}»`;
  if (action.type === 'key') return `Нажать ${action.key ?? ''}`;
  if (action.type === 'hotkey') return `Нажать ${(action.keys ?? []).join(' + ')}`;
  if (action.type === 'scroll') return `Прокрутить ${action.direction === 'up' ? 'вверх' : action.direction === 'left' ? 'влево' : action.direction === 'right' ? 'вправо' : 'вниз'}`;
  if (action.type === 'drag') return `Перетащить (${action.x ?? '—'}, ${action.y ?? '—'}) → (${action.toX ?? '—'}, ${action.toY ?? '—'})`;
  if (action.type === 'inspect') return 'Посмотреть на экран внимательнее';
  if (action.type === 'finish') return 'Завершить задачу';
  if (action.x !== undefined && action.y !== undefined) {
    const label = action.type === 'double_click' ? 'Двойной клик' : action.type === 'right_click' ? 'Правый клик' : action.type === 'middle_click' ? 'Средний клик' : action.type === 'move' ? 'Навести курсор' : 'Клик';
    return `${label} (${action.x}, ${action.y})`;
  }
  return action.type;
}

const RISK_INTENT = /(отправ|send\b|submit|отправить|удал[а-я]*|delete|remove\b|erase|стереть|сотри|оплат[а-я]*|\bpay\b|payment|покуп[а-я]*|purchase|checkout|оформ[а-я]*\s*(заказ|покупк|подписк)|подтверд[а-я]*\s*(заказ|платеж|отправ|покупк)|закро[а-я]*|закрыть|close\s+(the\s+)?(window|tab|app)|quit\b|exit app|выйти из приложения|введи\s+пароль|enter\s+(the\s+)?password|переведи|transfer\s+money|опубликуй|publish|post\s+(the\s+)?(reply|comment|status))/i;
const DESTRUCTIVE_SHORTCUTS = /(delete|shift\+delete|ctrl\+shift\+esc|alt\+f4|ctrl\+w|ctrl\+q|ctrl\+shift\+w|cmd\+q|cmd\+w|cmd\+delete|win[+]l)/i;

function keysOf(action: SkalDeepAction): string[] {
  if (action.type === 'hotkey') return (action.keys ?? []).map((k) => k.toUpperCase());
  if (action.type === 'key' && action.key) return [action.key.toUpperCase()];
  return [];
}

/**
 * Harness-level safety gate: the model cannot be trusted to flag risk itself.
 *  - risky: confirm explicit risk, typed text followed by Enter, destructive shortcuts, credential input,
 *           and send/pay/delete/publish intent in narration;
 *  - all: confirm every input batch;
 *  - off: never confirm (except hard-deny rules that are always enforced by the executor).
 */
export function classifyActionRisk(actions: SkalDeepAction[], mode: SkalDeepApprovalMode, hint = ''): SkalDeepRiskDecision {
  const inputs = actions.filter((action) => !['wait', 'say', 'finish', 'inspect'].includes(action.type) || (action.type === 'move' && (action.risk === 'high' || action.risk === 'medium')));
  const visible = actions.filter((action) => !['wait', 'say', 'finish'].includes(action.type));
  const detail = visible.map(describeRiskAction).join(' · ').slice(0, 380);
  const none: SkalDeepRiskDecision = { risky: false, risk: 'medium', title: 'Подтвердите действие', reason: '', detail };
  if (mode === 'off' || inputs.length === 0) return none;
  if (mode === 'all') return { risky: true, risk: 'high', title: 'Подтвердите следующий ввод', reason: 'Включён режим подтверждения каждого действия с мышью и клавиатурой.', detail };
  const explicit = inputs.find((action) => action.risk === 'high' || action.risk === 'medium');
  if (explicit) {
    return { risky: true, risk: explicit.risk === 'high' ? 'high' : 'medium', title: explicit.risk === 'high' ? 'Важное действие требует подтверждения' : 'Подтвердите действие', reason: explicit.reason || 'Модель отметила действие как требующее вашего согласия.', detail };
  }
  const typeIndex = actions.findIndex((action) => action.type === 'type' && (action.text ?? '').trim().length > 0);
  if (typeIndex >= 0 && actions.slice(typeIndex + 1).some((action) => keysOf(action).some((k) => k === 'ENTER' || k === 'RETURN'))) {
    return { risky: true, risk: 'high', title: 'Отправка или подтверждение данных', reason: 'После ввода текста модель нажимает Enter — это может отправить сообщение, подтвердить форму или оплату.', detail };
  }
  if (actions.some((action) => DESTRUCTIVE_SHORTCUTS.test(keysOf(action).join('+')) || (keysOf(action).includes('DELETE') && keysOf(action).some((k) => ['SHIFT', 'CTRL', 'ALT'].includes(k))))) {
    return { risky: true, risk: 'high', title: 'Удаление или закрытие', reason: 'Сочетание клавиш может удалить данные, закрыть вкладку, окно или приложение.', detail };
  }
  if (actions.some((action) => action.type === 'type' && /password|пароль|passwd|seed phrase|card number|номер карты/i.test(action.text ?? ''))) {
    return { risky: true, risk: 'high', title: 'Ввод конфиденциальных данных', reason: 'Вводимый текст похож на пароль или платёжные данные. Проверьте, что поле безопасно.', detail };
  }
  const haystack = `${hint} ${inputs.map((action) => `${action.reason ?? ''} ${action.summary ?? ''}`).join(' ')}`.trim();
  if (haystack && RISK_INTENT.test(haystack)) {
    return { risky: true, risk: 'high', title: 'Действие может изменить данные или отправить их', reason: hint.trim() ? `Намерение: ${hint.trim().slice(0, 220)}` : 'Описание действия говорит об отправке, оплате, удалении или закрытии.', detail };
  }
  return none;
}

const INSTANT_KEY_ALIASES: Record<string, string> = {
  enter: 'ENTER', 'энтер': 'ENTER', 'интер': 'ENTER', return: 'ENTER', 'возврат': 'ENTER',
  esc: 'ESC', escape: 'ESC', 'ескейп': 'ESC', 'эскейп': 'ESC',
  tab: 'TAB', 'таб': 'TAB', tabulator: 'TAB',
  space: 'SPACE', 'spacebar': 'SPACE', 'пробел': 'SPACE',
  backspace: 'BACKSPACE', 'бэкспейс': 'BACKSPACE', 'бэкспэйс': 'BACKSPACE', 'стереть': 'BACKSPACE',
  delete: 'DELETE', del: 'DELETE', 'удалить': 'DELETE', 'дел': 'DELETE',
  insert: 'INSERT', ins: 'INSERT', home: 'HOME', 'хоум': 'HOME', end: 'END', 'энд': 'END',
  pageup: 'PAGEUP', 'page up': 'PAGEUP', page_up: 'PAGEUP', pagedown: 'PAGEDOWN', 'page down': 'PAGEDOWN', page_down: 'PAGEDOWN',
  up: 'UP', 'вверх': 'UP', 'стрелка вверх': 'UP', down: 'DOWN', 'вниз': 'DOWN', 'стрелка вниз': 'DOWN',
  left: 'LEFT', 'влево': 'LEFT', 'стрелка влево': 'LEFT', right: 'RIGHT', 'вправо': 'RIGHT', 'стрелка вправо': 'RIGHT',
  ctrl: 'CTRL', control: 'CTRL', 'контрол': 'CTRL', 'контроль': 'CTRL', shift: 'SHIFT', 'шифт': 'SHIFT', alt: 'ALT', 'альт': 'ALT', option: 'ALT',
  win: 'WIN', windows: 'WIN', meta: 'META', cmd: 'META', command: 'META', super: 'META', 'виндовс': 'WIN',
  plus: 'PLUS', minus: 'MINUS', comma: 'COMMA', period: 'PERIOD', dot: 'PERIOD', slash: 'SLASH',
};
function instantKeyToken(raw: string): string | undefined {
  const value = raw.trim().toLowerCase().replace(/ё/g, 'е');
  if (!value) return undefined;
  if (INSTANT_KEY_ALIASES[value]) return INSTANT_KEY_ALIASES[value];
  if (/^f([1-9]|1[0-2])$/.test(value)) return value.toUpperCase();
  if (/^[a-z0-9]$/.test(value)) return value.toUpperCase();
  return undefined;
}

export interface InstantCommandResult {
  control?: 'pause' | 'resume' | 'stop';
  say?: string;
  actions?: SkalDeepAction[];
  scroll?: { direction: 'up' | 'down'; amount: number };
  /** Pure control commands never go through approval or a model. */
  controlOnly?: boolean;
}

/**
 * Deterministic voice/text grammar executed without an LLM round-trip.
 * Freefall-style: instant commands go through the same safety gate as model actions.
 */
export function parseInstantCommand(text: string, lastScroll?: { direction: 'up' | 'down'; amount: number; at: number }): InstantCommandResult | undefined {
  const raw = text.trim();
  if (!raw) return undefined;
  const normalized = raw.toLowerCase().replace(/ё/g, 'е').replace(/[.!?]+$/g, '').replace(/\s+/g, ' ').trim();
  if (/^(пауза|приостанови|приостановить|подожди|паузу|pause|hold on|держи)$/.test(normalized)) return { control: 'pause', say: 'Пауза.', controlOnly: true };
  if (/^(продолжай|продолжить|продолжи|дальше|продолжаем|resume|continue|go on)$/.test(normalized)) return { control: 'resume', say: 'Продолжаю.', controlOnly: true };
  if (/^(стоп|остановись|остановить|хватит|стоп стоп|stop|abort|отмена)$/.test(normalized)) return { control: 'stop', say: 'Останавливаюсь.', controlOnly: true };
  const scrollMatch = /^(?:прокрути|прокрутить|пролистай|пролистать|проскролль|scroll)\s+(вниз|вверх|down|up)(?:\s+(?:на\s+)?(\d+))?$/.exec(normalized);
  if (scrollMatch) {
    const direction = scrollMatch[1] === 'вверх' || scrollMatch[1] === 'up' ? 'up' : 'down';
    const amount = Math.min(15, Math.max(1, Math.round(Number(scrollMatch[2]) || 3)));
    return { say: direction === 'down' ? `Прокручиваю вниз на ${amount}.` : `Прокручиваю вверх на ${amount}.`, actions: [{ type: 'scroll', direction, amount }], scroll: { direction, amount } };
  }
  if (lastScroll && Date.now() - lastScroll.at < 15_000 && /^(еще|еще немного|еще чуть-чуть|повтори|сильнее|again|a little more|a bit more|more)$/.test(normalized)) {
    const amount = normalized === 'сильнее' || normalized === 'more' ? Math.min(15, lastScroll.amount * 2) : Math.max(1, Math.round(lastScroll.amount / 2));
    return { say: lastScroll.direction === 'down' ? `Прокручиваю ещё на ${amount}.` : `Прокручиваю ещё вверх на ${amount}.`, actions: [{ type: 'scroll', direction: lastScroll.direction, amount }], scroll: { direction: lastScroll.direction, amount } };
  }
  const pressMatch = /^(?:нажми|нажать|жми|надави|press)\s+(.+)$/.exec(normalized);
  if (pressMatch) {
    const rawKeys = pressMatch[1].replace(/^["'«]|["'»]$/g, '').trim();
    const whole = instantKeyToken(rawKeys);
    if (whole) return { say: `Нажимаю ${whole}.`, actions: [{ type: 'key', key: whole }] };
    const parts = rawKeys.split(/\s*\+\s*|\s+/).filter(Boolean);
    const mapped = parts.map(instantKeyToken);
    if (mapped.length >= 2 && mapped.every(Boolean)) return { say: `Нажимаю ${(mapped as string[]).join(' + ')}.`, actions: [{ type: 'hotkey', keys: mapped as string[] }] };
  }
  const typeMatch = /^(?:напечатай|напечатать|введи|ввести|напиши|type)\s+([\s\S]+)$/.exec(raw);
  if (typeMatch) {
    let value = typeMatch[1].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith('«') && value.endsWith('»')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    // "type a long email to John" is a task for the planner, not literal input; quoted or plain short strings are typed.
    const taskLike = !/^["'«]/.test(typeMatch[1].trim()) && /^(a |an |the )?(long |short |formal |friendly |деловое |формальное |короткое )?(email|e-mail|letter|message|essay|article|document|report|summary|code|program|script|plan|письмо|сообщение|текст|заметку|код|план|эссе|статью|документ|отчёт|отчет)(?=[\s,.!?;:]|$)/i.test(value);
    if (value && !taskLike) return { say: `Ввожу текст (${value.length} симв.).`, actions: [{ type: 'type', text: value }] };
  }
  const hotkeyMatch = /^(?:сочетание|комбинация|hotkey)\s+(.+)$/.exec(normalized);
  if (hotkeyMatch) {
    const mapped = hotkeyMatch[1].split(/\s*[+,\s]\s*/).filter(Boolean).map(instantKeyToken);
    if (mapped.length >= 2 && mapped.every(Boolean)) return { say: `Нажимаю ${(mapped as string[]).join(' + ')}.`, actions: [{ type: 'hotkey', keys: mapped as string[] }] };
  }
  return undefined;
}

/**
 * Line-oriented streaming protocol (Freefall/open-skydive style): the planner may answer either with one JSON
 * object (compatible with all providers) or with one command per line. `StreamLineParser` extracts every
 * complete JSON decision block as it arrives so the executor can start acting before generation finishes.
 */
export class StreamLineParser {
  private buffer = '';
  private consumed = 0;
  /** Feed streamed text; returns any newly-completed decisions (JSON blocks or command lines). */
  push(delta: string): SkalDeepDecision[] {
    this.buffer += delta;
    const found: SkalDeepDecision[] = [];
    // 1. JSON objects delimited by balanced braces (string-aware).
    let start = -1; let depth = 0; let inString = false; let escape = false;
    for (let i = this.consumed; i < this.buffer.length; i++) {
      const ch = this.buffer[i];
      if (inString) {
        if (escape) escape = false;
        else if (ch === '\\') escape = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{') { if (depth === 0) start = i; depth++; }
      else if (ch === '}' && depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) {
          const block = this.buffer.slice(start, i + 1);
          const parsed = parseComputerDecision(block);
          if (parsed.decision) found.push(parsed.decision);
          this.consumed = i + 1;
        }
      }
    }
    if (this.consumed > 4096) { this.buffer = this.buffer.slice(this.consumed); this.consumed = 0; }
    return found;
  }
  /** Extract line-grammar commands (Freefall style) when the model does not use JSON. */
  // eslint-disable-next-line class-methods-use-this
  flushedLines(fullText: string): SkalDeepDecision | undefined {
    const parsed = parseComputerDecision(fullText);
    return parsed.decision;
  }
}

export function modeRuntimeNote(mode: SkalDeepMode): string {
  if (mode === 'dry-run') return '\n\nРЕЖИМ СЕЙЧАС — DRY-RUN (предпросмотр): действия НЕ выполняются, экран намеренно не меняется. Не считай это ошибкой. Продумай план до конца, укажи до четырёх следующих действий с точными координатами и в этом же ответе добавь finish с кратким планом действий.';
  if (mode === 'guide') return '\n\nРЕЖИМ СЕЙЧАС — GUIDE (подсказка): ты ничего не нажимаешь, а показываешь пользователю, куда нажать или что сделать. Определи самый важный следующий элемент, верни действие с его координатами (оно подсветит цель) и finish с короткой инструкцией пользователю.';
  return '\n\nРЕЖИМ СЕЙЧАС — ACT: ты управляешь мышью и клавиатурой. После каждого шага проверяй новый скриншот.';
}
