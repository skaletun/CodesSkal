import type { ToolCall } from '../types.js';
import { safeJsonParse } from '../util.js';

export function decodeToolCall(id: string, name: string, raw: unknown, wrappedJson = false, incomplete = false): ToolCall {
  let value: unknown = raw === undefined ? {} : raw;
  if (typeof raw === 'string') {
    value = raw.trim() ? safeJsonParse(raw, null) : incomplete ? null : {};
    if (value === null && wrappedJson) {
      // Some local gateways wrap otherwise complete tool arguments in Markdown.
      const fenced = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/i.exec(raw);
      if (fenced) value = safeJsonParse(fenced[1], null);
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return { id, name, arguments: value as Record<string, unknown> };
  }
  return { id, name, arguments: {}, argumentError: true };
}
