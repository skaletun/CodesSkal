import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  ArrowDown,
  ArrowRight,
  AudioLines,
  Cpu,
  Download,
  FileText,
  FolderClosed,
  GitFork,
  Image as ImageIcon,
  Map as MapIcon,
  Minimize2,
  Sparkles,
  Video,
  Zap,
} from 'lucide-react';
import type { ChatMessage, ToolCall } from '../../core/types';
import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';
import { basename, formatDateTime, formatTokens } from '../lib/format';
import { MessageView, StreamingMessage } from '../components/MessageView';
import { Composer } from '../components/Composer';
import { ApprovalCard } from '../components/ApprovalCard';
import { RightPanel } from '../components/RightPanel';
import { LogoMark } from '../components/Logo';
import { ToolCard } from '../components/ToolCard';
import { modeIcon } from '../components/ModeControl';
import { Markdown as LazyMarkdown } from '../components/LazyMarkdown';

export function ChatPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { t, locale, list, modeLabel } = useI18n();
  const hydrated = useAppStore((s) => s.hydrated);
  const context = useAppStore((s) => s.context);
  const config = useAppStore((s) => s.config);
  const workspaces = useAppStore((s) => s.workspaces);
  const prefs = useAppStore((s) => s.prefs);
  const sessions = useAppStore((s) => s.sessions);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const session = useAppStore((s) => s.session);
  const messages = useAppStore((s) => s.messages);
  const streaming = useAppStore((s) => s.streaming);
  const streamText = useAppStore((s) => s.streamText);
  const streamReasoning = useAppStore((s) => s.streamReasoning);
  const activeToolCalls = useAppStore((s) => s.activeToolCalls);
  const pendingApprovals = useAppStore((s) => s.pendingApprovals);
  const selectedMode = useAppStore((s) => s.selectedMode);
  const selectedModel = useAppStore((s) => s.selectedModel);
  const selectedProfile = useAppStore((s) => s.selectedProfile);
  const capabilities = useAppStore((s) => s.capabilities);
  const loadSession = useAppStore((s) => s.loadSession);
  const stopStreaming = useAppStore((s) => s.stopStreaming);
  const forkSession = useAppStore((s) => s.forkSession);
  const newSession = useAppStore((s) => s.newSession);
  const toast = useAppStore((s) => s.toast);
  const refreshGit = useAppStore((s) => s.refreshGit);

  const scrollRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const [loadingSession, setLoadingSession] = useState(false);
  const [showCompactionSummary, setShowCompactionSummary] = useState(false);

  // Keep the URL in sync with a freshly created session.
  useEffect(() => {
    if (!id && activeSessionId) {
      navigate(`/chat/${activeSessionId}`, { replace: true });
    }
  }, [id, activeSessionId, navigate]);

  // Load the session referenced by the URL.
  useEffect(() => {
    if (!hydrated) return;
    if (id) {
      const state = useAppStore.getState();
      if (state.activeSessionId !== id || state.session?.id !== id) {
        setLoadingSession(true);
        loadSession(id)
          .catch((error) => {
            toast((error as Error).message, 'error');
            newSession();
            navigate('/', { replace: true });
          })
          .finally(() => setLoadingSession(false));
      }
    } else if (useAppStore.getState().activeSessionId) {
      // Route "/" means a fresh conversation.
      useAppStore.setState({ activeSessionId: undefined, session: undefined, messages: [], plan: [], liveUsage: undefined, gitStatus: undefined });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, hydrated]);

  useEffect(() => {
    if (streaming) {
      const onKey = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          stopStreaming();
        }
      };
      document.addEventListener('keydown', onKey);
      return () => document.removeEventListener('keydown', onKey);
    }
  }, [streaming, stopStreaming]);

  useEffect(() => {
    setShowCompactionSummary(false);
  }, [activeSessionId]);

  const cwd = session?.cwd || workspaces?.current || '';
  const mode = context?.modes.find((m) => m.id === (session?.mode || selectedMode));
  const profile = config?.profiles[session?.provider || selectedProfile] || config?.profiles[config?.provider || ''];
  const readiness = capabilities?.profiles.find((p) => p.id === config?.provider);

  const callMap = useMemo(() => {
    const map = new Map<string, ToolCall>();
    for (const message of messages) {
      for (const call of message.toolCalls ?? []) map.set(call.id, call);
    }
    return map;
  }, [messages]);

  const runningCards = useMemo(() => {
    return Object.values(activeToolCalls).filter((item) => item.status === 'running' && !messages.some((m) => m.toolCallId === item.call.id));
  }, [activeToolCalls, messages]);

  const hasConversation = messages.length > 0 || streaming || !!streamText || !!streamReasoning || pendingApprovals.length > 0;
  const isStreamingVisible = streaming && (!!streamText || !!streamReasoning);
  const waitingFirstToken = streaming && !streamText && !streamReasoning && runningCards.length === 0;

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = scrollRef.current;
    if (!el) return;
    if (behavior === 'smooth') el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    else el.scrollTop = el.scrollHeight;
    atBottomRef.current = true;
    setShowScrollDown(false);
  }, []);

  // Reset the scroll position when switching sessions and jump to the end on loaded history.
  useEffect(() => {
    atBottomRef.current = true;
    setShowScrollDown(false);
    const raf = requestAnimationFrame(() => scrollToBottom('auto'));
    return () => cancelAnimationFrame(raf);
  }, [activeSessionId, loadingSession, scrollToBottom]);

  useLayoutEffect(() => {
    if (atBottomRef.current || streaming) {
      if (atBottomRef.current || messages.length > 0) {
        const el = scrollRef.current;
        if (el && atBottomRef.current) el.scrollTop = el.scrollHeight;
      }
    }
  }, [messages, streamText, streamReasoning, runningCards.length, streaming]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const bottom = distance < 90;
    atBottomRef.current = bottom;
    setShowScrollDown(!bottom);
  };

  const useSuggestion = (suggestion: string) => {
    window.dispatchEvent(new CustomEvent('codeskal:compose', { detail: suggestion }));
  };

  const onForkMessage = useCallback(async (message: ChatMessage) => {
    const fork = await forkSession(message.id);
    if (fork) {
      toast(t('chat.branchCreated'), 'success');
      navigate(`/chat/${fork.id}`);
    }
  }, [forkSession, navigate, toast, t]);

  const exportHref = session ? `/api/sessions/${encodeURIComponent(session.id)}/export?format=md` : undefined;
  const suggestions = list('suggestions');
  const ModeIcon = modeIcon(mode?.id || selectedMode, mode?.icon);
  const compaction = session?.meta?.compaction;

  return (
    <div className="chat-workspace">
      <section className={`chat-main ${hasConversation ? 'has-conversation' : 'is-empty'}`}>
        <header className="chat-head">
          <div className="chat-head-title">
            <span className="chat-eyebrow">{session ? t('chat.eyebrowSession') : t('chat.eyebrowNew')}</span>
            <h1 title={session?.title}>{session?.title || t('chat.newTitle')}</h1>
          </div>
          <div className="chat-head-actions">
            {session && (
              <>
                <span className="chat-head-id mono" title={session.id}>{session.id.slice(-8)}</span>
                <button
                  type="button"
                  className="icon-btn"
                  title={t('panel.quickFork')}
                  aria-label={t('panel.quickFork')}
                  onClick={async () => {
                    const fork = await forkSession();
                    if (fork) {
                      toast(t('chat.branchCreated'), 'success');
                      navigate(`/chat/${fork.id}`);
                    }
                  }}
                >
                  <GitFork size={16} />
                </button>
                <a className="icon-btn" href={exportHref} download title={t('panel.quickExport')} aria-label={t('panel.quickExport')}>
                  <Download size={16} />
                </a>
              </>
            )}
          </div>
        </header>

        <div
          ref={scrollRef}
          className={`messages-scroll ${hasConversation ? '' : 'is-empty'}`}
          onScroll={onScroll}
          aria-live="polite"
          aria-busy={streaming}
        >
          {loadingSession ? (
            <div className="chat-loading">
              <LogoMark size={30} />
              <span>{t('common.loading')}</span>
            </div>
          ) : !hasConversation ? (
            <div className="empty-hero">
              <div className="hero-kicker">
                <span className="hero-kicker-line" aria-hidden="true" />
                <span>{t('chat.emptyKicker')}</span>
              </div>
              <h2 className="hero-title">
                {t('chat.emptyTitle1')} <em>{t('chat.emptyTitleEm')}</em><span className="hero-dot">?</span>
              </h2>
              <p className="hero-sub">{t('chat.emptySubtitle')}</p>

              {readiness && !readiness.ready && (
                <div className="setup-banner">
                  <span className="setup-icon"><Sparkles size={17} /></span>
                  <div className="setup-text">
                    <strong>{t('chat.setupTitle')}</strong>
                    <span>{t('chat.setupDesc')}</span>
                  </div>
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/settings/providers')}>
                    {t('chat.setupBtn')} <ArrowRight size={14} />
                  </button>
                </div>
              )}

              <div className="hero-suggestions" role="group" aria-label={locale === 'en' ? 'Prompt ideas' : 'Идеи запросов'}>
                {suggestions.map((suggestion, index) => (
                  <button type="button" key={suggestion} className="hero-suggestion" onClick={() => useSuggestion(suggestion)}>
                    <span className="suggestion-meta">
                      <span className="suggestion-index">0{index + 1}</span>
                      <span className="suggestion-tag">{t(`chat.suggestionTag.${index}`)}</span>
                    </span>
                    <span className="suggestion-body">
                      <span className="suggestion-text">{suggestion}</span>
                      <ArrowRight size={15} className="suggestion-arrow" />
                    </span>
                  </button>
                ))}
              </div>

              <div className="hero-context">
                <span className="hero-context-item" title={cwd}><FolderClosed size={13} /> {basename(cwd) || t('chat.workspaceLabel')}</span>
                <span className="hero-context-sep" />
                <span className="hero-context-item"><Cpu size={13} /> {profile?.name || '—'} <i>/</i> {selectedModel || profile?.model || '—'}</span>
                <span className="hero-context-sep" />
                <span className="hero-context-item"><ModeIcon size={13} /> {mode ? modeLabel(mode) : selectedMode}</span>
                {context?.instructions.length ? (
                  <>
                    <span className="hero-context-sep" />
                    <span className="hero-context-item"><FileText size={13} /> {context.instructions.length} {locale === 'en' ? 'rules' : 'правил'}</span>
                  </>
                ) : null}
                {!!context?.skills.length && (
                  <>
                    <span className="hero-context-sep" />
                    <span className="hero-context-item"><Sparkles size={13} /> {context.skills.length} {t('chat.skillsLabel').toLowerCase()}</span>
                  </>
                )}
                <span className="hero-context-sep hero-context-sense" />
                <span className="hero-context-item hero-context-sense" title="SkalDeep Sense"><ImageIcon size={13} /><AudioLines size={13} /><Video size={13} /></span>
              </div>
            </div>
          ) : (
            <div className="messages-column">
              {compaction && (
                <div className="compaction-banner" role="status">
                  <span className="compaction-icon"><Minimize2 size={15} /></span>
                  <div className="compaction-text">
                    <strong>{t('chat.compactedTitle')}</strong>
                    <span>
                      {t('chat.compactedMeta', {
                        summarized: compaction.summarizedMessages,
                        kept: compaction.keptMessages,
                        before: formatTokens(compaction.tokensBefore),
                        after: formatTokens(compaction.tokensAfter),
                      })}
                    </span>
                    {showCompactionSummary && <div className="compaction-summary"><LazyMarkdown>{compaction.summary}</LazyMarkdown></div>}
                  </div>
                  <button type="button" className="link-btn compaction-toggle" onClick={() => setShowCompactionSummary((v) => !v)} aria-expanded={showCompactionSummary}>
                    {showCompactionSummary ? t('chat.compactedHide') : t('chat.compactedShow')}
                  </button>
                </div>
              )}
              {messages.map((message, index) => {
                const prev = messages[index - 1];
                const showDay = index === 0 || new Date(prev.createdAt).toDateString() !== new Date(message.createdAt).toDateString();
                const dayLabel = new Date(message.createdAt).toDateString() === new Date().toDateString() ? t('common.today') : formatDateTime(message.createdAt, locale).replace(/\d{1,2}:\d{2}/, '').trim();
                const isAssistant = message.role === 'assistant' && !message.meta?.error && !!message.content;
                return (
                  <div key={message.id} className="message-block">
                    {showDay && (
                      <div className="day-divider">
                        <span>{dayLabel || t('common.today')}</span>
                      </div>
                    )}
                    <MessageView
                      message={message}
                      callMap={callMap}
                      onForkMessage={isAssistant ? onForkMessage : undefined}
                    />
                  </div>
                );
              })}
              {runningCards.map((item) => (
                <div className="msg-row msg-row-tool" key={`live_${item.call.id}`}>
                  <ToolCard toolName={item.call.name} args={item.call.arguments} status="running" live />
                </div>
              ))}
              {isStreamingVisible && <StreamingMessage text={streamText} reasoning={streamReasoning} />}
              {waitingFirstToken && runningCards.length === 0 && (
                <div className="msg-row msg-row-assistant stream-waiting">
                  <div className="assistant-message">
                    <div className="assistant-rail"><LogoMark size={24} /></div>
                    <div className="assistant-content-wrap">
                      <div className="assistant-head">
                        <span className="assistant-name">CodesSkal</span>
                        <span className="stream-label"><span className="stream-pulse" /> {locale === 'en' ? 'Thinking…' : 'Думает…'}</span>
                      </div>
                      <div className="typing-dots" aria-hidden="true"><span /><span /><span /></div>
                    </div>
                  </div>
                </div>
              )}
              <div ref={bottomRef} className="scroll-anchor" />
            </div>
          )}
        </div>

        {showScrollDown && hasConversation && (
          <button type="button" className="scroll-down-btn" onClick={() => scrollToBottom('smooth')}>
            <ArrowDown size={15} />
            <span>{t('chat.scrollBottom')}</span>
          </button>
        )}

        <div className="composer-dock">
          <ApprovalCard />
          <Composer />
        </div>
      </section>
      <RightPanel />
    </div>
  );
}
