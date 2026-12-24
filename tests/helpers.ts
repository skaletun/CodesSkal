import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultConfig, saveConfig } from '../src/core/config.js';
import { CodesSkalStore } from '../src/core/store.js';
import type { AppConfig } from '../src/core/types.js';

export interface TestEnv {
  root: string;
  home: string;
  workspace: string;
  store: CodesSkalStore;
  config: AppConfig;
  cleanup(): void;
}

export function setupTestEnv(configure?: (config: AppConfig) => void, prefix = 'codeskal-test-'): TestEnv {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  process.env.CODESKAL_HOME = home;
  // Keep DSH/Cordis plugin discovery isolated from the host machine's real ~/.dsh profile.
  process.env.DSH_HOME = path.join(root, '.dsh');
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.CODESKAL_API_KEY;
  delete process.env.DEEPSEEK_BASE_URL;
  delete process.env.OPENAI_BASE_URL;
  delete process.env.OPENROUTER_BASE_URL;
  delete process.env.OLLAMA_BASE_URL;
  const config = defaultConfig();
  // Keep unit tests deterministic/offline by default; local Whisper is opted into explicitly in its own test.
  config.media.stt.engine = 'remote';
  configure?.(config);
  saveConfig(config);
  const store = new CodesSkalStore();
  return {
    root,
    home,
    workspace,
    store,
    config,
    cleanup() {
      store.close();
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        // Windows may briefly lock the SQLite WAL files.
      }
    },
  };
}

export function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}
