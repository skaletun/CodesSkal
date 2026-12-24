// Lazy, slim syntax highlighter: highlight.js core plus only the grammars CodesSkal actually shows.
// This module is loaded on demand by the first code block instead of shipping every language in the main bundle.

type Hljs = typeof import('highlight.js/lib/core').default;

let loader: Promise<Hljs> | null = null;

async function loadHighlighter(): Promise<Hljs> {
  if (!loader) {
    loader = (async () => {
      const [{ default: hljs }, js, ts, json, xml, css, bash, python, markdown, yaml, sql, rust, go, java, cpp, csharp, powershell, diff] = await Promise.all([
        import('highlight.js/lib/core'),
        import('highlight.js/lib/languages/javascript'),
        import('highlight.js/lib/languages/typescript'),
        import('highlight.js/lib/languages/json'),
        import('highlight.js/lib/languages/xml'),
        import('highlight.js/lib/languages/css'),
        import('highlight.js/lib/languages/bash'),
        import('highlight.js/lib/languages/python'),
        import('highlight.js/lib/languages/markdown'),
        import('highlight.js/lib/languages/yaml'),
        import('highlight.js/lib/languages/sql'),
        import('highlight.js/lib/languages/rust'),
        import('highlight.js/lib/languages/go'),
        import('highlight.js/lib/languages/java'),
        import('highlight.js/lib/languages/cpp'),
        import('highlight.js/lib/languages/csharp'),
        import('highlight.js/lib/languages/powershell'),
        import('highlight.js/lib/languages/diff'),
      ]);
      hljs.registerLanguage('javascript', js.default);
      hljs.registerLanguage('typescript', ts.default);
      hljs.registerLanguage('json', json.default);
      hljs.registerLanguage('xml', xml.default);
      hljs.registerLanguage('css', css.default);
      hljs.registerLanguage('bash', bash.default);
      hljs.registerLanguage('python', python.default);
      hljs.registerLanguage('markdown', markdown.default);
      hljs.registerLanguage('yaml', yaml.default);
      hljs.registerLanguage('sql', sql.default);
      hljs.registerLanguage('rust', rust.default);
      hljs.registerLanguage('go', go.default);
      hljs.registerLanguage('java', java.default);
      hljs.registerLanguage('cpp', cpp.default);
      hljs.registerLanguage('csharp', csharp.default);
      hljs.registerLanguage('powershell', powershell.default);
      hljs.registerLanguage('diff', diff.default);
      hljs.registerAliases(['js', 'jsx', 'mjs', 'cjs'], { languageName: 'javascript' });
      hljs.registerAliases(['ts', 'tsx'], { languageName: 'typescript' });
      hljs.registerAliases(['html', 'svg', 'vue'], { languageName: 'xml' });
      hljs.registerAliases(['sh', 'zsh', 'shell', 'console'], { languageName: 'bash' });
      hljs.registerAliases(['py'], { languageName: 'python' });
      hljs.registerAliases(['md'], { languageName: 'markdown' });
      hljs.registerAliases(['yml'], { languageName: 'yaml' });
      hljs.registerAliases(['rs'], { languageName: 'rust' });
      hljs.registerAliases(['cs'], { languageName: 'csharp' });
      hljs.registerAliases(['ps1', 'ps'], { languageName: 'powershell' });
      hljs.registerAliases(['patch'], { languageName: 'diff' });
      return hljs;
    })();
  }
  return loader;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export async function highlightCode(code: string, language: string): Promise<string> {
  const lang = language.toLowerCase();
  if (!code || !lang || lang === 'text' || lang === 'txt' || lang === 'plaintext') return escapeHtml(code);
  try {
    const hljs = await loadHighlighter();
    const resolved = hljs.getLanguage(lang) ? lang : undefined;
    if (!resolved) return escapeHtml(code);
    return hljs.highlight(code, { language: resolved, ignoreIllegals: true }).value;
  } catch {
    return escapeHtml(code);
  }
}
