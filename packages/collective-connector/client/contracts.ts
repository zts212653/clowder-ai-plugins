import type { z } from 'zod';
import type { richBlockSchema } from '../src/business/contracts/schemas/rich-block.schema.js';
export * from '../src/business/contracts/index.js';
export { resolveSharedMarkdownSelection } from './shared-markdown-selection.js';

type RichBlock = z.infer<typeof richBlockSchema>;
export type RichCardBlock = Extract<RichBlock, { kind: 'card' }>;
export type RichHtmlWidgetBlock = Extract<RichBlock, { kind: 'html_widget' }>;
export type RichInteractiveBlock = Extract<RichBlock, { kind: 'interactive' }>;
