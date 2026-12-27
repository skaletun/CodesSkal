// Shared domain types for CodesSkal. This file is also imported by the web client.

export type Locale = 'ru' | 'en';

export interface TextPart {
  type: 'text';
  text: string;
}

export interface ImagePart {
  type: 'image';
  /** Local file path. The server streams it to the model and to the browser. */
  path?: string;
  /** Optional inline data URL (for generated images / screenshots). */
  dataUrl?: string;
  mimeType: string;
  alt?: string;
}

export interface AudioPart {
  type: 'audio';
  path?: string;
  dataUrl?: string;
  mimeType: string;
  format?: 'wav' | 'mp3';
  durationSec?: number;
  alt?: string;
}

export type ContentPart = TextPart | ImagePart | AudioPart;

export type AttachmentKind = 'image' | 'audio' | 'video' | 'file';

export interface Attachment {
  id: string;
  name: string;
  path: string;
  kind: AttachmentKind;
  mimeType: string;
  size: number;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  argumentError?: true;
}

export interface ToolResult {
  ok: boolean;
  output: string;
  summary?: string;
  metadata?: Record<string, unknown>;
  /** Parts that should be shown to the next model turn (images, audio). */
  media?: ContentPart[];
  durationMs?: number;
  diff?: string;
  subagent?: SubagentActivity;
  deepCheck?: DeepCheckReport;
}

export interface DeepCheckReport {
  id: string;
  title: string;
  pagesRead: number;
  imagesReviewed: number;
  partial: boolean;
}

export interface SubagentActivity {
  id: string;
  title: string;
  profile: string;
  model: string;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  task?: string;
  steps?: SubagentStep[];
  children?: SubagentActivity[];
  report?: string;
  resumable?: boolean;
}

export interface SubagentCheckpoint {
  activity: SubagentActivity;
  task: string;
  forceReadOnly: boolean;
  permission?: PermissionMode;
  parentToolCallId?: string;
}

export type SubagentStep =
  | { id: string; kind: 'tool'; name: string; target?: string; status: 'running' | 'done' | 'failed' }
  | { id: string; kind: 'message'; text: string };

export type MessageRole = 'user' | 'assistant' | 'tool';

export interface ChatMessage {
  id: string;
  sessionId?: string;
  role: MessageRole;
  content: string;
  parts?: ContentPart[];
  attachments?: Attachment[];
  reasoning?: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  toolResult?: ToolResult;
  createdAt: string;
  meta?: Record<string, unknown>;
}

export interface PlanItem {
  id: string;
  title: string;
  status: 'pending' | 'in_progress' | 'done';
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedTokens?: number;
}

export type GoalStatus = 'active' | 'paused' | 'done' | 'blocked';
export type RunOutcome = 'completed' | 'interrupted' | 'failed' | 'aborted';

/** Session-level long-running objective set via /goal or update_goal. */
export interface GoalInfo {
  text: string;
  status: GoalStatus;
  createdAt: string;
  updatedAt: string;
  note?: string;
}

export interface SessionMeta {
  plan?: PlanItem[];
  goal?: GoalInfo | null;
  usage?: Usage;
  forkedFrom?: string;
  forkedFromTitle?: string;
  compaction?: CompactionInfo;
  approvedTools?: string[];
  lastError?: string;
  agentName?: string;
  worker?: SubagentCheckpoint;
  [key: string]: unknown;
}

/** Automatic context compaction: summary replaces all messages before cutoffMessageId; kept context starts at cutoffMessageId. */
export interface CompactionInfo {
  summary: string;
  cutoffMessageId: string;
  createdAt: string;
  summarizedMessages: number;
  keptMessages: number;
  tokensBefore: number;
  tokensAfter: number;
  model?: string;
}

export interface Session {
  id: string;
  title: string;
  cwd: string;
  provider: string;
  model: string;
  mode: string;
  parentId?: string;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
  meta: SessionMeta;
  messageCount?: number;
  lastMessage?: string;
}

export type PermissionMode = 'ask' | 'full-auto' | 'readonly';

