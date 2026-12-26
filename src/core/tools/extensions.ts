import { Script } from 'node:vm';
import type { MarketplaceItem, MarketplaceKind } from '../marketplace-types.js';
import { createExtensionFiles, extensionId, registerMcpServer, type ExtensionKind, type ExtensionScope } from '../extension-files.js';
import type { McpServerConfig } from '../types.js';
import { truncate } from '../util.js';
import { fail, ok, str, type ToolDefinition } from './types.js';

const kindSchema = { type: 'string', enum: ['mcp', 'skill', 'plugin'] };
const scopeSchema = { type: 'string', enum: ['project', 'global'] };
const envReferenceSchema = { type: 'object', additionalProperties: { type: 'string' } };

function marketplaceKind(value: unknown): MarketplaceKind {
  if (value === 'mcp' || value === 'skill' || value === 'plugin') return value;
  throw new Error('Укажите kind: mcp, skill или plugin.');
}

function scopeOf(value: unknown, fallback: ExtensionScope): ExtensionScope {
  if (value === undefined) return fallback;
  if (value === 'project' || value === 'global') return value;
  throw new Error('Допустимые области: project или global.');
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return undefined;
}

function environmentReferences(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const entries = object(value);
  if (!entries) throw new Error('Передайте объект с именами переменных окружения вместо секретных значений.');
  return Object.fromEntries(Object.entries(entries).map(([field, name]) => {
    if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`Укажите имя переменной окружения для ${field}, а не её значение.`);
    }
    if (!process.env[name]) throw new Error(`В окружении CodesSkal нет переменной ${name}. Настройте её или подключите авторизацию через настройки MCP.`);
    return [field, '${' + name + '}'];
  }));
}

function describeItem(item: MarketplaceItem) {
  return {
    item_id: item.id,
    name: item.title || item.name,
    description: truncate(item.description, 240, '…'),
    source: item.source,
    url: item.homepage || item.repository || item.sourceUrl,
    installed: !!item.installed,
    ...(item.kind === 'mcp' ? {
      methods: item.methods.map((method) => ({
        id: method.id,
        label: method.label,
        transport: method.transport,
        ...(method.requirements?.length ? { requirements: method.requirements } : {}),
        ...(method.envVars?.length ? { env: method.envVars.map(({ name, required }) => ({ name, required })) } : {}),
        ...(method.headers?.length ? { headers: method.headers.map(({ name, required }) => ({ name, required })) } : {}),
      })),
    } : {}),
  };
}

export const searchExtensionsTool: ToolDefinition = {
  name: 'search_extensions',
  title: 'Поиск расширений',
  category: 'read',
  description: 'Find an MCP server, skill or plugin by name in the CodesSkal marketplace. The returned item_id is used for installation. With no query, list extensions already available in the current workspace.',
  parameters: {
    type: 'object',
    properties: {
      kind: kindSchema,
      query: { type: 'string', description: 'Package name or search phrase. Omit to inspect installed extensions.' },
    },
    required: ['kind'],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    const kind = marketplaceKind(args.kind);
    const query = str(args, 'query').trim();
    if (!query) {
      const entries = kind === 'mcp'
        ? Object.entries(ctx.context.mcpServers).map(([id, { enabled, description }]) => ({ id, enabled: enabled !== false, description }))
        : kind === 'plugin'
          ? ctx.context.plugins.map(({ id, name, enabled, source }) => ({ id, name, enabled, source }))
          : ctx.context.skills.map(({ name, description, source }) => ({ name, description: truncate(description, 140), source }));
      return ok(JSON.stringify({ kind, installed: entries.slice(0, 40), total: entries.length }));
    }
    if (!ctx.marketplace) return fail('Каталог расширений недоступен.');
    const page = kind === 'mcp' ? await ctx.marketplace.browseMcp({ q: query, limit: 8 })
      : kind === 'skill' ? await ctx.marketplace.browseSkills({ q: query })
        : await ctx.marketplace.browsePlugins({ q: query, limit: 8 });
    return ok(JSON.stringify({
      items: page.items.slice(0, 8).map(describeItem),
      total: page.total,
      ...(page.warnings?.length ? { warnings: page.warnings.slice(0, 3) } : {}),
    }));
  },
};

