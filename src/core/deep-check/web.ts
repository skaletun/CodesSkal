import { lookup } from 'node:dns/promises';
import { request as requestHttp, type IncomingMessage } from 'node:http';
import { request as requestHttps } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { parse, type DefaultTreeAdapterTypes as Tree } from 'parse5';

const blocked = new BlockList();
for (const [network, mask] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(network, mask);
for (const [network, mask] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  blocked.addSubnet(network, mask, 'ipv6');
}
const publicV6 = new BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6');

export function isPublicResearchAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address);
  return family === 6 && publicV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

export function researchUrl(raw: string, base?: string): string | undefined {
  const url = URL.parse(raw, base);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return;
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIP(host) ? !isPublicResearchAddress(host) : !host.includes('.') || /\.(?:localhost|local|internal|onion)$/i.test(host)) return;
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) {
    if (/^(?:utm_.+|fbclid|gclid|msclkid)$/i.test(key)) url.searchParams.delete(key);
  }
  return url.href;
}

async function lookupPublic(host: string, signal: AbortSignal): Promise<{ address: string; family: number }> {
  signal.throwIfAborted();
  const literal = isIP(host);
  if (literal && isPublicResearchAddress(host)) return { address: host, family: literal };
  const records = await new Promise<Awaited<ReturnType<typeof lookup>>[]>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void lookup(host, { all: true, order: 'ipv4first' }).then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
  const address = records.find((record) => isPublicResearchAddress(record.address));
  if (!address) throw new Error('URL не указывает на публичный адрес.');
  return address;
}

export interface ResearchResponse {
  url: string;
  contentType: string;
  body: Buffer;
}

export async function fetchResearchResource(raw: string, kind: 'page' | 'image', signal?: AbortSignal): Promise<ResearchResponse> {
  const timeout = AbortSignal.timeout(15_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let url = researchUrl(raw);
  for (let hop = 0; hop <= 4 && url; hop++) {
    const target = new URL(url);
    const address = await lookupPublic(target.hostname.replace(/^\[|\]$/g, ''), requestSignal);
    const send = target.protocol === 'https:' ? requestHttps : requestHttp;
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      // Pin the checked DNS record so redirects and a subsequent resolution cannot change the destination.
      const request = send(target, {
        signal: requestSignal,
        agent: false,
        family: address.family,
        lookup: (_host, _options, callback) => callback(null, address.address, address.family),
        headers: {
          accept: kind === 'image' ? 'image/*' : 'text/html,application/xhtml+xml,text/plain,application/json,application/pdf',
          'accept-encoding': 'identity',
          'user-agent': 'Mozilla/5.0 (compatible; CodesSkal DeepCheck/1.0; +local)',
        },
      }, resolve);
      request.once('error', reject);
      request.end();
    });
    const status = response.statusCode ?? 0;
    const contentType = response.headers['content-type'] ?? '';
    const limit = (kind === 'image' ? 10 : /^application\/pdf\b/i.test(contentType) || /\.pdf$/i.test(target.pathname) ? 8 : 2) * 1024 * 1024;
    if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
      response.destroy();
      url = researchUrl(response.headers.location, target.href);
      continue;
    }
    if (status < 200 || status >= 300 || Number(response.headers['content-length']) > limit) {
      response.destroy();
      throw new Error(status >= 200 && status < 300 ? 'Ресурс превышает предел размера.' : `HTTP ${status}`);
    }
    const encoding = response.headers['content-encoding'];
    const decoder = encoding === 'gzip' ? createGunzip() : encoding === 'br' ? createBrotliDecompress() : encoding === 'deflate' ? createInflate() : undefined;
    const chunks: Buffer[] = [];
    let size = 0;
    // Piping does not forward errors from the input to the decoder.
    if (decoder) response.once('error', (error) => decoder.destroy(error));
    try {
      for await (const chunk of decoder ? response.pipe(decoder) : response) {
        requestSignal.throwIfAborted();
        size += chunk.length;
        if (size > limit) throw new Error('Ресурс превышает предел размера.');
        chunks.push(chunk);
      }
    } finally {
      response.destroy();
      decoder?.destroy();
    }
    return { url: target.href, contentType, body: Buffer.concat(chunks, size) };
  }
  throw new Error('Нужен публичный HTTP(S)-адрес. Переадресации также должны оставаться публичными.');
}

export interface ResearchPage {
  url: string;
  title: string;
  text: string;
  publishedAt?: string;
  coverage?: string;
  images: Array<{ url: string; caption: string }>;
}

const excluded = new Set(['script', 'style', 'template', 'svg', 'iframe', 'nav', 'aside', 'footer', 'form', 'button']);
const breaks = new Set(['p', 'div', 'section', 'li', 'br', 'tr', 'blockquote', 'figcaption', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
function elements(root: Tree.Node): Tree.Element[] {
  const entries: Tree.Element[] = [];
  const pending = [root];
  while (pending.length) {
    const node = pending.pop()!;
    if ('tagName' in node) {
      if (excluded.has(node.tagName) || attribute(node, 'hidden') !== undefined || attribute(node, 'aria-hidden') === 'true') continue;
      entries.push(node);
    }
    if ('childNodes' in node) for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]);
  }
  return entries;
}
function attribute(element: Tree.Element, name: string): string | undefined {
  return element.attrs.find((attribute) => attribute.name === name)?.value;
}
function textContent(node: Tree.Node, depth = 0): string {
  if (depth > 90) return '';
  if ('value' in node && node.nodeName === '#text') return node.value;
  if ('tagName' in node && (excluded.has(node.tagName) || attribute(node, 'hidden') !== undefined || attribute(node, 'aria-hidden') === 'true')) return '';
  if (!('childNodes' in node)) return '';
  const text = node.childNodes.map((child) => textContent(child, depth + 1)).join('');
  return 'tagName' in node && breaks.has(node.tagName) ? `\n${text}\n` : text;
}
const compactText = (text: string) => text.replace(/[^\S\n]+/g, ' ').replace(/ *\n[\s\n]*/g, '\n').trim();

