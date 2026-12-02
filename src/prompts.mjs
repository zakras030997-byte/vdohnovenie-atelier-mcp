import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const read = (file) => readFileSync(new URL('./prompts/' + file, import.meta.url), 'utf8').trim();
const version = (value) => createHash('sha256').update(value).digest('hex').slice(0, 12);

export const voice = read('atelier-voice.md');
export const writingInstructions = voice + '\n\n' + read('write-post.md');
export const trendInstructions = read('scan-trends.md');
const scheduledWorkflow = read('scheduled-workflow.md');
export const scheduledWritingInstructions = writingInstructions + '\n\nТекущий этап: подготовка черновика.\n' + scheduledWorkflow;
export const scheduledTrendInstructions = trendInstructions + '\n\nТекущий этап: исследование.\n' + scheduledWorkflow;
export const promptVersions = Object.freeze({
  writing: version(writingInstructions),
  trends: version(trendInstructions),
  scheduledWriting: version(scheduledWritingInstructions),
  scheduledTrends: version(scheduledTrendInstructions),
});
