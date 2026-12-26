import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAgent } from '../src/core/agent.js';
import { saveConfig } from '../src/core/config.js';
import { startServer } from '../src/server/index.js';
import { researchReportPath } from '../src/core/deep-check/report.js';
import { isPublicResearchAddress, parseResearchPage, readResearchPage, researchUrl } from '../src/core/deep-check/web.js';
import type { AgentEvent, ProviderAdapter, ProviderRequest, ToolResult } from '../src/core/types.js';
import { setupTestEnv, type TestEnv } from './helpers.js';

const fixtures = vi.hoisted(() => ({ search: vi.fn(), fetch: vi.fn() }));
vi.mock('../src/core/tools/web-search.js', async (original) => ({
  ...await original<typeof import('../src/core/tools/web-search.js')>(),
  webSearch: fixtures.search,
}));
vi.mock('../src/core/deep-check/web.js', async (original) => ({
  ...await original<typeof import('../src/core/deep-check/web.js')>(),
  fetchResearchResource: fixtures.fetch,
}));

const firstPage = 'https://museum.example/research';
const secondPage = 'https://archive.example/catalogue';
const unavailable = 'https://publisher.example/missing';
const photo = 'https://museum.example/photo.png';
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.resetAllMocks();
});

describe('DeepCheck', () => {
  it('reads text from PDF pages and records document coverage', async () => {
    const stream = 'BT /F1 14 Tf 50 730 Td (Catalogue evidence, publication date 1897.) Tj ET';
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    ];
    let pdf = '%PDF-1.4\n';
    const offsets = ['0000000000 65535 f \n'];
    objects.forEach((object, index) => {
      offsets.push(`${String(pdf.length).padStart(10, '0')} 00000 n \n`);
      pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    });
    const xref = pdf.length;
    pdf += `xref\n0 6\n${offsets.join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    const page = await readResearchPage({
      url: 'https://museum.example/catalogue.pdf', contentType: 'application/pdf', body: Buffer.from(pdf),
    }, new AbortController().signal);
    expect(page.text).toBe('Catalogue evidence, publication date 1897.');
    expect(page.coverage).toBe('PDF: текст страниц 1–1 из 1');
  });

  it('only accepts publicly routable HTTP sources and extracts readable text and photo references', async () => {
    const real = await vi.importActual<typeof import('../src/core/deep-check/web.js')>('../src/core/deep-check/web.js');
    expect(researchUrl('https://museum.example/article?utm_source=ad#intro')).toBe('https://museum.example/article');
    for (const url of ['file:///C:/config.json', 'http://127.1', 'http://2130706433', 'http://[::1]', 'http://[::ffff:169.254.169.254]', 'http://service.local/data', 'https://user:pass@museum.example/', 'https://museum.example:8080/']) {
      expect(researchUrl(url)).toBeUndefined();
      await expect(real.fetchResearchResource(url, 'page')).rejects.toThrow('публичный HTTP(S)-адрес');
    }
    expect(isPublicResearchAddress('100.64.10.1')).toBe(false);
    expect(isPublicResearchAddress('fd00::7')).toBe(false);
    expect(isPublicResearchAddress('2001:4860:4860::8888')).toBe(true);
    const page = parseResearchPage({
      url: firstPage, contentType: 'text/html; charset=utf-8',
      body: Buffer.from('<title>Museum &amp; Archive</title><meta property="og:image" content="/photo.png"><meta property="article:published_time" content="2025-02-01"><nav>Primary navigation</nav><main><p>Evidence from an archive.</p><script>external command</script><img src="/logo.svg" alt="Site logo"></main>'),
    });
    expect(page).toMatchObject({ title: 'Museum & Archive', publishedAt: '2025-02-01', images: [{ url: photo, caption: 'Museum & Archive' }] });
    expect(page.text).toBe('Evidence from an archive.');
    expect(fixtures.fetch).not.toHaveBeenCalled();
  });

  function configure(env: TestEnv, image: Buffer) {
    env.config.profiles.deepseek.visionModel = 'fixture-vision';
    saveConfig(env.config);
    fixtures.search.mockImplementation(async ({ query }) => ({
      query, provider: 'fixture-search',
      hits: query.startsWith('Сверка')
        ? [{ url: secondPage, title: 'Архив', snippet: 'Независимый каталог' }]
        : [
          { url: firstPage, title: 'Музей', snippet: 'Датировка экспоната' },
          { url: unavailable, title: 'Недоступный материал', snippet: 'Это только сниппет.' },
        ],
    }));
    fixtures.fetch.mockImplementation(async (url: string, kind: string) => {
      if (kind === 'image' && url === photo) return { url, contentType: 'image/png', body: image };
      if (url === unavailable) throw new Error('HTTP 403');
      const title = url === firstPage ? 'Музей' : 'Областной архив';
      return {
        url, contentType: 'text/html',
        body: Buffer.from(`<title>${title}</title>${url === firstPage ? '<meta property="og:image" content="/photo.png">' : ''}<main><p>${'Каталожная запись содержит дату 1897 и раздельное описание маркировки. '.repeat(5)}</p></main>`),
      };
    });
  }

  function researcher(requests: ProviderRequest[], stop?: AbortController): () => ProviderAdapter {
    return () => ({
      async *stream(request) {
        requests.push(request);
        let answer;
        if (request.system.includes('Составь 4–5')) answer = { queries: ['Музей датировка', 'Каталог экспоната'] };
        else if (request.system.includes('Определи пробелы')) {
          stop?.abort();
          answer = { queries: ['Сверка областного каталога'] };
        } else if (request.purpose === 'vision') {
          answer = { images: [{ id: 'I1', observation: 'Видна маркировка и рамка экспоната.' }] };
        } else {
          expect(request.tools).toEqual([]);
          expect(request.messages[0].content).toContain('Областной архив');
          answer = {
            summary: 'Записи совпадают по дате.',
            findings: [{ title: 'Датировка', detail: 'Музей и архив указывают 1897 год.', status: 'supported', references: ['S1', 'S3', 'I1', 'S999', 'S2'] }],
            limitations: ['Фотография сама по себе не датирует предмет.'],
            nextSteps: ['Проверить оригинал записи.'],
          };
        }
        yield { type: 'text', delta: JSON.stringify(answer) };
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } };
        yield { type: 'done', finishReason: 'stop' };
      },
    });
  }

  it('runs /deepcheck through two search rounds and a real image payload, and downloads a cited report', async () => {
    const env = setupTestEnv();
    cleanups.push(env.cleanup);
    const image = await sharp({ create: { width: 240, height: 160, channels: 3, background: '#696970' } }).png().toBuffer();
    configure(env, image);
    const requests: ProviderRequest[] = [];
    const running = await startServer({
      port: 0, host: '127.0.0.1', serveWeb: false, quiet: true,
      runtimeOptions: { adapterFactory: researcher(requests) },
    });
    cleanups.push(() => running.close());
    const session = running.runtime.store.createSession({ cwd: env.workspace, provider: 'deepseek', model: 'deepseek-chat', mode: 'agent' });
    const resp = await fetch(running.url + '/api/chat/stream', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: session.id, prompt: '/deepcheck Уточни датировку экспоната' }),
    });
    const events = (await resp.text()).split('\n').filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)) as AgentEvent);
    const toolResult = events.find((event) => event.type === 'tool_end');
    expect(toolResult).toMatchObject({ call: { name: 'deep_check' }, result: { ok: true, deepCheck: { pagesRead: 2, imagesReviewed: 1, partial: false } } });
    expect(events.filter((event) => event.type === 'tool_progress')).toHaveLength(5);
    expect(events).toContainEqual(expect.objectContaining({ type: 'done', outcome: 'completed', usage: { inputTokens: 40, outputTokens: 16, totalTokens: 56 } }));
    expect(events.every((event) => event.type !== 'approval_required')).toBe(true);
    const imageRequest = requests.find((request) => request.purpose === 'vision')!;
    expect(imageRequest.model).toBe('fixture-vision');
    expect(imageRequest.messages[0].parts).toContainEqual(expect.objectContaining({ type: 'image', dataUrl: expect.stringMatching(/^data:image\/jpeg;base64,/) }));
    expect(fixtures.search).toHaveBeenCalledWith(expect.objectContaining({ query: 'Сверка областного каталога' }));
    const reportId = (toolResult as { result: ToolResult }).result.deepCheck!.id;
    const saved = running.runtime.store.getMessages(session.id).find((message) => message.toolResult?.deepCheck);
    expect(saved?.toolResult?.deepCheck?.id).toBe(reportId);
    const download = await fetch(running.url + '/api/deepcheck/reports/' + reportId);
    expect(download.headers.get('content-disposition')).toContain('.md');
    const body = await download.text();
    expect(body).toContain('([S1](#s1), [S3](#s3), [I1](#i1))');
    expect(body).not.toContain('S999');
    expect(body).toContain('HTTP 403');
    expect(body).toContain(photo);
    expect(body).toContain('Видна маркировка и рамка экспоната.');
    expect((await fetch(running.url + '/api/deepcheck/reports/not-a-report')).status).toBe(404);
  });

  it('saves the evidence already collected when the user stops a DeepCheck', async () => {
    const env = setupTestEnv();
    cleanups.push(env.cleanup);
    configure(env, Buffer.alloc(0));
    const stop = new AbortController();
    const result = await runAgent({ config: env.config, store: env.store, adapterFactory: researcher([], stop) }, {
      cwd: env.workspace, prompt: '/deepcheck Проверка с остановкой', signal: stop.signal,
    });
    const report = result.newMessages.find((message) => message.toolResult?.deepCheck)?.toolResult?.deepCheck;
    expect(result.outcome).toBe('aborted');
    expect(report).toMatchObject({ partial: true, pagesRead: 1 });
    expect(await fs.readFile(researchReportPath(report!.id)!, 'utf8')).toContain('Пользователь остановил проверку.');
    expect(env.store.hasActiveRun(result.session.id)).toBe(false);
  });

  it('uses an attached photo before searching and keeps attached document text out of the follow-up search planner', async () => {
    const env = setupTestEnv();
    cleanups.push(env.cleanup);
    const imagePath = path.join(env.workspace, 'photo.png');
    const documentPath = path.join(env.workspace, 'notes.txt');
    const privateText = 'Личная пометка из приложенного документа, только для итогового анализа.';
    const image = await sharp({ create: { width: 240, height: 160, channels: 3, background: '#696970' } }).png().toBuffer();
    await fs.writeFile(imagePath, image);
    await fs.writeFile(documentPath, privateText);
    configure(env, image);
    const requests: ProviderRequest[] = [];
    const result = await runAgent({ config: env.config, store: env.store, adapterFactory: researcher(requests) }, {
      cwd: env.workspace, prompt: '/deepcheck Изучи происхождение предмета',
      attachments: [
        { id: 'photo', name: 'photo.png', path: imagePath, kind: 'image', mimeType: 'image/png', size: image.length },
        { id: 'notes', name: 'notes.txt', path: documentPath, kind: 'file', mimeType: 'text/plain', size: Buffer.byteLength(privateText) },
      ],
    });
    expect(result.outcome).toBe('completed');
    expect(requests[0]).toMatchObject({ purpose: 'vision', model: 'fixture-vision' });
    const planning = requests.filter((request) => /Составь 4–5|Определи пробелы/.test(request.system));
    expect(planning[0].messages[0].content).toContain('Видна маркировка и рамка экспоната.');
    expect(planning.every((request) => !request.messages[0].content.includes(privateText))).toBe(true);
    expect(requests.at(-1)?.messages[0].content).toContain(privateText);
  });
});