export function parseResearchPage(response: ResearchResponse): ResearchPage {
  const plainType = response.contentType.split(';', 1)[0].trim().toLowerCase();
  const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(response.contentType)?.[1];
  let decoder: TextDecoder;
  try { decoder = new TextDecoder(charset || 'utf-8'); } catch { decoder = new TextDecoder(); }
  const body = decoder.decode(response.body);
  const page: ResearchPage = { url: response.url, title: new URL(response.url).hostname, text: '', images: [] };
  if (!['text/html', 'application/xhtml+xml'].includes(plainType) && !(plainType === '' && /<html|<!doctype html/i.test(body.slice(0, 2048)))) {
    if (!plainType.startsWith('text/') && !['application/json', ''].includes(plainType)) throw new Error(`Формат источника не поддерживается: ${plainType}.`);
    page.text = compactText(body).slice(0, 18_000);
    return page;
  }
  const document = parse(body, { scriptingEnabled: false });
  const nodes = elements(document);
  const meta = new Map<string, string>();
  for (const node of nodes) {
    if (node.tagName !== 'meta') continue;
    const key = attribute(node, 'property') || attribute(node, 'name') || attribute(node, 'itemprop');
    const value = attribute(node, 'content');
    if (key && value && !meta.has(key.toLowerCase())) meta.set(key.toLowerCase(), value);
  }
  const main = nodes.find((node) => node.tagName === 'main' || attribute(node, 'role') === 'main');
  const article = elements(main ?? document).filter((node) => node.tagName === 'article').slice(0, 12)
    .map((node) => ({ node, text: compactText(textContent(node)) })).sort((a, b) => b.text.length - a.text.length)[0];
  const region = article && article.text.length > 450 ? article.node : main ?? nodes.find((node) => node.tagName === 'body') ?? document;
  const title = nodes.find((node) => node.tagName === 'title');
  page.title = compactText(meta.get('og:title') || (title ? textContent(title) : '') || page.title).slice(0, 180);
  page.text = compactText(textContent(region)).slice(0, 18_000);
  const date = meta.get('article:published_time') || meta.get('datepublished') || meta.get('date');
  if (date && Number.isFinite(Date.parse(date))) page.publishedAt = date.slice(0, 35);
  const addImage = (raw: string | undefined, caption: string) => {
    const url = raw && researchUrl(raw, page.url);
    if (url && !page.images.some((image) => image.url === url) && page.images.length < 6) {
      page.images.push({ url, caption: compactText(caption).slice(0, 200) });
    }
  };
  addImage(meta.get('og:image:secure_url') || meta.get('og:image') || meta.get('twitter:image'), meta.get('og:image:alt') || page.title);
  for (const node of elements(region)) {
    if (node.tagName !== 'img') continue;
    const alt = attribute(node, 'alt') || '';
    const width = Number(attribute(node, 'width') || 0);
    const height = Number(attribute(node, 'height') || 0);
    if ((width > 0 && width < 128) || (height > 0 && height < 90) || /logo|avatar|icon|pixel|логотип|аватар/i.test(alt)) continue;
    const src = attribute(node, 'data-src') || attribute(node, 'src');
    const srcset = attribute(node, 'data-srcset') || attribute(node, 'srcset');
    const candidate = srcset?.split(',').map((entry) => entry.trim().split(/\s+/)[0]).find((entry) => entry && researchUrl(entry, page.url));
    addImage(src && researchUrl(src, page.url) ? src : candidate, alt);
  }
  return page;
}

export async function readResearchPage(response: ResearchResponse, signal: AbortSignal): Promise<ResearchPage> {
  if (!/^application\/pdf\b/i.test(response.contentType) && response.body.subarray(0, 5).toString('ascii') !== '%PDF-') {
    return parseResearchPage(response);
  }
  const { getResolvedPDFJS, extractText } = await import('unpdf');
  const pdfjs = await getResolvedPDFJS();
  signal.throwIfAborted();
  const task = pdfjs.getDocument({
    data: Uint8Array.from(response.body),
    useSystemFonts: true, disableFontFace: true, useWorkerFetch: false, useWasm: false, maxImageSize: 16_000_000,
  });
  const stop = () => { void task.destroy().catch(() => undefined); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    const document = await task.promise;
    const pageCount = Math.min(document.numPages, 16);
    const { text } = await extractText(document, { mergePages: true, pages: Array.from({ length: pageCount }, (_, index) => index + 1) });
    signal.throwIfAborted();
    const address = new URL(response.url);
    return {
      url: response.url,
      title: address.pathname.split('/').pop() || address.hostname,
      text: compactText(text).slice(0, 18_000),
      images: [],
      coverage: `PDF: текст страниц 1–${pageCount} из ${document.numPages}`,
    };
  } finally {
    signal.removeEventListener('abort', stop);
    await task.destroy().catch(() => undefined);
  }
}
