import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowUp,
  AudioLines,
  Check,
  ChevronDown,
  Command,
  CornerDownLeft,
  Cpu,
  FileText,
  Image as ImageIcon,
  Loader2,
  Paperclip,
  Settings2,
  Sparkles,
  Square,
  Video,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { Attachment } from '../../core/types';
import type { Session } from '../../core/types';
import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';
import { postJson, uploadAttachment } from '../lib/api';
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

function attachmentIcon(kind: Attachment['kind']): LucideIcon {
  if (kind === 'image') return ImageIcon;
  if (kind === 'audio') return AudioLines;
  if (kind === 'video') return Video;
  return FileText;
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
  const stopStreaming = useAppStore((s) => s.stopStreaming);
  const setProfile = useAppStore((s) => s.setProfile);
  const setModel = useAppStore((s) => s.setModel);
  const setMode = useAppStore((s) => s.setMode);
  const newSession = useAppStore((s) => s.newSession);
  const replaceActiveSession = useAppStore((s) => s.replaceActiveSession);
  const updatePrefs = useAppStore((s) => s.updatePrefs);
  const toast = useAppStore((s) => s.toast);

  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const [popover, setPopover] = useState<'model' | null>(null);
  const [slashFocused, setSlashFocused] = useState(true);
  const [slashIndex, setSlashIndex] = useState(0);
  const [customModel, setCustomModel] = useState('');
  const [compacting, setCompacting] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const modelPopoverRef = useRef<HTMLDivElement>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const dragDepth = useRef(0);

  const cwd = session?.cwd || workspaces?.current || '';
  const profile = config?.profiles[selectedProfile] || config?.profiles[config?.provider || ''];
  const mode = context?.modes.find((m) => m.id === selectedMode);
  const readiness = capabilities?.profiles.find((p) => p.id === selectedProfile);
  const ModeIcon = modeIcon(mode?.id || selectedMode, mode?.icon);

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
  }, [activeSessionId]);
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
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(220, Math.max(26, textarea.scrollHeight))}px`;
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
      setPopover(null);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [popover]);

  const reset = () => {
    setText('');
    setAttachments([]);
    setPopover(null);
  };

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
  ], [t, locale, activeSessionId, newSession, navigate, setMode, updatePrefs]);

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
    if (streaming || uploadingCount > 0 || compacting) return;
    const raw = text.trim();
    if (!raw && attachments.length === 0) return;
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

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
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
          onChange={(event) => { setText(event.target.value); setSlashFocused(true); }}
          onKeyDown={onKeyDown}
          onFocus={() => setSlashFocused(true)}
          onBlur={() => window.setTimeout(() => setSlashFocused(false), 140)}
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
            <span className="composer-mode-chip" title={mode ? `${modeLabel(mode)} — ${mode.description || ''}` : undefined}>
              <ModeIcon size={14} />
              <span>{mode ? modeLabel(mode) : selectedMode}</span>
              {mode && mode.permission !== 'ask' && <i className={`perm-dot perm-dot-${mode.permission}`} />}
            </span>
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
            {compacting && <span className="toolbar-working"><Loader2 size={13} className="spin" /> {t('chat.compacting')}</span>}
            {streaming ? (
              <>
                <span className="toolbar-hint hide-narrow">{t('chat.stopHint')}</span>
                <button type="button" className="send-btn stop-btn" onClick={stopStreaming} aria-label={t('chat.stop')} title={`${t('chat.stop')} (Esc)`}>
                  <Square size={13} fill="currentColor" />
                </button>
              </>
            ) : (
              <>
                <span className="toolbar-hint hide-narrow">
                  <CornerDownLeft size={12} />
                  {prefs.sendOnEnter ? (locale === 'en' ? 'Enter to send' : 'Enter — отправить') : t('chat.sendCtrl')}
                </span>
                <button
                  type="button"
                  className="send-btn"
                  onClick={() => void submit()}
                  disabled={(!text.trim() && attachments.length === 0) || uploadingCount > 0 || compacting}
                  aria-label={t('chat.send')}
                  title={t('chat.send')}
                >
                  <ArrowUp size={18} strokeWidth={2.4} />
                </button>
              </>
            )}
          </div>
        </div>
      </div>
      <div className="composer-under">
        <span className={`composer-permission ${mode?.permission === 'readonly' ? 'is-readonly' : mode?.permission === 'ask' ? 'is-ask' : 'is-auto'}`}>
          {footerHint}
        </span>
        <span className="composer-under-dot">·</span>
        <span className="composer-under-path" title={cwd}>{basename(cwd)}</span>
      </div>
    </div>
  );
}
