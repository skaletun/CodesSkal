import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { artifactsDir } from '../config.js';
import type { DeepCheckReport } from '../types.js';

export interface ResearchSource {
  id: string;
  url?: string;
  title: string;
  status: 'read' | 'snippet' | 'unavailable';
  text: string;
  publishedAt?: string;
  coverage?: string;
  error?: string;
}

export interface ResearchPhoto {
  id: string;
  caption: string;
  sourceId?: string;
  url?: string;
  observation?: string;
  error?: string;
}

export interface ResearchFinding {
  title: string;
  detail: string;
  status: 'supported' | 'mixed' | 'uncertain';
  references: string[];
}

export interface ResearchReportData {
  topic: string;
  startedAt: string;
  searches: Array<{ query: string; provider?: string; hits: number }>;
  sources: ResearchSource[];
  photos: ResearchPhoto[];
  findings: ResearchFinding[];
  summary: string;
  limitations: string[];
  nextSteps: string[];
  partial: boolean;
}

const markdown = (text: string) => text.replace(/\s+/g, ' ').trim().replace(/[\\`*_{}\[\]<>#!|]/g, '\\$&');
const link = (text: string, url: string) => `[${markdown(text)}](<${url.replace(/[<>\s]/g, encodeURIComponent)}>)`;
const states = { read: 'прочитан', snippet: 'только сниппет поиска', unavailable: 'не прочитан' };
const verdicts = { supported: 'Подтверждается прочитанными источниками', mixed: 'Данные расходятся', uncertain: 'Требует подтверждения' };

export function renderResearchReport(data: ResearchReportData): string {
  const lines = [
    '# DeepCheck', '', `**Тема**  ${markdown(data.topic)}`, '',
    `**Дата проверки**  ${data.startedAt}`,
    `**Статус**  ${data.partial ? 'Частичный отчёт' : 'Исследование завершено'}`, '',
    '## Краткий вывод', '', markdown(data.summary), '',
    '## Результаты и сверка источников', '',
  ];
  const readIds = new Set(data.sources.filter((source) => source.status === 'read').map((source) => source.id));
  const photoIds = new Set(data.photos.filter((photo) => photo.observation).map((photo) => photo.id));
  if (!data.findings.length) lines.push('Проверенных выводов пока нет. Ниже сохранены материалы и ограничения проверки.', '');
  data.findings.forEach((finding, i) => {
    const references = [...new Set(finding.references)].filter((id) => readIds.has(id) || photoIds.has(id));
    const status = references.length ? finding.status : 'uncertain';
    const links = references.map((id) => `[${id}](#${id.toLowerCase()})`).join(', ');
    lines.push(`### ${i + 1}. ${markdown(finding.title)}`, '', `**${verdicts[status]}.** ${markdown(finding.detail)}${links ? ` (${links})` : ''}`, '');
  });
  lines.push('## Фото и иллюстрации', '');
  if (!data.photos.length) lines.push('Изображения для просмотра не были найдены или не запрашивались.', '');
  for (const photo of data.photos) {
    const origin = photo.sourceId ? ` · [страница ${photo.sourceId}](#${photo.sourceId.toLowerCase()})` : '';
    const title = photo.url ? link(photo.caption, photo.url) : markdown(photo.caption);
    lines.push(`<a id="${photo.id.toLowerCase()}"></a>`, `- **[${photo.id}]** ${title}${origin}`);
    lines.push(`  ${photo.observation ? `Наблюдение по изображению: ${markdown(photo.observation)}` : `Изображение не проанализировано: ${markdown(photo.error || 'модель не вернула наблюдение')}`}`);
  }
  lines.push('', '## Источники', '');
  if (!data.sources.length) lines.push('Доступные источники не найдены.', '');
  for (const source of data.sources) {
    const title = source.url ? link(source.title, source.url) : `${markdown(source.title)} · вложение`;
    lines.push(`<a id="${source.id.toLowerCase()}"></a>`,
      `- **[${source.id}]** ${title} · ${states[source.status]}${source.publishedAt ? ` · ${markdown(source.publishedAt)}` : ''}${source.coverage ? ` · ${markdown(source.coverage)}` : ''}${source.error ? ` · ${markdown(source.error)}` : ''}`);
  }
  lines.push('', '## Как проводилась проверка', '');
  const read = data.sources.filter((source) => source.status === 'read');
  const domains = new Set(read.flatMap((source) => source.url ? [new URL(source.url).hostname.replace(/^www\./, '')] : []));
  lines.push(`Веб-запросов: **${data.searches.length}**. Прочитано источников: **${read.length}**. Доменов среди прочитанных веб-страниц: **${domains.size}**. Изображений рассмотрено: **${photoIds.size}**.`, '');
  for (const search of data.searches) {
    lines.push(`- ${markdown(search.query)} · ${search.provider ? markdown(search.provider) : 'поиск недоступен'} · результатов: ${search.hits}`);
  }
  lines.push('', '## Ограничения и следующие проверки', '');
  for (const item of [...data.limitations, ...data.nextSteps]) if (item.trim()) lines.push(`- ${markdown(item)}`);
  if (!data.limitations.length && !data.nextSteps.length) lines.push('Дополнительные ограничения по результатам проверки не выявлены.');
  return lines.join('\n') + '\n';
}

export function researchReportPath(id: string): string | undefined {
  if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(id)) return;
  return path.join(artifactsDir(), 'deepcheck', id, 'report.md');
}

export async function saveResearchReport(data: ResearchReportData): Promise<DeepCheckReport> {
  const id = randomUUID();
  const file = researchReportPath(id)!;
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const pending = path.join(path.dirname(file), 'report.tmp');
  try {
    await fs.writeFile(pending, renderResearchReport(data), { flag: 'wx', mode: 0o600 });
    await fs.rename(pending, file);
  } finally {
    await fs.rm(pending, { force: true }).catch(() => undefined);
  }
  return {
    id,
    title: data.topic.replace(/\s+/g, ' ').slice(0, 170),
    pagesRead: data.sources.filter((source) => source.status === 'read').length,
    imagesReviewed: data.photos.filter((photo) => photo.observation).length,
    partial: data.partial,
  };
}