export interface ModeDefinition {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  permission: PermissionMode;
  allowedTools?: string[];
  icon?: string;
  builtin?: boolean;
  source?: 'builtin' | 'project' | 'global' | 'plugin';
  pluginId?: string;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export type ProviderKind = 'openai-compatible' | 'anthropic';
export type ReasoningEffort = '' | 'low' | 'medium' | 'high';

export interface ProviderProfile {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string;
  envKey?: string;
  model: string;
  models: string[];
  /** Optional separate multimodal / audio model for attachments and media tools. */
  visionModel?: string;
  audioModel?: string;
  reasoningEffort?: ReasoningEffort;
  /** Explicit request value for a custom OpenAI-compatible gateway with a fast service tier. */
  fastServiceTier?: 'priority' | 'fast';
  builtin?: boolean;
  noKeyRequired?: boolean;
  headers?: Record<string, string>;
  notes?: string;
}

export interface SttConfig {
  /** auto: configured remote endpoint → OpenAI Whisper fallback → built-in local Whisper. */
  engine?: 'auto' | 'remote' | 'local';
  baseUrl: string;
  apiKey: string;
  model: string;
  language?: string;
  /** Local Transformers.js Whisper model (downloaded to ~/.codeskal/models on first use). */
  localModel?: string;
}

export interface AppConfig {
  version: 1 | 2;
  provider: string;
  profiles: Record<string, ProviderProfile>;
  agent: {
    defaultMode: string;
    maxSteps: number;
    maxTokens: number;
    temperature: number | null;
    customInstructions: string;
    /** Summarise older turns automatically when the context approaches the budget. */
    autoCompact: boolean;
    /** Fraction of contextBudgetTokens at which automatic compaction triggers (0.3–0.95). */
    compactThreshold: number;
    /** Working context budget in tokens. Keep below the model's real context window. */
    contextBudgetTokens: number;
  };
  media: {
    ffmpegPath: string;
    ffprobePath: string;
    videoFrames: number;
    stt: SttConfig;
  };
  computer: {
    mouseSpeed: 'slow' | 'normal' | 'fast';
    stepDelayMs: number;
    mode: ComputerUseMode;
  };
  mcpServers: Record<string, McpServerConfig>;
  plugins: {
    enabled: Record<string, boolean>;
  };
  updates: {
    /** Stable channel: git branch "global". Latest preview: git branch "dev-latest". */
    channel: 'global' | 'latest';
    autoCheck: boolean;
  };
  notifications: {
    /** Desktop notifications and in-app sound alerts for background agent events. */
    enabled: boolean;
    sound: boolean;
    onlyWhenUnfocused: boolean;
    onComplete: boolean;
    onApproval: boolean;
    onError: boolean;
    /** Chime volume 0..1. */
    volume: number;
  };
  ui: {
    locale: Locale;
    fastMode?: boolean;
  };
}

export interface McpServerConfig {
  /** stdio command; omit when `url` is used for HTTP/SSE transports. */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  enabled?: boolean;
  description?: string;
  /** stdio (default when command is present), streamable-http (MCP 2025-03-26+) or legacy HTTP+SSE. */
  transport?: 'stdio' | 'streamable-http' | 'sse';
  /** Endpoint URL for HTTP/SSE transports. */
  url?: string;
  /** Extra headers for HTTP/SSE (for example X-API-Key). Authorization can be supplied via bearerToken. */
  headers?: Record<string, string>;
  bearerToken?: string;
  bearerTokenEnv?: string;
  oauth?: McpOAuthConfig;
}

export interface McpOAuthConfig {
  /** Optional pinned endpoints; discovered automatically from the MCP server when omitted. */
  authorizationUrl?: string;
  tokenUrl?: string;
  registrationUrl?: string;
  clientId?: string;
  clientSecret?: string;
  scopes?: string[];
  redirectUri?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  tokenType?: string;
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

export interface ProviderMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  parts?: ContentPart[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  kind?: 'tool_media' | 'summary';
}

export interface ProviderToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ProviderRequest {
  profile: ProviderProfile;
  model: string;
  system: string;
  messages: ProviderMessage[];
  tools: ProviderToolSpec[];
  temperature?: number | null;
  maxTokens?: number;
  serviceTier?: 'default' | 'priority' | 'fast';
  signal?: AbortSignal;
  purpose?: 'chat' | 'vision' | 'audio' | 'title' | 'compact';
}

export type ProviderDelta =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'usage'; usage: Usage }
  | { type: 'service_tier'; tier: string | null }
  | { type: 'done'; finishReason?: string };

export interface ProviderAdapter {
  stream(request: ProviderRequest): AsyncIterable<ProviderDelta>;
}

// ---------------------------------------------------------------------------
// Agent events / approvals
// ---------------------------------------------------------------------------

export type ApprovalRisk = 'write' | 'exec' | 'network' | 'computer' | 'agent';

export interface ApprovalRequest {
  id: string;
  sessionId?: string;
  tool: string;
  title: string;
  detail: string;
  risk: ApprovalRisk;
  cwd: string;
  createdAt: string;
  subagent?: Pick<SubagentActivity, 'id' | 'title'>;
}

export interface ApprovalDecision {
  approved: boolean;
  /** Approve this tool for the rest of the session. */
  remember?: boolean;
}

export type AgentEvent =
  | { type: 'run_start'; sessionId: string; runId: string }
  | { type: 'user_steered'; id: string; message: ChatMessage }
  | { type: 'message_start'; messageId: string; role: 'assistant' }
  | { type: 'text_delta'; messageId: string; delta: string }
  | { type: 'reasoning_delta'; messageId: string; delta: string }
  | { type: 'message_end'; messageId: string; message: ChatMessage }
  | { type: 'tool_start'; call: ToolCall; approvalRequired: boolean }
  | { type: 'tool_progress'; callId: string; message: string }
  | { type: 'approval_required'; request: ApprovalRequest }
  | { type: 'approval_resolved'; requestId: string; approved: boolean; remember?: boolean }
  | { type: 'tool_end'; call: ToolCall; result: ToolResult; message: ChatMessage }
  | { type: 'plan'; items: PlanItem[] }
  | { type: 'goal'; goal: GoalInfo | null }
  | { type: 'compaction'; info: CompactionInfo }
  | { type: 'usage'; usage: Usage }
  | { type: 'session_created'; session: Session }
  | { type: 'extensions_changed'; cwd: string }
  | { type: 'subagent_status'; messageId: string; subagent: SubagentActivity }
  | { type: 'title'; title: string }
  | { type: 'notice'; message: string; level?: 'info' | 'warn' | 'error' }
  | { type: 'done'; sessionId: string; messageId?: string; usage?: Usage; outcome: RunOutcome }
  | { type: 'error'; message: string; sessionId?: string };

// ---------------------------------------------------------------------------
// Skills, commands, plugins
// ---------------------------------------------------------------------------

export interface SkillInfo {
  name: string;
  description: string;
  path: string;
  body: string;
  source: string;
  /** Human-readable directory or package the skill was discovered from. */
  origin?: string;
}

export interface SlashCommand {
  name: string;
  description: string;
  argumentHint?: string;
  body: string;
  source: string;
  pluginId?: string;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  author?: string;
  path: string;
  source: 'global' | 'project' | 'dsh';
  enabled: boolean;
  hasManifest: boolean;
  /** Plugin runtime/format. Cordis/DSH bundles are executed through the compatibility host. */
  format?: 'codeskal' | 'claude' | 'cordis';
  /** Tool names registered by a Cordis/DSH bundle or exposed by a plugin. */
  tools?: string[];
  /** DSH profile name for Cordis bundles. */
  profile?: string;
  compatibility?: string;
  skills: number;
  commands: number;
  modes: number;
  mcpServers: string[];
  hooks: Record<string, string[]>;
  instructions?: string;
  icon?: string;
  homepage?: string;
  error?: string;
}

export interface LoadedContext {
  instructions: string[];
  skills: SkillInfo[];
  commands: SlashCommand[];
  modes: ModeDefinition[];
  plugins: PluginManifest[];
  mcpServers: Record<string, McpServerConfig>;
  /** Tool definitions contributed by Cordis/DSH plugins (ToolDefinition[], kept untyped here so the web bundle never imports Node-only modules). */
  pluginTools?: unknown[];
  hookRunner?: (event: string, payload: Record<string, unknown>) => Promise<string>;
  /** Structured per-plugin results for intercepting hooks (tool.before, tool.after, assistant.response, …). */
  hookResults?: (event: string, payload: Record<string, unknown>) => Promise<Array<{ pluginId: string; output: string }>>;
  hookErrors?: string[];
}

// ---------------------------------------------------------------------------
// Git / filesystem / media
// ---------------------------------------------------------------------------

export interface GitFileChange {
  path: string;
  status: string;
  staged: boolean;
  additions?: number;
  deletions?: number;
}

export interface GitStatus {
  isRepo: boolean;
  root?: string;
  branch?: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  files: GitFileChange[];
  error?: string;
}

export interface FileNode {
  name: string;
  path: string;
  type: 'file' | 'directory';
  children?: FileNode[];
  size?: number;
}

export interface MediaProbe {
  kind: 'audio' | 'video' | 'image' | 'unknown';
  format: string;
  durationSec?: number;
  width?: number;
  height?: number;
  fps?: number;
  videoCodec?: string;
  audioCodec?: string;
  sampleRate?: number;
  channels?: number;
  bitrate?: number;
  sizeBytes?: number;
  tags?: Record<string, string>;
}

export interface AudioAnalysis {
  probe: MediaProbe;
  durationSec: number;
  lufs?: number;
  loudnessRange?: number;
  truePeakDb?: number;
  peakDb: number;
  rmsDb: number;
  bpm?: number;
  bpmConfidence: number;
  key?: string;
  keyConfidence: number;
  spectralCentroidHz: number;
  spectralRolloffHz: number;
  spectralFlatness: number;
  brightness: 'dark' | 'balanced' | 'bright';
  bandEnergy: { low: number; lowMid: number; mid: number; highMid: number; high: number };
  silences: Array<{ startSec: number; endSec: number }>;
  energyTimeline: Array<{ startSec: number; rmsDb: number }>;
  waveform: number[];
  transcript?: string;
  transcriptSource?: string;
  report: string;
}

export interface VideoFrame {
  index: number;
  timestampSec: number;
  path: string;
  dataUrl?: string;
  mimeType: string;
}

export type ComputerUseMode = 'act' | 'dry-run' | 'guide';

export interface ComputerAction {
  type: 'move' | 'click' | 'double_click' | 'right_click' | 'middle_click' | 'drag' | 'scroll'
    | 'type' | 'key' | 'hotkey' | 'wait';
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  button?: 'left' | 'right' | 'middle';
  text?: string;
  key?: string;
  keys?: string[];
  direction?: 'up' | 'down' | 'left' | 'right';
  amount?: number;
  summary?: string;
  /** Optional metadata supplied by the model. */
  risk?: 'low' | 'medium' | 'high';
  reason?: string;
}
