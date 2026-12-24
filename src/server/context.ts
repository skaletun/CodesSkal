import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig, ApprovalDecision, ApprovalRequest } from '../core/types.js';
import type { ProviderAdapter, ProviderProfile } from '../core/types.js';
import { ensureHome, getHomeDir, loadConfig } from '../core/config.js';
import { CodesSkalStore } from '../core/store.js';
import { McpManager } from '../core/mcp.js';
import { SkalDeepEngine } from '../core/skaldeep.js';
import { PtyManager } from '../core/pty.js';
import { MarketplaceService } from '../core/marketplace.js';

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
  skaldeep: SkalDeepEngine;
  pendingApprovals: Map<string, PendingApproval>;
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
  adapterFactory?: ConstructorParameters<typeof SkalDeepEngine>[0]['adapterFactory'];
  updateFetchImpl?: typeof fetch;
  computer?: ConstructorParameters<typeof SkalDeepEngine>[0]['computer'];
  marketplace?: MarketplaceService;
  config?: AppConfig;
}

export function createRuntime(options: CreateRuntimeOptions = {}): AppRuntime {
  ensureHome();
  const store = new CodesSkalStore(options.storeFile);
  const mcp = new McpManager();
  const pty = new PtyManager();
  const marketplace = options.marketplace ?? new MarketplaceService();
  const runtime = {
    appRoot: options.appRoot ?? findAppRoot(),
    startedAt: new Date().toISOString(),
    config: options.config ?? loadConfig(),
    store,
    mcp,
    pty,
    marketplace,
    pendingApprovals: new Map<string, PendingApproval>(),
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
      runtime.skaldeep?.stop();
      mcp.closeAll();
      pty.closeAll();
      store.close();
    },
  } as Omit<AppRuntime, 'skaldeep'> & { skaldeep?: SkalDeepEngine };
  runtime.skaldeep = new SkalDeepEngine({
    getConfig: () => runtime.config,
    adapterFactory: options.adapterFactory,
    computer: options.computer,
  });
  return runtime as AppRuntime;
}

export { getHomeDir };
