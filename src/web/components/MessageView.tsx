import { memo, useEffect, useState } from 'react';
import { AlertTriangle, AudioLines, Check, Copy, FileText, GitFork, Image as ImageIcon, Pencil, Play, Sparkles, Trash2, Undo2, X } from 'lucide-react';
import type { Attachment, ChatMessage, ContentPart, ToolCall } from '../../core/types';
import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';
import { formatBytes, formatTime } from '../lib/format';
import { mediaUrl } from '../lib/api';
import { Markdown } from './LazyMarkdown';
import { ToolCard, toolTitle } from './ToolCard';
import { LogoMark } from './Logo';

function partSrc(part: ContentPart): string {
  if (part.type === 'image') return part.dataUrl || (part.path ? mediaUrl(part.path) : '');
  if (part.type === 'audio') return part.dataUrl || (part.path ? mediaUrl(part.path) : '');
  return '';
}

function Lightbox({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="lightbox" role="dialog" aria-modal="true" aria-label={alt} onClick={onClose}>
      <button type="button" className="lightbox-close" onClick={onClose} aria-label="Закрыть"><X size={22} /></button>
      <img src={src} alt={alt} onClick={(event) => event.stopPropagation()} />
      {alt && <div className="lightbox-caption">{alt}</div>}
    </div>
  );
}

function UserAttachments({ attachments, parts }: { attachments?: Attachment[]; parts?: ContentPart[] }) {
  const items: Array<{ key: string; kind: Attachment['kind']; name: string; src: string; size?: number }> = [];
  if (attachments?.length) {
    for (const a of attachments) {
      items.push({ key: a.id, kind: a.kind, name: a.name, src: mediaUrl(a.path), size: a.size });
    }
  } else {
    (parts ?? []).forEach((p, i) => {
      if (p.type === 'image') items.push({ key: `p${i}`, kind: 'image', name: p.alt || 'image', src: partSrc(p) });
      if (p.type === 'audio') items.push({ key: `p${i}`, kind: 'audio', name: p.alt || 'audio', src: partSrc(p) });
    });
  }
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);
  if (!items.length) return null;
  const images = items.filter((i) => i.kind === 'image');
  const others = items.filter((i) => i.kind !== 'image');
  return (
    <div className="msg-attachments">
      {images.length > 0 && (
        <div className={`msg-image-grid cols-${Math.min(images.length, 3)}`}>
          {images.map((img) => (
            <button type="button" key={img.key} className="msg-image-btn" onClick={() => setLightbox({ src: img.src, alt: img.name })} aria-label={`${img.name} — открыть`}>
              <img src={img.src} alt={img.name} loading="lazy" />
            </button>
          ))}
        </div>
      )}
      {others.map((item) => (
        <div className={`msg-file-card kind-${item.kind}`} key={item.key}>
          {item.kind === 'audio' && (
            <>
              <span className="msg-file-icon"><AudioLines size={16} /></span>
              <div className="msg-file-body">
                <div className="msg-file-name"><AudioLines size={13} /> {item.name}</div>
                <audio controls preload="metadata" src={item.src} />
              </div>
            </>
          )}
          {item.kind === 'video' && (
            <div className="msg-video-card">
              <div className="msg-file-name"><Play size={13} /> {item.name}</div>
              <video controls preload="metadata" src={item.src} />
            </div>
          )}
          {item.kind === 'file' && (
            <>
              <span className="msg-file-icon"><FileText size={17} /></span>
              <div className="msg-file-body">
                <div className="msg-file-name">{item.name}</div>
                {item.size !== undefined && <div className="msg-file-meta">{formatBytes(item.size)}</div>}
              </div>
            </>
          )}
        </div>
      ))}
      {lightbox && <Lightbox src={lightbox.src} alt={lightbox.alt} onClose={() => setLightbox(null)} />}
    </div>
  );
}

