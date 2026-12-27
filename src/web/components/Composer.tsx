import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowUp,
  AtSign,
  AudioLines,
  BookOpenCheck,
  Brain,
  Check,
  ChevronDown,
  Command,
  CornerDownLeft,
  Cpu,
  FileText,
  Image as ImageIcon,
  Loader2,
  ListOrdered,
  Paperclip,
  Settings2,
  Sparkles,
  Square,
  Target,
  Video,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import type { Attachment, ReasoningEffort } from '../../core/types';
import type { Session } from '../../core/types';
import { fastServiceTier } from '../../core/providers/speed';
import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';
import { getJson, postJson, uploadAttachment } from '../lib/api';
import { basename, formatBytes, formatTokens } from '../lib/format';
import { modeIcon } from './ModeControl';

interface SlashItem {
  name: string;
  description: string;
  hint?: string;
  icon: LucideIcon;
  builtin: boolean;
  run: () => void | Promise<void>;
}

const MAX_UPLOAD = 256 * 1024 * 1024;

interface MentionItem {
  path: string;
  name: string;
  absolute: string;
  size: number;
  mimeType: string;
  kind: Attachment['kind'];
}

/** Find an unfinished "@query" token immediately before the caret. */
function detectMention(value: string, caret: number): { query: string; start: number; end: number } | null {
  const before = value.slice(0, caret);
  const match = /(?:^|[\s(])@([^\s@]*)$/.exec(before);
  if (!match) return null;
  const query = match[1];
  return { query, start: caret - query.length - 1, end: caret };
}

function attachmentIcon(kind: Attachment['kind']): LucideIcon {
  if (kind === 'image') return ImageIcon;
  if (kind === 'audio') return AudioLines;
  if (kind === 'video') return Video;
  return FileText;
}

function statusRu(status: string): string {
  return ({ active: 'в работе', paused: 'на паузе', done: 'выполнена', blocked: 'заблокирована' } as Record<string, string>)[status] || status;
}

export function Composer() {
  const navigate = useNavigate();
  const { t, locale, modeLabel } = useI18n();
  const config = useAppStore((s) => s.config);
  const capabilities = useAppStore((s) => s.capabilities);
  const context = useAppStore((s) => s.context);
  const workspaces = useAppStore((s) => s.workspaces);
  const prefs = useAppStore((s) => s.prefs);
  const session = useAppStore((s) => s.session);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const messages = useAppStore((s) => s.messages);
  const streaming = useAppStore((s) => s.streaming);
  const streamText = useAppStore((s) => s.streamText);
  const streamReasoning = useAppStore((s) => s.streamReasoning);
  const selectedMode = useAppStore((s) => s.selectedMode);
  const selectedProfile = useAppStore((s) => s.selectedProfile);
  const selectedModel = useAppStore((s) => s.selectedModel);
  const liveUsage = useAppStore((s) => s.liveUsage);
  const sendMessage = useAppStore((s) => s.sendMessage);
  const queuedMessagesRaw = useAppStore((s) => s.queuedMessages);
  const removeQueuedMessage = useAppStore((s) => s.removeQueuedMessage);
  const clearQueuedMessages = useAppStore((s) => s.clearQueuedMessages);
  const resumeQueuedMessages = useAppStore((s) => s.resumeQueuedMessages);
  const stopStreaming = useAppStore((s) => s.stopStreaming);
  const steerQueuedMessage = useAppStore((s) => s.steerQueuedMessage);
  const setProfile = useAppStore((s) => s.setProfile);
  const setModel = useAppStore((s) => s.setModel);
  const setReasoningEffort = useAppStore((s) => s.setReasoningEffort);
  const setFastMode = useAppStore((s) => s.setFastMode);
  const fastModeSaving = useAppStore((s) => s.fastModeSaving);
  const setGoal = useAppStore((s) => s.setGoal);
  const updateGoal = useAppStore((s) => s.updateGoal);
  const clearGoal = useAppStore((s) => s.clearGoal);
  const setMode = useAppStore((s) => s.setMode);
  const newSession = useAppStore((s) => s.newSession);
  const replaceActiveSession = useAppStore((s) => s.replaceActiveSession);
  const updatePrefs = useAppStore((s) => s.updatePrefs);
  const toast = useAppStore((s) => s.toast);

  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const [popover, setPopover] = useState<'model' | 'reasoning' | null>(null);
  const [slashFocused, setSlashFocused] = useState(true);
  const [slashIndex, setSlashIndex] = useState(0);
  const [customModel, setCustomModel] = useState('');
  const [compacting, setCompacting] = useState(false);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState('');
  const [mentionItems, setMentionItems] = useState<MentionItem[]>([]);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionLoading, setMentionLoading] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const modelPopoverRef = useRef<HTMLDivElement>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const reasoningPopoverRef = useRef<HTMLDivElement>(null);
  const reasoningTriggerRef = useRef<HTMLButtonElement>(null);
  const dragDepth = useRef(0);
  const mentionRangeRef = useRef<{ start: number; end: number } | null>(null);

  const cwd = session?.cwd || workspaces?.current || '';
  const profile = config?.profiles[selectedProfile] || config?.profiles[config?.provider || ''];
  const mode = context?.modes.find((m) => m.id === selectedMode);
  const readiness = capabilities?.profiles.find((p) => p.id === selectedProfile);
  const ModeIcon = modeIcon(mode?.id || selectedMode, mode?.icon);
  const reasoningLevel = (profile?.reasoningEffort || '') as ReasoningEffort;
  const fastAvailable = !!fastServiceTier(profile, selectedModel || profile?.model || '');
  const fastMode = fastAvailable && config?.ui.fastMode === true;
  const fastHintId = useId();
  const fastLabel = locale === 'en' ? 'Fast mode' : 'Быстрый режим';
  const fastHint = fastAvailable
    ? locale === 'en' ? 'Higher token cost' : 'Выше стоимость токенов'
    : locale === 'en' ? 'Unavailable for this provider or model' : 'Недоступен у выбранного провайдера или модели';
  const fastEstimate = fastAvailable && /^(?:openai\/)?gpt-5\.(?:4|5)(?:-\d{4}-\d{2}-\d{2})?$/.test(selectedModel);
  const toggleFastMode = useCallback(() => {
    if (fastModeSaving) return;
    if (fastAvailable) void setFastMode(!fastMode);
    else toast(fastHint, 'warn');
  }, [fastModeSaving, fastAvailable, setFastMode, fastMode, toast, fastHint]);
  const reasoningLabels: Record<string, { ru: string; en: string }> = {
    '': { ru: 'По умолчанию', en: 'Default' },
    low: { ru: 'Низкий', en: 'Low' },
    medium: { ru: 'Средний', en: 'Medium' },
    high: { ru: 'Высокий', en: 'High' },
  };
  const reasoningCurrent = reasoningLabels[reasoningLevel]?.[locale === 'en' ? 'en' : 'ru'] || reasoningLabels[''][locale === 'en' ? 'en' : 'ru'];

  // Per-session draft persistence.
  const draftKey = `codeskal.draft.${activeSessionId || 'new'}`;
  useEffect(() => {
    try {
      setText(window.sessionStorage.getItem(`codeskal.draft.${activeSessionId || 'new'}`) || '');
    } catch {
      setText('');
    }
    setAttachments([]);
    setPopover(null);
    setMentionOpen(false);
    setMentionItems([]);
    mentionRangeRef.current = null;
  }, [activeSessionId]);

  // "@" file picker: ranked workspace files from the server, debounced while typing.
  useEffect(() => {
    if (!mentionOpen || !cwd) {
      setMentionItems([]);
      setMentionLoading(false);
      return;
    }
    let cancelled = false;
    setMentionLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const res = await getJson<{ items: MentionItem[] }>(`/api/fs/mentions?cwd=${encodeURIComponent(cwd)}&q=${encodeURIComponent(mentionQuery)}&limit=18`);
        if (!cancelled) {
          setMentionItems(res.items);
          setMentionIndex(0);
        }
      } catch {
        if (!cancelled) setMentionItems([]);
      } finally {
        if (!cancelled) setMentionLoading(false);
      }
    }, 90);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [mentionOpen, mentionQuery, cwd]);
  useEffect(() => {
    try {
      if (text) window.sessionStorage.setItem(draftKey, text);
      else window.sessionStorage.removeItem(draftKey);
    } catch {
      // sessionStorage may be unavailable
    }
  }, [text, draftKey]);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = '0px';
    textarea.style.height = text ? `${textarea.scrollHeight}px` : '';
  }, [text]);

  useEffect(() => {
    setCustomModel(selectedModel);
  }, [selectedModel, popover]);

  useEffect(() => {
    const onCompose = (event: Event) => {
      const detail = (event as CustomEvent<string>).detail;
      if (typeof detail !== 'string') return;
      setText(detail);
      window.setTimeout(() => {
        textareaRef.current?.focus();
        const len = detail.length;
        textareaRef.current?.setSelectionRange(len, len);
      }, 30);
    };
    window.addEventListener('codeskal:compose', onCompose);
    return () => window.removeEventListener('codeskal:compose', onCompose);
  }, []);

  useEffect(() => {
    if (!popover) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (modelPopoverRef.current?.contains(target) || modelTriggerRef.current?.contains(target)) return;
      if (reasoningPopoverRef.current?.contains(target) || reasoningTriggerRef.current?.contains(target)) return;
      setPopover(null);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [popover]);

  const reset = () => {
    setText('');
    setAttachments([]);
    setPopover(null);
    setMentionOpen(false);
    setMentionItems([]);
    setMentionQuery('');
    mentionRangeRef.current = null;
  };

  const toggleDeepCheck = useCallback(() => {
    setText((draft) => /^\/deepcheck(?:\s|$)/i.test(draft)
      ? draft.replace(/^\/deepcheck\s*/i, '') : `/deepcheck ${draft}`);
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  }, []);

  const runCompact = async () => {
    if (!activeSessionId) {
      toast(locale === 'en' ? 'Nothing to compact yet.' : 'Пока нечего сжимать: сессия ещё не создана.', 'info');
      return;
    }
    setCompacting(true);
    const id = activeSessionId;
    try {
      const data = await postJson<{ session: Session }>(`/api/sessions/${encodeURIComponent(id)}/compact`, {});
      await replaceActiveSession(data.session);
      toast(t('chat.compacted'), 'success');
    } catch (error) {
      toast((error as Error).message, 'error');
    } finally {
      setCompacting(false);
    }
  };

  const builtinItems: SlashItem[] = useMemo(() => [
    { name: 'new', description: t('chat.cmdNew'), icon: Sparkles, builtin: true, run: () => { newSession(); navigate('/'); } },
    { name: 'compact', description: t('chat.cmdCompact'), icon: Command, builtin: true, run: () => void runCompact() },
    { name: 'diff', description: t('chat.cmdDiff'), icon: Command, builtin: true, run: () => { updatePrefs({ rightPanelOpen: true }); window.dispatchEvent(new CustomEvent('codeskal:right-tab', { detail: 'git' })); } },
    { name: 'plan', description: t('chat.cmdPlan'), icon: Command, builtin: true, run: () => void setMode('plan') },
    { name: 'settings', description: t('chat.cmdSettings'), icon: Settings2, builtin: true, run: () => navigate('/settings') },
    { name: 'clear', description: t('chat.cmdClear'), icon: Command, builtin: true, run: () => setText('') },
    { name: 'fast', description: locale === 'en' ? 'Toggle Fast mode' : 'Переключить быстрый режим', icon: Zap, builtin: true, run: toggleFastMode },
    { name: 'deepcheck', description: locale === 'en' ? 'Research a topic and save a report' : 'Глубоко изучить тему и сохранить отчёт', icon: BookOpenCheck, builtin: true, run: toggleDeepCheck },
    { name: 'goal', description: locale === 'en' ? 'Set a long-running goal: /goal <objective>. The agent works until update_goal marks it done.' : 'Поставить цель надолго: /goal <цель>. Агент работает, пока update_goal не отметит её выполненной.', hint: '<цель>', icon: Target, builtin: true, run: () => { setText('/goal '); window.setTimeout(() => { textareaRef.current?.focus(); const len = 6; textareaRef.current?.setSelectionRange(len, len); }, 20); } },
  ], [t, locale, activeSessionId, newSession, navigate, setMode, updatePrefs, toggleFastMode, toggleDeepCheck]);

  const customItems: SlashItem[] = useMemo(() => (context?.commands ?? []).map((cmd) => ({
    name: cmd.name,
    description: cmd.description,
    hint: cmd.argumentHint,
    icon: Command,
    builtin: false,
    run: () => {
      setText(`/${cmd.name} `);
      window.setTimeout(() => textareaRef.current?.focus(), 20);
    },
  })), [context?.commands]);

  const slashMatch = /^\/([\p{L}\p{N}_-]*)$/u.exec(text);
  const slashQuery = slashMatch ? slashMatch[1].toLowerCase() : '';
  const slashItems = slashMatch && slashFocused
    ? [...builtinItems, ...customItems].filter((item) => !slashQuery || item.name.toLowerCase().includes(slashQuery))
    : [];
  const slashOpen = slashItems.length > 0;
  useEffect(() => {
    setSlashIndex(0);
  }, [slashQuery, slashOpen]);

  const modelReady = readiness?.ready !== false;

  const submit = async () => {
    if (uploadingCount > 0 || compacting) return;
    const raw = text.trim();
    if (!raw && attachments.length === 0) return;
    if (/^\/deepcheck$/i.test(raw) && !attachments.some((attachment) => attachment.kind === 'image' || /\.(?:pdf|txt|md|csv|json)$/i.test(attachment.name))) {
      setText('/deepcheck ');
      toast(locale === 'en' ? 'Enter a topic or attach a photo or document for DeepCheck.' : 'Укажите тему DeepCheck или прикрепите фото или документ.', 'info');
      return;
    }
    if (raw.toLowerCase() === '/fast' && attachments.length === 0) {
      setText('');
      toggleFastMode();
      return;
    }
    if (/^\/goal(?:\s+[\s\S]*)?$/i.test(raw) && attachments.length === 0) {
      const arg = raw.replace(/^\/goal\b/i, '').trim();
      const action = arg.toLowerCase();
      const goal = session?.meta.goal;
      if (!arg || action === 'status') {
        setText('');
        if (goal) toast(locale === 'en' ? `Goal (${goal.status}): ${goal.text}${goal.note ? ` — ${goal.note}` : ''}` : `Цель (${statusRu(goal.status)}): ${goal.text}${goal.note ? ` — ${goal.note}` : ''}`, 'info');
        else toast(locale === 'en' ? 'No goal set. Use /goal <objective>.' : 'Цель не задана. Используйте /goal <цель>.', 'info');
        return;
      }
      if (['pause', 'resume', 'done', 'blocked'].includes(action)) {
        if (!goal) { toast(locale === 'en' ? 'No goal set yet.' : 'Цель ещё не задана.', 'warn'); return; }
        setText('');
        await updateGoal(action === 'pause' ? 'paused' : action === 'resume' ? 'active' : action === 'done' ? 'done' : 'blocked');
        return;
      }
      if (action === 'clear') {
        setText('');
        await clearGoal();
        return;
      }
      if (!modelReady) {
        const reason = readiness?.reason || '';
        toast(locale === 'en' ? `Provider ${profile?.name || ''} is not ready${reason ? `: ${reason}` : ''}.` : `Провайдер ${profile?.name || ''} не готов${reason ? `: ${reason}` : ''}.`, 'warn');
        return;
      }
      reset();
      const created = await setGoal(arg);
      if (created) {
        navigate(`/chat/${created.id}`);
        await sendMessage(`/goal ${arg}`, []);
      }
      textareaRef.current?.focus();
      return;
    }
    if (raw.startsWith('/') && attachments.length === 0) {
      const builtin = builtinItems.find((item) => item.name === raw.slice(1).toLowerCase());
      if (builtin) {
        setText('');
        await builtin.run();
        textareaRef.current?.focus();
        return;
      }
    }
    if (!modelReady) {
      const reason = readiness?.reason || '';
      toast(locale === 'en'
        ? `Provider ${profile?.name || ''} is not ready${reason ? `: ${reason}` : ''}. Add a key in Settings → Models & providers.`
        : `Провайдер ${profile?.name || ''} не готов${reason ? `: ${reason}` : ''}. Укажите ключ в Настройках → Модель и провайдеры.`, 'warn');
      return;
    }
    const sendAttachments = attachments;
    const sendText = raw;
    reset();
    textareaRef.current?.focus();
    await sendMessage(sendText, sendAttachments);
  };

  const selectSlash = (item: SlashItem) => {
    if (item.builtin) {
      setText('');
      void item.run();
      textareaRef.current?.focus();
    } else {
      item.run();
    }
  };

  /**
   * Turn the active @query token into a real file attachment. The file is not uploaded or copied:
   * the message carries its absolute path, and the agent inlines text/code content or routes
   * images/audio/video to the vision/audio/video tools exactly as for a paperclip attachment.
   */
  const selectMention = (item: MentionItem) => {
    const range = mentionRangeRef.current;
    const start = range?.start ?? Math.max(0, text.length);
    const end = range?.end ?? text.length;
    const before = text.slice(0, start);
    let after = text.slice(end);
    if (after && !/^\s/.test(after) && !/\s$/.test(before)) after = ` ${after}`;
    const next = `${before}${after}`;
    setText(next);
    setMentionOpen(false);
    setMentionItems([]);
    mentionRangeRef.current = null;
    setAttachments((prev) => (prev.some((attachment) => attachment.path === item.absolute)
      ? prev
      : [...prev, { id: `mention_${Date.now()}_${item.path.replace(/[^a-zA-Z0-9]/g, '').slice(-24)}`, name: item.name, path: item.absolute, kind: item.kind, mimeType: item.mimeType, size: item.size }]));
    const caret = before.length;
    window.setTimeout(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(caret, caret);
    }, 0);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (mentionOpen) {
      if (mentionItems.length > 0 && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault();
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        setMentionIndex((i) => (i + delta + mentionItems.length) % mentionItems.length);
        return;
      }
      if (mentionItems.length > 0 && (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey))) {
        event.preventDefault();
        selectMention(mentionItems[Math.min(mentionIndex, mentionItems.length - 1)]);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setMentionOpen(false);
        mentionRangeRef.current = null;
        return;
      }
    }
    if (slashOpen) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setSlashIndex((i) => (i + 1) % slashItems.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setSlashIndex((i) => (i - 1 + slashItems.length) % slashItems.length);
        return;
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
        event.preventDefault();
        selectSlash(slashItems[Math.min(slashIndex, slashItems.length - 1)]);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setSlashFocused(false);
        return;
      }
    }
    const sendByEnter = prefs.sendOnEnter ? !event.shiftKey : !event.ctrlKey && !event.metaKey;
    if (event.key === 'Enter' && sendByEnter) {
      event.preventDefault();
      void submit();
    }
  };

  const handleFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (!files.length) return;
    if (!cwd) {
      toast(locale === 'en' ? 'Workspace is not selected.' : 'Рабочая папка не выбрана.', 'warn');
      return;
    }
    const accepted = files.filter((file) => {
      if (file.size > MAX_UPLOAD) {
        toast(`${file.name}: ${locale === 'en' ? 'file is larger than 256 MB' : 'файл больше 256 МБ'}`, 'warn');
        return false;
      }
      return true;
    });
    if (!accepted.length) return;
    setUploadingCount((count) => count + accepted.length);
    for (const file of accepted) {
      try {
        const attachment = await uploadAttachment(file, cwd, activeSessionId);
        setAttachments((prev) => [...prev, attachment]);
      } catch (error) {
        toast(`${file.name}: ${t('chat.uploadFailed')} — ${(error as Error).message}`, 'error');
      } finally {
        setUploadingCount((count) => Math.max(0, count - 1));
      }
    }
  };

  const removeAttachment = (id: string) => setAttachments((prev) => prev.filter((a) => a.id !== id));

  const hasMessages = messages.length > 0 || streaming || !!streamText || !!streamReasoning;
  const queuedMessages = queuedMessagesRaw.filter((item) => !item.sessionId || !activeSessionId || item.sessionId === activeSessionId);
  const footerHint = mode?.permission === 'readonly'
    ? (locale === 'en' ? 'Read-only: files stay untouched' : 'Только чтение: файлы не изменяются')
    : mode?.permission === 'ask'
      ? (locale === 'en' ? 'Edits and commands ask for confirmation' : 'Правки и команды — с подтверждением')
      : (locale === 'en' ? 'Works autonomously inside the workspace' : 'Действует автономно в рабочей папке');

  return (
    <div className={`composer-zone ${hasMessages ? 'has-messages' : 'is-hero'} ${dragOver ? 'is-drag' : ''}`}>
      <div
        className={`composer ${dragOver ? 'is-dragging' : ''}`}
        onDragEnter={(event) => { event.preventDefault(); dragDepth.current++; setDragOver(true); }}
        onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; }}
        onDragLeave={(event) => { event.preventDefault(); dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDragOver(false); }}
        onDrop={(event) => { event.preventDefault(); dragDepth.current = 0; setDragOver(false); if (event.dataTransfer.files?.length) void handleFiles(event.dataTransfer.files); }}
      >
        {queuedMessages.length > 0 && (
          <div className="queue-panel" role="region" aria-label={locale === 'en' ? 'Queued messages' : 'Очередь сообщений'}>
            <div className="queue-head">
              <span className="queue-title"><ListOrdered size={13} /><span>{locale === 'en' ? 'Up next' : 'Очередь сообщений'}</span><span className="queue-count">{queuedMessages.length}</span></span>
              {streaming ? (
                <span className="queue-hint">{locale === 'en' ? 'Sent automatically one by one after the current answer' : 'Отправятся автоматически по одному после текущего ответа'}</span>
              ) : (
                <button type="button" className="queue-clear queue-resume" onClick={resumeQueuedMessages}>
                  {locale === 'en' ? 'Resume queue' : 'Продолжить очередь'}
                </button>
              )}
              <button type="button" className="queue-clear" onClick={clearQueuedMessages}>{locale === 'en' ? 'Clear all' : 'Очистить всё'}</button>
            </div>
            <div className="queue-list">
              {queuedMessages.map((item, index) => (
                <div className="queue-item" key={item.id}>
                  <span className="queue-index">{index + 1}</span>
                  <span className="queue-item-text" title={item.text}>{item.text.replace(/\s+/g, ' ').trim() || (locale === 'en' ? '(attachments)' : '(вложения)')}</span>
                  {item.attachments.length > 0 && <span className="queue-attach-count" title={item.attachments.map((a) => a.name).join(', ')}>{item.attachments.length} {locale === 'en' ? 'att.' : 'влож.'}</span>}
                  {streaming && (
                    <button type="button" className="queue-steer" disabled={item.steering}
                      onClick={() => void steerQueuedMessage(item.id)}
                      title={locale === 'en' ? 'Deliver to the current run at the next step' : 'Передать в текущий ход на следующем шаге'}>
                      {item.steering ? (locale === 'en' ? 'Sending…' : 'Передаётся…') : (locale === 'en' ? 'Send now' : 'Отправить сейчас')}
                    </button>
                  )}
                  <button type="button" className="queue-remove" disabled={item.steering} onClick={() => removeQueuedMessage(item.id)} title={locale === 'en' ? 'Remove from queue' : 'Убрать из очереди'} aria-label={locale === 'en' ? 'Remove from queue' : 'Убрать из очереди'}><X size={12} /></button>
                </div>
              ))}
            </div>
          </div>
        )}
        {mentionOpen && (
          <div className="mention-menu slash-menu popover-card" role="listbox" aria-label={locale === 'en' ? 'Attach file from project' : 'Прикрепить файл из проекта'}>
            <div className="popover-title">
              <AtSign size={13} />
              <span>{locale === 'en' ? 'Attach file from project' : 'Прикрепить файл из проекта'}</span>
              <span className="popover-title-hint">{mentionLoading ? '…' : cwd ? basename(cwd) : ''}</span>
            </div>
            <div className="slash-list mention-list">
              {mentionItems.map((item, index) => {
                const Icon = attachmentIcon(item.kind);
                return (
                  <button
                    type="button"
                    key={item.path}
                    role="option"
                    aria-selected={index === mentionIndex}
                    className={`slash-item mention-item ${index === mentionIndex ? 'is-active' : ''}`}
                    onMouseEnter={() => setMentionIndex(index)}
                    onMouseDown={(event) => { event.preventDefault(); selectMention(item); }}
                  >
                    <span className="slash-item-icon"><Icon size={14} /></span>
                    <span className="mention-file">
                      <span className="mention-file-name">{item.name}</span>
                      <span className="mention-file-path">{item.path}</span>
                    </span>
                    <span className="mention-file-size">{formatBytes(item.size)}</span>
                  </button>
                );
              })}
              {!mentionLoading && mentionItems.length === 0 && (
                <div className="mention-empty">
                  {mentionQuery ? (locale === 'en' ? `No files match “${mentionQuery}”` : `Файлы по запросу «${mentionQuery}» не найдены`) : (locale === 'en' ? 'Start typing a file name…' : 'Начните вводить имя файла…')}
                </div>
              )}
            </div>
          </div>
        )}
        {slashOpen && (
          <div className="slash-menu popover-card" role="listbox" aria-label={t('chat.slashTitle')}>
            <div className="popover-title">
              <Command size={13} />
              <span>{t('chat.slashTitle')}</span>
              <span className="popover-title-hint">↑↓ · Enter</span>
            </div>
            <div className="slash-list">
              {slashItems.map((item, index) => {
                const Icon = item.icon;
                return (
                  <button
                    type="button"
                    key={`${item.builtin ? 'b' : 'c'}_${item.name}`}
                    role="option"
                    aria-selected={index === slashIndex}
                    className={`slash-item ${index === slashIndex ? 'is-active' : ''}`}
                    onMouseEnter={() => setSlashIndex(index)}
                    onMouseDown={(event) => { event.preventDefault(); selectSlash(item); }}
                  >
                    <span className="slash-item-icon"><Icon size={14} /></span>
                    <span className="slash-item-name">/{item.name}{item.hint ? ` ${item.hint}` : ''}</span>
                    <span className="slash-item-desc">{item.description}</span>
                    {!item.builtin && <span className="slash-item-badge">{t('mode.custom').toLowerCase()}</span>}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {popover === 'reasoning' && (
          <div className="reasoning-popover popover-card" ref={reasoningPopoverRef} role="dialog" aria-label={locale === 'en' ? 'Reasoning effort' : 'Уровень рассуждения'}>
            <div className="popover-title">
              <Brain size={13} />
              <span>{locale === 'en' ? 'Reasoning effort' : 'Уровень рассуждения'}</span>
              <span className="popover-title-hint">{profile?.name || ''}</span>
            </div>
            <div className="reasoning-list">
              {([
                { id: '', ru: 'По умолчанию', en: 'Default', hintRu: 'Не передавать параметр — как настроено у модели', hintEn: 'Do not send the parameter — use the model default' },
                { id: 'low', ru: 'Низкий', en: 'Low', hintRu: 'Быстрее, меньше размышлений', hintEn: 'Faster, less thinking' },
                { id: 'medium', ru: 'Средний', en: 'Medium', hintRu: 'Баланс скорости и глубины', hintEn: 'Balanced speed and depth' },
                { id: 'high', ru: 'Высокий', en: 'High', hintRu: 'Глубже и дольше, дороже по токенам', hintEn: 'Deeper and slower, more tokens' },
              ] as Array<{ id: ReasoningEffort; ru: string; en: string; hintRu: string; hintEn: string }>).map((level) => {
                const active = reasoningLevel === level.id;
                return (
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    key={level.id || 'default'}
                    className={`reasoning-option ${active ? 'is-active' : ''}`}
                    onClick={() => { void setReasoningEffort(level.id); setPopover(null); }}
                  >
                    <span className={`reasoning-radio ${active ? 'is-on' : ''}`}>{active && <Check size={11} />}</span>
                    <span className="reasoning-option-text">
                      <strong>{locale === 'en' ? level.en : level.ru}</strong>
                      <em>{locale === 'en' ? level.hintEn : level.hintRu}</em>
                    </span>
                    <span className="reasoning-gauge" aria-hidden="true">{[1, 2, 3].map((bar) => <i key={bar} className={bar <= (level.id === '' ? 0 : level.id === 'low' ? 1 : level.id === 'medium' ? 2 : 3) ? 'is-on' : ''} />)}</span>
                  </button>
                );
              })}
            </div>
            <div className="reasoning-foot">{locale === 'en' ? 'Saved in the provider profile; applies to the next request.' : 'Сохраняется в профиле провайдера и применяется к следующему запросу.'}</div>
          </div>
        )}

        {popover === 'model' && config && (
          <div className="model-popover popover-card" ref={modelPopoverRef} role="dialog" aria-label={t('panel.model')}>
            <div className="popover-title">
              <Cpu size={13} />
              <span>{t('panel.model')}</span>
              {liveUsage && <span className="popover-title-hint">{formatTokens(liveUsage.totalTokens)} {t('common.tokens')}</span>}
            </div>
            <div className="model-popover-scroll">
              <div className="model-section-label">{locale === 'en' ? 'Providers' : 'Провайдеры'}</div>
              {Object.values(config.profiles).map((p) => {
                const state = capabilities?.profiles.find((x) => x.id === p.id);
                const active = p.id === selectedProfile;
                return (
                  <button
                    type="button"
                    key={p.id}
                    className={`model-profile-row ${active ? 'is-active' : ''}`}
                    onClick={() => { void setProfile(p.id); }}
                  >
                    <span className={`model-radio ${active ? 'is-on' : ''}`}>{active && <Check size={11} />}</span>
                    <span className="model-profile-text">
                      <span className="model-profile-name">{p.name}</span>
                      <span className="model-profile-meta">{p.model}{p.visionModel ? ` · vision: ${p.visionModel}` : ''}</span>
                    </span>
                    <span className={`model-ready-dot ${state?.ready === false ? 'is-off' : 'is-on'}`} title={state?.ready === false ? state.reason : t('settings.providers.ready')} />
                  </button>
                );
              })}
              {profile && (
                <>
                  <div className="model-section-label">{locale === 'en' ? `${profile.name} models` : `Модели ${profile.name}`}</div>
                  <div className="model-chips">
                    {profile.models.map((m) => (
                      <button
                        type="button"
                        key={m}
                        className={`model-chip ${m === selectedModel ? 'is-active' : ''}`}
                        onClick={() => { void setModel(m); setPopover(null); }}
                        title={m}
                      >
                        {m}
                      </button>
                    ))}
                  </div>
                  <div className="model-custom">
                    <label className="field-label" htmlFor="custom-model-input">{locale === 'en' ? 'Or type a model id' : 'Или введите идентификатор модели'}</label>
                    <div className="model-custom-row">
                      <input
                        id="custom-model-input"
                        className="input input-mono input-sm"
                        value={customModel}
                        onChange={(e) => setCustomModel(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && customModel.trim()) {
                            e.preventDefault();
                            void setModel(customModel.trim()).then(() => setPopover(null));
                          }
                        }}
                        placeholder={profile.model || 'model-id'}
                        spellCheck={false}
                        autoComplete="off"
                      />
                      <button type="button" className="btn btn-secondary btn-sm" disabled={!customModel.trim()} onClick={() => void setModel(customModel.trim()).then(() => setPopover(null))}>
                        {t('common.apply')}
                      </button>
                    </div>
                  </div>
                  {readiness && !readiness.ready && (
                    <div className="model-warning">
                      <span>{readiness.reason}</span>
                      <button type="button" className="link-btn" onClick={() => { setPopover(null); navigate('/settings/providers'); }}>
                        {t('chat.setupBtn')}
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
            <div className="popover-foot">
              <button type="button" className="link-btn" onClick={() => { setPopover(null); navigate('/settings/providers'); }}>
                <Settings2 size={13} /> {t('settings.nav.providers')}
              </button>
            </div>
          </div>
        )}

        {(attachments.length > 0 || uploadingCount > 0) && (
          <div className="composer-attachments" aria-label={locale === 'en' ? 'Attachments' : 'Вложения'}>
            {attachments.map((att) => {
              const Icon = attachmentIcon(att.kind);
              return (
                <div className={`attachment-chip kind-${att.kind}`} key={att.id} title={`${att.name} · ${formatBytes(att.size)}`}>
                  {att.kind === 'image' ? (
                    <img src={`/api/media?path=${encodeURIComponent(att.path)}`} alt="" className="attachment-thumb" />
                  ) : (
                    <span className="attachment-icon"><Icon size={15} /></span>
                  )}
                  <span className="attachment-text">
                    <span className="attachment-name">{att.name}</span>
                    <span className="attachment-size">{formatBytes(att.size)}</span>
                  </span>
                  <button type="button" className="attachment-remove" onClick={() => removeAttachment(att.id)} aria-label={`${t('chat.removeAttachment')}: ${att.name}`}>
                    <X size={12} />
                  </button>
                </div>
              );
            })}
            {Array.from({ length: uploadingCount }).map((_, i) => (
              <div className="attachment-chip is-uploading" key={`up${i}`}>
                <span className="attachment-icon"><Loader2 size={15} className="spin" /></span>
                <span className="attachment-text"><span className="attachment-name">{t('chat.uploading')}</span></span>
              </div>
            ))}
          </div>
        )}

        <textarea
          ref={textareaRef}
          className="composer-input"
          value={text}
          onChange={(event) => {
            const next = event.target.value;
            setText(next);
            setSlashFocused(true);
            const caret = event.target.selectionStart ?? next.length;
            const token = detectMention(next, caret);
            if (token) {
              mentionRangeRef.current = { start: token.start, end: token.end };
              setMentionQuery(token.query);
              setMentionOpen(true);
              if (token.query !== mentionQuery) setMentionIndex(0);
            } else {
              setMentionOpen(false);
              mentionRangeRef.current = null;
            }
          }}
          onKeyDown={onKeyDown}
          onFocus={() => setSlashFocused(true)}
          onBlur={() => window.setTimeout(() => { setSlashFocused(false); setMentionOpen(false); }, 140)}
          placeholder={streaming ? t('chat.placeholderBusy') : t('chat.placeholder')}
          rows={1}
          aria-label={t('chat.placeholder')}
          spellCheck={false}
        />

        {dragOver && (
          <div className="composer-drop-overlay">
            <Paperclip size={22} />
            <span>{locale === 'en' ? 'Drop files to attach' : 'Отпустите, чтобы прикрепить файлы'}</span>
          </div>
        )}

        <div className="composer-toolbar">
          <div className="toolbar-left">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="visually-hidden"
              accept="image/*,audio/*,video/*,.pdf,.md,.txt,.json,.csv,.docx,.xlsx,.zip"
              onChange={(event) => { if (event.target.files?.length) void handleFiles(event.target.files); event.target.value = ''; }}
            />
            <button type="button" className="toolbar-btn attach-btn" onClick={() => fileInputRef.current?.click()} disabled={uploadingCount > 0} aria-label={t('chat.attach')} title={`${t('chat.attach')} — ${t('chat.attachHint')}`}>
              {uploadingCount > 0 ? <Loader2 size={17} className="spin" /> : <Paperclip size={17} />}
            </button>
            <button type="button" className="toolbar-btn deepcheck-trigger" aria-label="DeepCheck"
              aria-pressed={/^\/deepcheck(?:\s|$)/i.test(text)} onClick={toggleDeepCheck}
              title={locale === 'en' ? 'DeepCheck · Research and report' : 'DeepCheck · Исследование с отчётом'}>
              <BookOpenCheck size={16} aria-hidden="true" />
            </button>
            <button
              ref={modelTriggerRef}
              type="button"
              className={`toolbar-btn model-trigger ${popover === 'model' ? 'is-active' : ''} ${!modelReady ? 'is-warning' : ''}`}
              onClick={() => setPopover((p) => (p === 'model' ? null : 'model'))}
              title={`${t('panel.model')}: ${profile?.name || ''} / ${selectedModel}`}
              aria-expanded={popover === 'model'}
              aria-haspopup="dialog"
            >
              <Cpu size={15} />
              <span className="model-trigger-text">
                <span className="model-trigger-provider">{profile?.name || 'Model'}</span>
                <span className="model-trigger-model">{selectedModel || '—'}</span>
              </span>
              <ChevronDown size={13} className="model-trigger-chevron" />
            </button>
          </div>
          <div className="toolbar-right">
            <span className="fast-mode-control">
              <button
                type="button"
                className="toolbar-btn fast-mode-toggle"
                aria-label={fastLabel}
                aria-pressed={fastMode}
                aria-disabled={!fastAvailable || fastModeSaving}
                aria-describedby={fastHintId}
                onClick={toggleFastMode}
              >
                <Zap size={15} aria-hidden="true" />
              </button>
              <span className="fast-mode-hint" id={fastHintId} role="tooltip">
                <strong>{fastEstimate ? locale === 'en' ? 'Speed ≈1.5×' : 'Скорость ≈1,5×' : fastLabel}</strong>
                <span>{fastHint}</span>
              </span>
            </span>
            <button
              ref={reasoningTriggerRef}
              type="button"
              className={`reasoning-trigger ${popover === 'reasoning' ? 'is-active' : ''} ${reasoningLevel ? 'has-level' : ''}`}
              onClick={() => setPopover((p) => (p === 'reasoning' ? null : 'reasoning'))}
              aria-expanded={popover === 'reasoning'}
              aria-haspopup="dialog"
              aria-label={locale === 'en' ? 'Reasoning effort' : 'Уровень рассуждения'}
              title={locale === 'en' ? 'Reasoning effort' : 'Уровень рассуждения'}
            >
              <Brain size={14} />
              <span className="reasoning-trigger-label">{locale === 'en' ? 'Reasoning' : 'Рассуждение'}</span>
              <span className="reasoning-trigger-value">{reasoningCurrent}</span>
              <ChevronDown size={12} />
            </button>
            {compacting && <span className="toolbar-working"><Loader2 size={13} className="spin" /> {t('chat.compacting')}</span>}
            <span className="toolbar-hint hide-narrow">
              {streaming && !text.trim() && attachments.length === 0 ? (
                t('chat.stopHint')
              ) : (
                <>
                  <CornerDownLeft size={12} />
                  {streaming
                    ? (locale === 'en' ? 'Enter — add to queue' : 'Enter — в очередь')
                    : prefs.sendOnEnter ? (locale === 'en' ? 'Enter to send' : 'Enter — отправить') : t('chat.sendCtrl')}
                </>
              )}
            </span>
            <button
              type="button"
              className={`send-btn ${streaming ? 'queue-btn' : ''}`}
              onClick={() => void submit()}
              disabled={(!text.trim() && attachments.length === 0) || uploadingCount > 0 || compacting}
              aria-label={streaming ? (locale === 'en' ? 'Add to queue' : 'Поставить в очередь') : t('chat.send')}
              title={streaming ? (locale === 'en' ? 'Add to queue (Enter)' : 'Поставить в очередь (Enter)') : t('chat.send')}
            >
              {streaming ? <ListOrdered size={16} strokeWidth={2.2} /> : <ArrowUp size={18} strokeWidth={2.4} />}
            </button>
            {streaming && (
              <button type="button" className="send-btn stop-btn" onClick={stopStreaming} aria-label={t('chat.stop')} title={t('chat.stop')}>
                <Square size={13} fill="currentColor" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
