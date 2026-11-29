import { z } from 'zod';
import type { RichCardBlock } from '@/stores/chat-types';

const displayMetadata = z.object({
  receiverDisplayName: z.string().trim().optional(),
  receiverCatId: z.string().trim().optional(),
  coverageSummary: z.string().optional(),
  coverageDetails: z.string().optional(),
  contextDisplay: z
    .object({
      threadId: z.string(),
      handoff: z.object({ from: z.string(), time: z.string(), excerpt: z.string(), warning: z.boolean() }).optional(),
      inputs: z
        .array(
          z.object({
            fromMessageId: z.string(),
            from: z.string(),
            time: z.string(),
            sourceThreadId: z.string().optional(),
            sourceMessageId: z.string().optional(),
          }),
        )
        .optional(),
      sources: z.array(z.object({ type: z.string(), label: z.string(), ref: z.string() })),
      coverage: z.string(),
      detailsMarkdown: z.string(),
    })
    .optional(),
});

export function contextBriefingView(block: RichCardBlock) {
  const fields = block.fields ?? [];
  const parsed = displayMetadata.safeParse(block.meta);
  const metadata = parsed.success ? parsed.data : {};
  const receiver = metadata.receiverDisplayName || metadata.receiverCatId;
  const display = metadata.contextDisplay;
  const handoff = display?.handoff;
  const inputs = display?.inputs;
  const inputSummary = inputs?.length
    ? `来自${[...new Set(inputs.map((input) => input.from))].join('、')}的 ${inputs.length} 条输入`
    : '';
  const source = display?.sources[0];
  const oldSource = fields.find((field) => field.label === '真相源')?.value;
  const excerpt = handoff?.excerpt.trim() ?? '';
  const sentence = excerpt.match(/^[^\n。！？]+[。！？]?/u)?.[0] ?? '';
  const readableExcerpt = sentence && !/(?:cat_cafe_|thread_owned_|threadId\s*[=:])/u.test(sentence);
  const sourceSummary = display ? source?.label : oldSource && !oldSource.startsWith('未定位') ? oldSource : '';
  const summary = inputSummary
    ? `${inputSummary}${sourceSummary ? `；依据：${sourceSummary}` : ''}`
    : readableExcerpt
      ? `${sentence.slice(0, 120)}${sentence.length > 120 ? '…' : ''}`
      : sourceSummary
        ? `依据：${sourceSummary}`
        : '未记录可用摘要；真相源尚未关联。';
  const coverage = display ? display.coverage : metadata.coverageSummary;
  const warning = handoff?.warning || fields.some((field) => field.label === '传球' && field.value.includes('⚠'));
  const navigation = fields.filter((field) => field.label === '传球' || field.label === '真相源');
  const diagnostics = fields.filter(
    (field) =>
      field.label !== '传球' &&
      field.label !== '真相源' &&
      !(inputs !== undefined && (field.label === '本轮输入来源' || field.label === '工作材料')),
  );

  return {
    receiver,
    display,
    handoff,
    inputs,
    excerpt,
    summary,
    coverage,
    warning,
    navigation,
    diagnostics,
    coverageDetails: metadata.coverageDetails,
    title: block.title,
    bodyMarkdown: block.bodyMarkdown,
    explainDiagnostics: fields.some((field) => field.label === '上下文' || field.label === '呈现'),
  };
}
