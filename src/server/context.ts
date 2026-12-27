import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig, ApprovalDecision, ApprovalRequest } from '../core/types.js';
import type { ProviderAdapter, ProviderProfile } from '../core/types.js';
import { ensureHome, getHomeDir, loadConfig } from '../core/config.js';
import { CodesSkalStore } from '../core/store.js';
import { McpManager } from '../core/mcp.js';
import { PtyManager } from '../core/pty.js';
import { MarketplaceService } from '../core/marketplace.js';
import type { RunInbox } from '../core/run-inbox.js';

export interface PendingApproval {
  request: ApprovalRequest;
  resolve: (decision: ApprovalDecision) => void;
  timer: NodeJS.Timeout;
}

export interface AppRuntime {
  appRoot: string;
  startedAt: string;
  config: AppConfig;
  store: CodesSkalStore;
  mcp: McpManager;
  pty: PtyManager;
  marketplace: MarketplaceService;
  pendingApprovals: Map<string, PendingApproval>;
  chatStops: Map<string, AbortController>;
  chatInboxes: Map<string, { sessionId: string; inbox: RunInbox }>;
  activeChatRuns: Set<Promise<unknown>>;
  desktopUpdate: { stopping: boolean; pendingWrites: number; activeChats: number };
  adapterFactory?: (profile: ProviderProfile) => ProviderAdapter;
  /** Injectable fetch used by the GitHub update checker (tests / custom mirrors). */
  updateFetchImpl?: typeof fetch;
  reloadConfig(): AppConfig;
  close(): void;
}

export function findAppRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '..'),
    path.resolve(here, '..', '..'),
    process.cwd(),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'package.json')) && fs.existsSync(path.join(candidate, 'index.html'))) return candidate;
  }
  return process.cwd();
}

export interface CreateRuntimeOptions {
  storeFile?: string;
  appRoot?: string;
  adapterFactory?: AppRuntime['adapterFactory'];
  updateFetchImpl?: typeof fetch;
  marketplace?: MarketplaceService;
  config?: AppConfig;
}

export function createRuntime(options: CreateRuntimeOptions = {}): AppRuntime {
  ensureHome();
  const store = new CodesSkalStore(options.storeFile);
  const mcp = new McpManager();
  const pty = new PtyManager();
  const marketplace = options.marketplace ?? new MarketplaceService();
  const runtime: AppRuntime = {
    appRoot: options.appRoot ?? findAppRoot(),
    startedAt: new Date().toISOString(),
    config: options.config ?? loadConfig(),
    store,
    mcp,
    pty,
    marketplace,
    pendingApprovals: new Map<string, PendingApproval>(),
    chatStops: new Map(),
    chatInboxes: new Map(),
    activeChatRuns: new Set(),
    desktopUpdate: { stopping: false, pendingWrites: 0, activeChats: 0 },
    adapterFactory: options.adapterFactory,
    updateFetchImpl: options.updateFetchImpl,
    reloadConfig() {
      runtime.config = loadConfig();
      return runtime.config;
    },
    close() {
      for (const entry of runtime.pendingApprovals.values()) {
        clearTimeout(entry.timer);
        entry.resolve({ approved: false });
      }
      runtime.pendingApprovals.clear();
      mcp.closeAll();
      pty.closeAll();
      store.close();
    },
  };
  return runtime;
}

export { getHomeDir };
