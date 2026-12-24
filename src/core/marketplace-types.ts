export type MarketplaceKind = 'mcp' | 'skill' | 'plugin';

export interface MarketplaceEnvVar {
  name: string;
  description?: string;
  required?: boolean;
  secret?: boolean;
  defaultValue?: string;
  placeholder?: string;
  format?: string;
}

export interface MarketplaceHeaderField {
  name: string;
  description?: string;
  required?: boolean;
  secret?: boolean;
  value?: string;
  placeholder?: string;
}

export interface MarketplaceMcpMethod {
  id: string;
  label: string;
  runtime: 'remote' | 'npx' | 'uvx' | 'docker' | 'dnx' | 'other';
  description?: string;
  transport?: 'stdio' | 'streamable-http' | 'sse';
  url?: string;
  command?: string;
  args?: string[];
  requirements?: string[];
  envVars?: MarketplaceEnvVar[];
  headers?: MarketplaceHeaderField[];
}

interface MarketplaceItemBase {
  id: string;
  kind: MarketplaceKind;
  name: string;
  title?: string;
  description: string;
  category: string;
  tags?: string[];
  author?: string;
  homepage?: string;
  repository?: string;
  source: string;
  sourceUrl?: string;
  sourceKey: string;
  installed?: boolean;
  installId?: string;
  installedVersion?: string;
  updateAvailable?: boolean;
  installedAt?: string;
  installedMethodId?: string;
  installedValues?: { env?: Record<string, string>; headers?: Record<string, string> };
}

export interface MarketplaceMcpItem extends MarketplaceItemBase {
  kind: 'mcp';
  version: string;
  registryName: string;
  icon?: string;
  websiteUrl?: string;
  updatedAt?: string;
  methods: MarketplaceMcpMethod[];
  primaryMethod: MarketplaceMcpMethod['runtime'];
  installedMethodId?: string;
  installedValues?: { env?: Record<string, string>; headers?: Record<string, string> };
}

export interface MarketplaceSkillItem extends MarketplaceItemBase {
  kind: 'skill';
  folder: string;
  sha?: string;
  versionText?: string;
  snippet?: string;
}

export interface MarketplacePluginItem extends MarketplaceItemBase {
  kind: 'plugin';
  catalogKey: string;
  sourceRepo: string;
  sourceLabel: string;
  sourceType: 'git-subdir' | 'url' | 'relative';
  ref?: string;
  subdir?: string;
  sha?: string;
  versionText?: string;
  compatibility?: string;
}

export type MarketplaceItem = MarketplaceMcpItem | MarketplaceSkillItem | MarketplacePluginItem;

export interface MarketplaceCategory {
  id: string;
  count: number;
}

export interface MarketplaceSource {
  id: string;
  label: string;
  url: string;
}

export interface MarketplacePage<T extends MarketplaceItem = MarketplaceItem> {
  items: T[];
  total: number;
  page?: number;
  pages?: number;
  nextCursor?: string | null;
  categories?: MarketplaceCategory[];
  sources?: MarketplaceSource[];
  cachedAt?: string;
  totalAvailable?: number;
  warnings?: string[];
}

export interface MarketplaceInstalledRecord {
  itemId: string;
  kind: MarketplaceKind;
  name: string;
  installId: string;
  version?: string;
  fingerprint?: string;
  source?: string;
  sourceUrl?: string;
  methodId?: string;
  installedAt: string;
  updatedAt: string;
}

export interface MarketplaceInstallResult {
  ok: true;
  record: MarketplaceInstalledRecord;
  item?: MarketplaceItem;
  warnings?: string[];
}

export type MarketplaceInstallValues = {
  env?: Record<string, string>;
  headers?: Record<string, string>;
};
