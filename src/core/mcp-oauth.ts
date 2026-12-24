import { createHash, randomBytes } from 'node:crypto';
import type { McpOAuthConfig, McpServerConfig } from './types.js';
import { loadConfig, saveConfig } from './config.js';

export interface OAuthDiscovery {
  authorizationUrl?: string;
  tokenUrl?: string;
  registrationUrl?: string;
  scopes?: string[];
  issuer?: string;
}

interface OAuthMetadata {
  issuer?: string;
  authorization_endpoint?: string;
  token_endpoint?: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
}

interface PendingOAuth {
  serverId: string;
  verifier: string;
  redirectUri: string;
  clientId: string;
  clientSecret?: string;
  tokenUrl: string;
  createdAt: number;
}

const pending = new Map<string, PendingOAuth>();

async function fetchJson(url: string, init: RequestInit = {}, timeoutMs = 10_000): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal, headers: { accept: 'application/json', ...(init.headers ?? {}) } });
    const text = await response.text();
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error(`ожидался JSON от ${url}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

async function tryMetadata(urls: string[]): Promise<OAuthMetadata | undefined> {
  for (const url of urls) {
    try {
      const data = await fetchJson(url, {}, 6000);
      if (typeof data.authorization_endpoint === 'string' && typeof data.token_endpoint === 'string') return data as OAuthMetadata;
    } catch {
      // try next well-known location
    }
  }
  return undefined;
}

/** Discover OAuth endpoints for an MCP server (RFC 9728 protected-resource metadata → RFC 8414 / OIDC metadata). */
export async function discoverMcpOAuth(serverUrl: string, headers: Record<string, string> = {}): Promise<OAuthDiscovery> {
  let origin: string;
  let pathname = '';
  try {
    const parsed = new URL(serverUrl);
    origin = parsed.origin;
    pathname = parsed.pathname.replace(/\/+$/, '');
  } catch {
    throw new Error('Некорректный URL MCP-сервера для OAuth.');
  }
  let issuerCandidates: string[] = [origin];
  // RFC 9728 protected-resource metadata.
  const resourceCandidates = [
    `${origin}/.well-known/oauth-protected-resource${pathname}`,
    `${origin}/.well-known/oauth-protected-resource`,
  ];
  for (const url of resourceCandidates) {
    try {
      const resource = await fetchJson(url, { headers }, 6000);
      const servers = Array.isArray(resource.authorization_servers) ? resource.authorization_servers.filter((x): x is string => typeof x === 'string') : [];
      if (servers.length) {
        issuerCandidates = servers;
        break;
      }
    } catch {
      // resource server may itself be the authorization server
    }
  }
  for (const issuer of issuerCandidates) {
    let base: URL;
    try { base = new URL(issuer); } catch { continue; }
    const issuerPath = base.pathname.replace(/\/+$/, '');
    const meta = await tryMetadata([
      `${base.origin}/.well-known/oauth-authorization-server${issuerPath}`,
      `${base.origin}/.well-known/openid-configuration${issuerPath}`,
      `${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`,
    ]);
    if (meta) {
      return {
        authorizationUrl: meta.authorization_endpoint,
        tokenUrl: meta.token_endpoint,
        registrationUrl: meta.registration_endpoint,
        scopes: meta.scopes_supported,
        issuer: meta.issuer || issuer,
      };
    }
  }
  throw new Error('Не удалось найти OAuth-метаданные сервера. Укажите authorizationUrl и tokenUrl вручную или используйте Bearer-токен.');
}

function saveOAuth(serverId: string, patch: Partial<McpOAuthConfig>): McpServerConfig | undefined {
  const config = loadConfig();
  const server = config.mcpServers?.[serverId];
  if (!server) return undefined;
  server.oauth = { ...(server.oauth ?? {}), ...patch };
  saveConfig(config);
  return server;
}

export async function beginMcpOAuth(serverId: string, redirectUri: string): Promise<{ authorizationUrl: string; redirectUri: string }> {
  const config = loadConfig();
  const server = config.mcpServers?.[serverId];
  if (!server) throw new Error(`MCP-сервер «${serverId}» не найден в конфигурации.`);
  if (!server.url) throw new Error('OAuth поддерживается только для HTTP/SSE MCP-серверов: укажите url.');
  if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(redirectUri)) throw new Error('redirectUri должен указывать на локальный адрес CodesSkal.');
  const oauth: McpOAuthConfig = { ...(server.oauth ?? {}) };
  const needsDiscovery = !oauth.authorizationUrl || !oauth.tokenUrl || (!oauth.clientId && !oauth.registrationUrl);
  let discovered: OAuthDiscovery | undefined;
  // Discovery is used to fill missing endpoints, scopes, and optional dynamic client registration.
  if (needsDiscovery) {
    try {
      discovered = await discoverMcpOAuth(server.url, server.headers);
    } catch (error) {
      if (!oauth.authorizationUrl || !oauth.tokenUrl) throw error;
    }
  }
  oauth.authorizationUrl ||= discovered?.authorizationUrl;
  oauth.tokenUrl ||= discovered?.tokenUrl;
  oauth.registrationUrl ||= discovered?.registrationUrl;
  if (!oauth.scopes?.length && discovered?.scopes?.length) oauth.scopes = discovered.scopes.slice(0, 12);
  if (!oauth.authorizationUrl || !oauth.tokenUrl) throw new Error('В OAuth-конфигурации не хватает authorizationUrl или tokenUrl.');
  if (!oauth.clientId) {
    if (!oauth.registrationUrl) throw new Error('Сервер не поддерживает динамическую регистрацию OAuth-клиента. Укажите clientId вручную.');
    const registered = await fetchJson(oauth.registrationUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'CodesSkal',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: oauth.clientSecret ? 'client_secret_post' : 'none',
      }),
    });
    if (typeof registered.client_id !== 'string') throw new Error('Сервер регистрации OAuth не вернул client_id.');
    oauth.clientId = registered.client_id;
    if (typeof registered.client_secret === 'string') oauth.clientSecret = registered.client_secret;
  }
  oauth.redirectUri = redirectUri;
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(24).toString('base64url');
  // Keep only non-secret auth settings in config; tokens arrive after the callback.
  const authPatch: Partial<McpOAuthConfig> = {
    authorizationUrl: oauth.authorizationUrl,
    tokenUrl: oauth.tokenUrl,
    registrationUrl: oauth.registrationUrl,
    clientId: oauth.clientId,
    clientSecret: oauth.clientSecret,
    scopes: oauth.scopes,
    redirectUri: oauth.redirectUri,
  };
  saveOAuth(serverId, authPatch);
  pending.set(state, { serverId, verifier, redirectUri, clientId: oauth.clientId, clientSecret: oauth.clientSecret, tokenUrl: oauth.tokenUrl, createdAt: Date.now() });
  // Opportunistically remove pending flows older than 15 minutes.
  for (const [key, item] of pending) if (Date.now() - item.createdAt > 15 * 60_000) pending.delete(key);
  const authUrl = new URL(oauth.authorizationUrl);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', oauth.clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', state);
  if (oauth.scopes?.length) authUrl.searchParams.set('scope', oauth.scopes.join(' '));
  authUrl.searchParams.set('resource', server.url);
  return { authorizationUrl: authUrl.toString(), redirectUri };
}

async function exchangeToken(tokenUrl: string, params: Record<string, string>, clientId: string, clientSecret?: string): Promise<Record<string, unknown>> {
  const body = new URLSearchParams({ ...params, client_id: clientId });
  if (clientSecret) body.set('client_secret', clientSecret);
  return fetchJson(tokenUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: body.toString() }, 15_000);
}

export async function completeMcpOAuth(code: string, state: string): Promise<{ ok: true; serverId: string }> {
  const flow = pending.get(state);
  if (!flow) throw new Error('OAuth-сессия не найдена или истекла. Начните вход заново.');
  if (!code) throw new Error('OAuth-сервер не вернул code.');
  const token = await exchangeToken(flow.tokenUrl, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: flow.redirectUri,
    code_verifier: flow.verifier,
  }, flow.clientId, flow.clientSecret);
  if (typeof token.access_token !== 'string') throw new Error('OAuth token endpoint не вернул access_token.');
  const expiresAt = typeof token.expires_in === 'number' ? Date.now() + Math.max(0, token.expires_in - 30) * 1000 : undefined;
  saveOAuth(flow.serverId, {
    accessToken: token.access_token,
    refreshToken: typeof token.refresh_token === 'string' ? token.refresh_token : undefined,
    expiresAt,
    tokenType: typeof token.token_type === 'string' ? token.token_type : 'Bearer',
  });
  pending.delete(state);
  return { ok: true, serverId: flow.serverId };
}

export async function refreshMcpOAuthToken(serverId: string): Promise<string | undefined> {
  const config = loadConfig();
  const server = config.mcpServers?.[serverId];
  const oauth = server?.oauth;
  if (!server || !oauth?.refreshToken || !oauth.tokenUrl || !oauth.clientId) return oauth?.accessToken;
  const token = await exchangeToken(oauth.tokenUrl, { grant_type: 'refresh_token', refresh_token: oauth.refreshToken }, oauth.clientId, oauth.clientSecret);
  if (typeof token.access_token !== 'string') return oauth.accessToken;
  const expiresAt = typeof token.expires_in === 'number' ? Date.now() + Math.max(0, token.expires_in - 30) * 1000 : undefined;
  saveOAuth(serverId, {
    accessToken: token.access_token,
    refreshToken: typeof token.refresh_token === 'string' ? token.refresh_token : oauth.refreshToken,
    expiresAt,
  });
  return token.access_token;
}

/** Resolve the Authorization header for an MCP HTTP request, refreshing OAuth tokens when they are about to expire. */
export async function mcpAuthorizationHeader(serverId: string, server: McpServerConfig): Promise<string | undefined> {
  // Always check the persisted OAuth state first: the interactive flow and refresh can happen after this client was constructed.
  let latest = server;
  try {
    const fromDisk = loadConfig().mcpServers?.[serverId];
    if (fromDisk?.oauth?.accessToken) latest = { ...server, ...fromDisk, oauth: { ...(server.oauth ?? {}), ...fromDisk.oauth } };
  } catch {
    // fall back to the config snapshot held by the client
  }
  const oauth = latest.oauth;
  if (oauth?.accessToken) {
    const expiring = typeof oauth.expiresAt === 'number' && oauth.expiresAt <= Date.now() + 1000;
    if (expiring && oauth.refreshToken) {
      try {
        const refreshed = await refreshMcpOAuthToken(serverId);
        if (refreshed) return `Bearer ${refreshed}`;
      } catch {
        // fall through to the existing token
      }
    }
    return `${oauth.tokenType || 'Bearer'} ${oauth.accessToken}`;
  }
  const staticToken = server.bearerToken || (server.bearerTokenEnv ? process.env[server.bearerTokenEnv] : undefined);
  return staticToken ? `Bearer ${staticToken}` : undefined;
}

export function hashOAuthState(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}
