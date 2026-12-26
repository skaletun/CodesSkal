import type {
  AgentEvent,
  AppConfig,
  Attachment,
  LoadedContext,
  ModeDefinition,
  ProviderAdapter,
  ProviderProfile,
  SubagentActivity,
  ToolResult,
  Usage,
} from '../types.js';
import type { CodesSkalStore } from '../store.js';
import type { MarketplaceService } from '../marketplace.js';

export type ToolCategory = 'read' | 'write' | 'exec' | 'network' | 'media' | 'agent';

export interface ToolContext {
  cwd: string;
  config: AppConfig;
  store: CodesSkalStore;
  context: LoadedContext;
  sessionId?: string;
  profile: ProviderProfile;
  mode: ModeDefinition;
  model?: string;
  signal?: AbortSignal;
  emit?: (event: AgentEvent) => void;
  progress?: (message: string) => void;
  recordUsage?: (usage: Usage) => void;
  attachments?: Attachment[];
  /** 0 = main agent, 1 = subagent; limits delegation depth. */
  depth: number;
  adapterFactory?: (profile: ProviderProfile) => ProviderAdapter;
  extraTools?: ToolDefinition[];
  spawnAgent?: (input: { task: string; role: string; mode?: string; title?: string; model?: string; profile?: string }) => SubagentActivity;
  waitForAgents?: (agentIds?: string[]) => Promise<SubagentActivity[]>;
  approvedTools?: Set<string>;
  marketplace?: MarketplaceService;
  extensionsChanged?: (restartServer?: string) => void;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  category: ToolCategory;
  /** Where the tool came from. Plugin/Cordis tools are exposed in read-only modes when safe. */
  origin?: 'mcp' | 'plugin';
  /** Short label for UI while the call is running. */
  title?: string;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

export function ok(output: string, extra: Partial<ToolResult> = {}): ToolResult {
  return { ok: true, output, ...extra };
}

export function fail(output: string, extra: Partial<ToolResult> = {}): ToolResult {
  return { ok: false, output, ...extra };
}

export function str(args: Record<string, unknown>, key: string, fallback = ''): string {
  const value = args[key];
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

export function num(args: Record<string, unknown>, key: string, fallback: number): number {
  const value = Number(args[key]);
  return Number.isFinite(value) ? value : fallback;
}

export function bool(args: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fallback;
}