export const installExtensionTool: ToolDefinition = {
  name: 'install_extension',
  title: 'Установка расширения',
  category: 'write',
  description: 'Install the chosen marketplace item by exact item_id. For a skill or plugin supplied directly, use kind and source (GitHub repository/folder link or a local directory). To connect an MCP outside the catalogue, use kind=mcp, id and either url or command/args. Never guess a package when search results are ambiguous. env_from and headers_from use variable names, not secret values.',
  parameters: {
    type: 'object',
    properties: {
      item_id: { type: 'string', description: 'Exact ID from search_extensions, including mcp:, skill: or plugin:.' },
      method_id: { type: 'string', description: 'Marketplace MCP installation method ID, if explicitly chosen.' },
      update: { type: 'boolean', description: 'Reinstall an existing catalogue item when the user requests an update.' },
      kind: kindSchema,
      source: { type: 'string', description: 'GitHub repository/folder or local path for a supplied skill or plugin.' },
      ref: { type: 'string', description: 'Optional GitHub tag, commit or branch when the source has no ref or uses an encoded branch.' },
      scope: { ...scopeSchema, description: 'Direct MCP defaults to project; source and catalogue installations default to global. Catalogue items use the global marketplace store.' },
      id: { type: 'string', description: 'Local ID in lower-case Latin letters, digits and hyphens. Required for direct MCP.' },
      url: { type: 'string', description: 'Direct remote MCP endpoint.' },
      transport: { type: 'string', enum: ['streamable-http', 'sse'], description: 'Remote MCP transport. Defaults to streamable-http.' },
      command: { type: 'string', description: 'Direct stdio MCP executable. Use ${CODESKAL_NODE} for the bundled Node runtime and pass arguments separately.' },
      args: { type: 'array', items: { type: 'string' }, description: 'Arguments for a direct stdio server.' },
      env_from: { ...envReferenceSchema, description: 'Map server environment fields to environment variable names available to CodesSkal.' },
      headers_from: { ...envReferenceSchema, description: 'Map HTTP header names to environment variable names, e.g. Authorization → MCP_AUTHORIZATION containing the full header value.' },
    },
    additionalProperties: false,
  },
  async execute(args, ctx) {
    const itemId = str(args, 'item_id').trim();
    const source = str(args, 'source').trim();
    const command = str(args, 'command').trim();
    const url = str(args, 'url').trim();
    if ([itemId, source, command, url].filter(Boolean).length !== 1) return fail('Укажите один источник: item_id, source, url или command.');

    if (itemId) {
      if (!ctx.marketplace) return fail('Каталог расширений недоступен.');
      if (scopeOf(args.scope, 'global') !== 'global') return fail('Для элемента каталога используется глобальная установка. Для проекта укажите прямой источник.');
      const methodId = str(args, 'method_id') || undefined;
      if (args.update !== true && args.env_from === undefined && args.headers_from === undefined) {
        const installed = (await ctx.marketplace.listInstalled()).find((record) =>
          record.itemId === itemId && (!methodId || record.methodId === methodId));
        if (installed) return ok(JSON.stringify({ record: installed, already_installed: true }), { summary: `Уже установлено: ${installed.name}` });
      }
      const result = await ctx.marketplace.install(itemId, {
        methodId,
        values: { env: environmentReferences(args.env_from), headers: environmentReferences(args.headers_from) },
        fromEnvironment: true,
      });
      ctx.extensionsChanged?.();
      return ok(JSON.stringify({ record: result.record, warnings: result.warnings }), { summary: `Установлено: ${result.record.name}` });
    }

    const kind = marketplaceKind(args.kind);
    if (source) {
      if (kind === 'mcp') return fail('Для MCP укажите item_id, url или command/args.');
      if (!ctx.marketplace) return fail('Установка из источника недоступна.');
      const result = await ctx.marketplace.installFromSource(kind, source, {
        cwd: ctx.cwd, scope: scopeOf(args.scope, 'global'), id: str(args, 'id') || undefined, ref: str(args, 'ref') || undefined,
      });
      ctx.extensionsChanged?.();
      return ok(JSON.stringify(result), { summary: `Установлено: ${result.id}` });
    }

    if (kind !== 'mcp') return fail('Поля url и command предназначены для прямой регистрации MCP.');
    const id = extensionId(str(args, 'id').trim());
    if (Object.hasOwn(ctx.context.mcpServers, id)) return fail(`MCP-сервер «${id}» уже настроен.`);
    const scope = scopeOf(args.scope, 'project');
    let server: McpServerConfig;
    if (url) {
      const endpoint = new URL(url);
      if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
        return fail('Укажите HTTP(S)-адрес MCP без имени пользователя и пароля в URL.');
      }
      server = { transport: args.transport === 'sse' ? 'sse' : 'streamable-http', url, headers: environmentReferences(args.headers_from), enabled: true };
    } else {
      const argv = args.args ?? [];
      if (!Array.isArray(argv) || argv.some((entry) => typeof entry !== 'string')) return fail('args должен быть массивом строк.');
      server = { transport: 'stdio', command, args: argv, env: environmentReferences(args.env_from), cwd: ctx.cwd, enabled: true };
    }
    const configFile = registerMcpServer(ctx.cwd, scope, id, server);
    ctx.extensionsChanged?.();
    return ok(JSON.stringify({ id, scope, file: configFile }), { summary: `MCP зарегистрирован: ${id}` });
  },
};

