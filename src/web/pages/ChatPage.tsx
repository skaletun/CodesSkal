import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { AlertTriangle, ArrowDown, ArrowRight, ArrowUpRight, Bug, Download, FileText, FolderTree, GitBranch, GitFork, ListChecks, Minimize2 } from 'lucide-react';
import type { ChatMessage, ToolCall } from '../../core/types';
import { useAppStore } from '../store/useAppStore';
import { useI18n } from '../lib/i18n';
import { formatDateTime, formatTokens } from '../lib/format';
import { MessageView, StreamingMessage } from '../components/MessageView';
import { Composer } from '../components/Composer';
import { ApprovalCard } from '../components/ApprovalCard';
import { RightPanel } from '../components/RightPanel';
import { WorkspacePicker } from '../components/WorkspacePicker';
import { PinnedPlan } from '../components/PinnedPlan';
import { PinnedGoal } from '../components/PinnedGoal';
import { LogoMark } from '../components/Logo';
import { ToolCard } from '../components/ToolCard';
import { computerUseImage } from '../components/ComputerUseActivity';
import { Markdown as LazyMarkdown } from '../components/LazyMarkdown';

const SUGGESTION_ICONS = [FolderTree, Bug, FileText, ListChecks];

export function ChatPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { t, locale, list } = useI18n();
  const hydrated = useAppStore((s) => s.hydrated);
  const context = useAppStore((s) => s.context);
  const config = useAppStore((s) => s.config);
  const workspaces = useAppStore((s) => s.workspaces);
  const prefs = useAppStore((s) => s.prefs);
  const sessions = useAppStore((s) => s.sessions);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const pendingSessionRoute = useAppStore((s) => s.pendingSessionRoute);
  const session = useAppStore((s) => s.session);
  const messages = useAppStore((s) => s.messages);
  const streaming = useAppStore((s) => s.streaming);
  const runIssue = useAppStore((s) => s.runIssue?.sessionId === id ? s.runIssue?.text : undefined);
  const streamText = useAppStore((s) => s.streamText);
  const streamReasoning = useAppStore((s) => s.streamReasoning);
  const activeToolCalls = useAppStore((s) => s.activeToolCalls);
  const pendingApprovals = useAppStore((s) => s.pendingApprovals);
  const selectedMode = useAppStore((s) => s.selectedMode);
  const selectedModel = useAppStore((s) => s.selectedModel);
  const selectedProfile = useAppStore((s) => s.selectedProfile);
  const capabilities = useAppStore((s) => s.capabilities);
  const loadSession = useAppStore((s) => s.loadSession);
  const forkSession = useAppStore((s) => s.forkSession);
  const editUserMessage = useAppStore((s) => s.editUserMessage);
  const rollbackMessage = useAppStore((s) => s.rollbackMessage);
  const deleteMessageTurn = useAppStore((s) => s.deleteMessageTurn);
  const newSession = useAppStore((s) => s.newSession);
  const toast = useAppStore((s) => s.toast);
  const gitStatus = useAppStore((s) => s.gitStatus);

  const scrollRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const [loadingSession, setLoadingSession] = useState(false);
  const [showCompactionSummary, setShowCompactionSummary] = useState(false);

  // Keep the URL in sync with a freshly created session.
  useEffect(() => {
    if (!pendingSessionRoute) return;
    if (!id) {
      navigate(`/chat/${pendingSessionRoute}`, { replace: true });
    } else if (id === pendingSessionRoute) {
      useAppStore.setState({ pendingSessionRoute: undefined });
    }
  }, [id, pendingSessionRoute, navigate]);

  // Load the session referenced by the URL.
  useEffect(() => {
    if (!hydrated) return;
    const state = useAppStore.getState();
    if (!id || state.activeSessionId === id) {
      if (!id && state.activeSessionId && !state.pendingSessionRoute) newSession();
      setLoadingSession(false);
      return;
    }
    const controller = new AbortController();
    setLoadingSession(true);
    void loadSession(id, controller.signal).catch((error) => {
      if (controller.signal.aborted) return;
      toast((error as Error).message, 'error');
      newSession();
      navigate('/', { replace: true });
    }).finally(() => { if (!controller.signal.aborted) setLoadingSession(false); });
    return () => controller.abort();
  }, [id, hydrated, loadSession, navigate, newSession, toast]);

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

  const visibleMessages = useMemo(() => {
    const computerFrames = new Set(messages.filter((message) =>
      message.role === 'tool' && message.toolName === 'computer_use' && computerUseImage(message.toolResult))
      .map((message) => message.toolCallId));
    return messages.filter((message) => !message.meta?.toolMedia || typeof message.meta.toolCallId !== 'string'
      || !computerFrames.has(message.meta.toolCallId));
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
    const raf = requestAnimationFrame(() => {
      if (hasConversation) scrollToBottom('auto');
      else scrollRef.current?.scrollTo({ top: 0 });
    });
    return () => cancelAnimationFrame(raf);
  }, [activeSessionId, loadingSession, hasConversation, scrollToBottom]);

  useLayoutEffect(() => {
    if (!hasConversation) return;
    if (atBottomRef.current || streaming) {
      if (atBottomRef.current || messages.length > 0) {
        const el = scrollRef.current;
        if (el && atBottomRef.current) el.scrollTop = el.scrollHeight;
      }
    }
  }, [hasConversation, messages, streamText, streamReasoning, runningCards.length, streaming]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el || !hasConversation) return;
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

  const onEditMessage = useCallback(async (message: ChatMessage, content: string) => {
    return editUserMessage(message.id, content, message.attachments ?? []);
  }, [editUserMessage]);

  const onRollbackMessage = useCallback(async (message: ChatMessage) => {
    const ok = await rollbackMessage(message.id);
    if (!ok) return;
    window.dispatchEvent(new CustomEvent('codeskal:compose', { detail: message.content }));
    toast(locale === 'en' ? 'Rolled back. Edit the request and send again.' : 'Запрос откатан. Текст возвращён в поле ввода — можно изменить и отправить снова.', 'success');
  }, [rollbackMessage, toast, locale]);

  const onDeleteMessage = useCallback(async (message: ChatMessage) => {
    const en = locale === 'en';
    const preview = message.content.replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!window.confirm(en ? `Delete this request with its answer?\n\n“${preview}”` : `Удалить этот запрос вместе с ответом?\n\n«${preview}»`)) return;
    const ok = await deleteMessageTurn(message.id);
    if (ok) toast(en ? 'Request and its answer deleted.' : 'Запрос и ответ на него удалены.', 'success');
  }, [deleteMessageTurn, toast, locale]);

  const exportHref = session ? `/api/sessions/${encodeURIComponent(session.id)}/export?format=md` : undefined;
  const suggestions = list('suggestions');
  const suggestionLabels = list('suggestionLabels');
  const compaction = session?.meta?.compaction;

  return (
    <div className="chat-workspace">
      <section className={`chat-main ${hasConversation ? 'has-conversation' : 'is-empty'}`}>
        {hasConversation && (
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
        )}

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
            <section className="empty-hero" aria-labelledby="project-start-title">
              <div className="hero-project">
                <h1 className="hero-title" id="project-start-title">{t('chat.emptyTitle')}</h1>
                <p className="hero-sub">{t('chat.emptySubtitle')}</p>
                <div className="hero-workspace-row">
                  <WorkspacePicker variant="hero" />
                  <div className="hero-project-meta">
                    {cwd && <code className="hero-project-path" title={cwd}>{cwd}</code>}
                    {gitStatus?.isRepo && gitStatus.branch && (
                      <span className="hero-project-branch" title={gitStatus.branch}>
                        <GitBranch size={13} aria-hidden="true" />
                        <code>{gitStatus.branch}</code>
                      </span>
                    )}
                  </div>
                </div>
              </div>
              <div className="hero-suggestions" role="group" aria-labelledby="suggestions-title">
                <h2 id="suggestions-title">{t('chat.suggestionsTitle')}</h2>
                {suggestions.map((suggestion, index) => {
                  const Icon = SUGGESTION_ICONS[index] ?? FileText;
                  return (
                    <button type="button" key={suggestion} className="hero-suggestion" title={suggestion} onClick={() => useSuggestion(suggestion)}>
                      <Icon className="suggestion-icon" size={17} aria-hidden="true" />
                      <span className="suggestion-text">{suggestionLabels[index] ?? suggestion}</span>
                      <ArrowUpRight className="suggestion-arrow" size={15} aria-hidden="true" />
                    </button>
                  );
                })}
              </div>
              {readiness && !readiness.ready && (
                <div className="setup-banner">
                  <div className="setup-text">
                    <strong>{t('chat.setupTitle')}</strong>
                    <span>{t('chat.setupDesc')}</span>
                  </div>
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/settings/providers')}>
                    {t('chat.setupBtn')} <ArrowRight size={14} />
                  </button>
                </div>
              )}
            </section>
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
              {visibleMessages.map((message, index) => {
                const prev = visibleMessages[index - 1];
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
                      actionsDisabled={streaming}
                      onEditMessage={message.role === 'user' ? onEditMessage : undefined}
                      onRollbackMessage={message.role === 'user' ? (item) => { void onRollbackMessage(item); } : undefined}
                      onDeleteMessage={message.role === 'user' ? (item) => { void onDeleteMessage(item); } : undefined}
                    />
                  </div>
                );
              })}
              {runningCards.map((item) => (
                <div className="msg-row msg-row-tool" key={`live_${item.call.id}`}>
                  <ToolCard toolName={item.call.name} args={item.call.arguments} status="running" progress={item.progress} approvalRequired={item.approvalRequired} live />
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

        <div className="composer-dock" inert={loadingSession || (!!id && activeSessionId !== id)}>
          <ApprovalCard />
          {runIssue && (
            <div className="assistant-error chat-run-issue" role="alert">
              <AlertTriangle size={17} className="assistant-error-icon" aria-hidden="true" />
              <span>{runIssue}</span>
            </div>
          )}
          <PinnedGoal />
          <PinnedPlan />
          <Composer />
        </div>
      </section>
      <RightPanel />
    </div>
  );
}
