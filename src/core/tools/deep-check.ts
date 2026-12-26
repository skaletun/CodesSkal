import { runDeepCheck } from '../deep-check/run.js';
import { researchReportPath } from '../deep-check/report.js';
import { fail, ok, type ToolDefinition } from './types.js';

export const deepCheckTool: ToolDefinition = {
  name: 'deep_check',
  title: 'DeepCheck',
  category: 'network',
  description: 'Conduct a multi-step investigation of a user’s question using public web searches, page reading, source verification and visual inspection of relevant photos and attached images. Saves a detailed downloadable Markdown report with citations. Use when the user requests DeepCheck or a documented deep investigation.',
  parameters: {
    type: 'object',
    properties: {
      topic: { type: 'string', description: 'Research question, including what should be ruled in or out and relevant dates.' },
      urls: { type: 'array', items: { type: 'string' }, description: 'Public links explicitly relevant to the question.' },
      image_urls: { type: 'array', items: { type: 'string' }, description: 'Public direct photo URLs to inspect.' },
      include_images: { type: 'boolean', description: 'Inspect relevant photos, true by default.' },
    },
    required: ['topic'],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    const topic = typeof args.topic === 'string' ? args.topic.trim() : '';
    if (!topic || topic.length > 6000) return fail('Укажите тему DeepCheck длиной до 6000 символов.');
    const list = (value: unknown) => Array.isArray(value) ? value.filter((url): url is string => typeof url === 'string' && url.length <= 2048).slice(0, 12) : [];
    const deepCheck = await runDeepCheck({
      topic, urls: list(args.urls), imageUrls: list(args.image_urls), includeImages: args.include_images !== false,
    }, ctx);
    const summary = deepCheck.partial ? 'Частичный отчёт DeepCheck сохранён' : 'Отчёт DeepCheck готов';
    const reportPath = researchReportPath(deepCheck.id)!;
    const output = `${summary}. Прочитано источников: ${deepCheck.pagesRead}. Рассмотрено изображений: ${deepCheck.imagesReviewed}.\nФайл отчёта: ${reportPath}`;
    return ok(output, { summary, deepCheck, metadata: { path: reportPath } });
  },
};