function MediaGallery({ message }: { message: ChatMessage }) {
  const { t, locale } = useI18n();
  const parts = (message.parts ?? []).filter((p) => p.type === 'image' || p.type === 'audio');
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);
  if (!parts.length) return null;
  const images = parts.filter((p) => p.type === 'image');
  const audios = parts.filter((p) => p.type === 'audio');
  const label = message.toolName === 'watch_video' ? t('chat.mediaFrom') + ' · ' + toolTitle(message.toolName, locale) : message.toolName === 'view_image' ? toolTitle(message.toolName, locale) : message.toolName === 'listen_audio' ? toolTitle(message.toolName, locale) : t('chat.mediaFrom');
  return (
    <div className="media-message">
      <div className="media-message-head">
        <span className="media-message-icon">{audios.length ? <AudioLines size={14} /> : <ImageIcon size={14} />}</span>
        <span>{label}</span>
        <span className="media-count">{parts.length}</span>
      </div>
      {images.length > 0 && (
        <div className={`media-grid cols-${Math.min(images.length, 3)}`}>
          {images.map((part, i) => {
            if (part.type !== 'image') return null;
            const src = partSrc(part);
            const alt = part.alt || `Media ${i + 1}`;
            return (
              <button key={i} type="button" className="media-thumb" onClick={() => setLightbox({ src, alt })} aria-label={`${alt} — открыть`}>
                <img src={src} alt={alt} loading="lazy" />
                {part.alt && <span className="media-caption">{part.alt}</span>}
              </button>
            );
          })}
        </div>
      )}
      {audios.map((part, i) => {
        if (part.type !== 'audio') return null;
        return (
          <div className="media-audio" key={`a${i}`}>
            <div className="media-audio-label"><AudioLines size={14} /><span>{part.alt || `Audio ${i + 1}`}</span></div>
            <audio controls preload="metadata" src={partSrc(part)} />
          </div>
        );
      })}
      {lightbox && <Lightbox src={lightbox.src} alt={lightbox.alt} onClose={() => setLightbox(null)} />}
    </div>
  );
}

interface MessageViewProps {
  message: ChatMessage;
  callMap: Map<string, ToolCall>;
  isStreamingAnchor?: boolean;
  onForkMessage?: (message: ChatMessage) => void;
  actionsDisabled?: boolean;
  onEditMessage?: (message: ChatMessage, content: string) => Promise<boolean>;
  onRollbackMessage?: (message: ChatMessage) => void;
  onDeleteMessage?: (message: ChatMessage) => void;
}