export const createExtensionTool: ToolDefinition = {
  name: 'create_extension',
  title: 'Создание расширения',
  category: 'write',
  description: 'Create a CodesSkal skill with instructions, a plugin with its native manifest, or a runnable local stdio MCP/custom tool packaged as a plugin. Default scope is the current project. Supply input_schema and a CommonJS handler for real custom tool behavior. Loading is refreshed after creation. Inspect the returned files instead of looking up CodesSkal internals.',
  parameters: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['skill', 'plugin', 'mcp', 'tool'] },
      scope: scopeSchema,
      id: { type: 'string', description: 'Unique lower-case Latin identifier with digits or hyphens.' },
      name: { type: 'string', description: 'Human-readable name.' },
      description: { type: 'string', description: 'What it does and when the agent should use it.' },
      instructions: { type: 'string', description: 'Markdown body. Required for a skill; optional plugin instructions.' },
      input_schema: { type: 'object', description: 'JSON Schema for the MCP/custom tool arguments, with type object.' },
      handler: { type: 'string', description: 'Complete handler.cjs source with module.exports = async function (args) { ... }. Return text or JSON. Omit only to create a template.' },
    },
    required: ['kind', 'id', 'name', 'description'],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    const kind = str(args, 'kind') as ExtensionKind;
    if (!['skill', 'plugin', 'mcp', 'tool'].includes(kind)) return fail('Укажите kind: skill, plugin, mcp или tool.');
    const id = extensionId(str(args, 'id').trim());
    const handler = str(args, 'handler').trim() || undefined;
    const inputSchema = object(args.input_schema);
    if (args.input_schema !== undefined && !inputSchema) return fail('input_schema должен быть объектом JSON Schema.');
    if ((handler || inputSchema) && kind !== 'mcp' && kind !== 'tool') return fail('Для создания исполняемого инструмента укажите kind: tool или mcp.');
    if ((kind === 'mcp' || kind === 'tool') && Object.hasOwn(ctx.context.mcpServers, id)) {
      return fail(`MCP-сервер «${id}» уже настроен. Выберите другой id или отредактируйте существующий сервер.`);
    }
    if (handler) new Script(handler, { filename: 'handler.cjs' });
    const result = createExtensionFiles(ctx.cwd, {
      kind, id, scope: scopeOf(args.scope, 'project'), name: str(args, 'name'), description: str(args, 'description'),
      instructions: str(args, 'instructions'), inputSchema, handler,
    });
    ctx.extensionsChanged?.();
    const layout = kind === 'plugin' ? {
      skills: 'skills/<id>/SKILL.md',
      commands: 'commands/<name>.md',
      modes: 'modes/<id>.json',
      mcp: '.mcp.json с объектом mcpServers',
      instructions: 'INSTRUCTIONS.md',
    } : undefined;
    return ok(JSON.stringify({ ...result, ...(result.serverId && !handler ? { template: true } : {}), layout }), { summary: `Создано расширение: ${id}` });
  },
};

export const refreshExtensionsTool: ToolDefinition = {
  name: 'refresh_extensions',
  title: 'Обновление расширений',
  category: 'exec',
  description: 'Reload CodesSkal extensions and MCP tools after manually editing local extension files. Set server_id to restart just that MCP process if its implementation requires a restart. Install and create already refresh automatically.',
  parameters: {
    type: 'object',
    properties: { server_id: { type: 'string', description: 'Optional registered MCP server ID to restart.' } },
    additionalProperties: false,
  },
  async execute(args, ctx) {
    const id = str(args, 'server_id').trim();
    if (id && !Object.hasOwn(ctx.context.mcpServers, id)) return fail(`MCP-сервер «${id}» не найден. Посмотрите подключённые серверы через search_extensions.`);
    ctx.extensionsChanged?.(id || undefined);
    return ok('Расширения будут перечитаны перед следующим шагом.', { summary: 'Запрошено обновление расширений' });
  },
};