export const MessageView = memo(function MessageView({ message, callMap, onForkMessage, actionsDisabled, onEditMessage, onRollbackMessage, onDeleteMessage }: MessageViewProps) {
  const { t, locale } = useI18n();
  const prefs = useAppStore((s) => s.prefs);
  const toast = useAppStore((s) => s.toast);
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.content);
  const [savingEdit, setSavingEdit] = useState(false);

  if (message.role === 'tool') {
    const call = message.toolCallId ? callMap.get(message.toolCallId) : undefined;
    const result = message.toolResult;
    const rejected = !!result?.summary && /отклонено пользователем/i.test(result.summary);
    return (
      <div className="msg-row msg-row-tool">
        <ToolCard toolName={message.toolName || call?.name || 'tool'} args={call?.arguments} result={result} status={rejected ? 'rejected' : result?.ok === false ? 'done' : 'done'} />
      </div>
    );
  }

  if (message.role === 'user') {
    if (message.meta?.toolMedia) {
      return (
        <div className="msg-row msg-row-media">
          <MediaGallery message={message} />
        </div>
      );
    }
    const canManage = !actionsDisabled && !message.meta?.goalContinuation && !String(message.id).startsWith('temp_user_') && (!!onEditMessage || !!onRollbackMessage || !!onDeleteMessage);
    const saveEdit = async () => {
      if (savingEdit || !onEditMessage) return;
      const clean = draft.trim();
      if (!clean && !(message.attachments?.length)) return;
      setSavingEdit(true);
      try {
        const ok = await onEditMessage(message, clean);
        if (ok !== false) setEditing(false);
      } finally {
        setSavingEdit(false);
      }
    };
    return (
      <div className="msg-row msg-row-user">
        <div className={`user-message-wrap ${editing ? 'is-editing' : ''}`}>
          {canManage && !editing && (
            <div className="user-actions" role="toolbar" aria-label={locale === 'en' ? 'Message actions' : 'Действия с запросом'}>
              {onEditMessage && (
                <button type="button" className="user-action-btn" title={locale === 'en' ? 'Edit and resend' : 'Изменить и отправить заново'} aria-label={locale === 'en' ? 'Edit and resend' : 'Изменить и отправить заново'} onClick={() => { setDraft(message.content); setEditing(true); }}>
                  <Pencil size={12} />
                </button>
              )}
              {onRollbackMessage && (
                <button type="button" className="user-action-btn" title={locale === 'en' ? 'Roll back to this request (removes it and everything after)' : 'Откатить: убрать этот запрос и всё после него, вернуть текст в поле ввода'} aria-label={locale === 'en' ? 'Roll back request' : 'Откатить запрос'} onClick={() => onRollbackMessage(message)}>
                  <Undo2 size={12} />
                </button>
              )}
              {onDeleteMessage && (
                <button type="button" className="user-action-btn is-danger" title={locale === 'en' ? 'Delete this request with its answer' : 'Удалить этот запрос вместе с ответом'} aria-label={locale === 'en' ? 'Delete request' : 'Удалить запрос'} onClick={() => onDeleteMessage(message)}>
                  <Trash2 size={12} />
                </button>
              )}
            </div>
          )}
          {editing ? (
            <div className="user-message user-message-editing">
              <textarea
                className="user-edit-input"
                value={draft}
                autoFocus
                rows={Math.min(10, Math.max(2, draft.split('\n').length))}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') { event.preventDefault(); setEditing(false); setDraft(message.content); }
                  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void saveEdit(); }
                }}
                aria-label={locale === 'en' ? 'Edit message' : 'Редактировать запрос'}
              />
              {message.attachments?.length || message.parts?.length ? <UserAttachments attachments={message.attachments} parts={message.parts} /> : null}
              <div className="user-edit-actions">
                <span className="user-edit-hint">{locale === 'en' ? 'Ctrl+Enter to resend · Esc to cancel' : 'Ctrl+Enter — отправить заново · Esc — отмена'}</span>
                <button type="button" className="user-edit-btn" disabled={savingEdit} onClick={() => { setEditing(false); setDraft(message.content); }}>{locale === 'en' ? 'Cancel' : 'Отмена'}</button>
                <button type="button" className="user-edit-btn primary" disabled={savingEdit || (!draft.trim() && !(message.attachments?.length))} onClick={() => void saveEdit()}>{savingEdit ? (locale === 'en' ? 'Sending…' : 'Отправляю…') : (locale === 'en' ? 'Save & resend' : 'Сохранить и отправить')}</button>
              </div>
            </div>
          ) : (
            <div className="user-message">
              {message.attachments?.length || message.parts?.length ? <UserAttachments attachments={message.attachments} parts={message.parts} /> : null}
              {message.content && message.content !== '(вложение)' && <div className="user-text">{message.content}</div>}
              {prefs.showTimestamps && <span className="msg-timestamp">{formatTime(message.createdAt, locale)}</span>}
            </div>
          )}
        </div>
      </div>
    );
  }

  // Assistant message
  const hasError = !!message.meta?.error;
  const hasReasoning = !!message.reasoning && prefs.showReasoning;
  const hasContent = !!message.content;
  if (!hasContent && !hasReasoning && !hasError) return null;
  const usage = message.meta?.usage as { inputTokens?: number; outputTokens?: number; totalTokens?: number } | undefined;
  const model = typeof message.meta?.model === 'string' ? message.meta.model : '';
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message.content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1700);
    } catch {
      toast(t('errors.copyFailed'), 'error');
    }
  };
  return (
    <div className={`msg-row msg-row-assistant ${hasError ? 'has-error' : ''}`}>
      <div className="assistant-message">
        <div className="assistant-rail" aria-hidden="true">
          <LogoMark size={24} />
        </div>
        <div className="assistant-content-wrap">
          <div className="assistant-head">
            <span className="assistant-name">CodesSkal</span>
            {model && <span className="assistant-model">{model}</span>}
            {prefs.showTimestamps && <span className="msg-timestamp">{formatTime(message.createdAt, locale)}</span>}
          </div>
          {hasReasoning && (
            <details className="reasoning" open={prefs.reasoningOpen}>
              <summary className="reasoning-summary">
                <Sparkles size={14} />
                <span className="reasoning-label">{t('chat.reasoning')}</span>
                <span className="reasoning-preview">{message.reasoning!.replace(/\s+/g, ' ').slice(0, 96)}{message.reasoning!.length > 96 ? '…' : ''}</span>
              </summary>
              <div className="reasoning-body">{message.reasoning}</div>
            </details>
          )}
          {hasError ? (
            <div className="assistant-error" role="alert">
              <AlertTriangle size={17} className="assistant-error-icon" />
              <Markdown>{message.content.replace(/^⚠️\s*/, '')}</Markdown>
            </div>
          ) : (
            hasContent && <Markdown className="assistant-markdown">{message.content}</Markdown>
          )}
          {!hasError && hasContent && (
            <div className="assistant-foot">
              <div className="assistant-actions">
                <button type="button" className="msg-action" onClick={copy} aria-label={t('chat.copyMessage')} title={t('chat.copyMessage')}>
                  {copied ? <Check size={13} /> : <Copy size={13} />}
                  <span>{copied ? t('chat.copied') : t('common.copy')}</span>
                </button>
                {onForkMessage && (
                  <button type="button" className="msg-action" onClick={() => onForkMessage(message)} title={t('chat.forkHere')}>
                    <GitFork size={13} />
                    <span>{t('chat.forkHere')}</span>
                  </button>
                )}
              </div>
              {prefs.showUsage && usage && (usage.inputTokens || usage.outputTokens) ? (
                <span className="assistant-usage" title={`${t('panel.usageInput')} ${usage.inputTokens ?? 0} · ${t('panel.usageOutput')} ${usage.outputTokens ?? 0}`}>
                  ↑ {usage.inputTokens ?? 0} · ↓ {usage.outputTokens ?? 0}
                </span>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

export function StreamingMessage({ text, reasoning }: { text: string; reasoning: string }) {
  const { t } = useI18n();
  const prefs = useAppStore((s) => s.prefs);
  if (!text && !reasoning) return null;
  return (
    <div className="msg-row msg-row-assistant msg-streaming">
      <div className="assistant-message">
        <div className="assistant-rail" aria-hidden="true"><LogoMark size={24} /></div>
        <div className="assistant-content-wrap">
          <div className="assistant-head">
            <span className="assistant-name">CodesSkal</span>
            <span className="stream-label"><span className="stream-pulse" /> {t('chat.streaming')}</span>
          </div>
          {reasoning && prefs.showReasoning && (
            <details className="reasoning is-streaming" open>
              <summary className="reasoning-summary">
                <Sparkles size={14} />
                <span className="reasoning-label">{t('chat.reasoning')}</span>
                <span className="reasoning-preview">{reasoning.replace(/\s+/g, ' ').slice(-96)}</span>
              </summary>
              <div className="reasoning-body">{reasoning}</div>
            </details>
          )}
          {text && <Markdown className="assistant-markdown">{text}</Markdown>}
          {text && <span className="stream-caret" aria-hidden="true" />}
        </div>
      </div>
    </div>
  );
}
