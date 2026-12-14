import type { Options as RemarkGfmOptions } from 'remark-gfm';

/**
 * Shared remark-gfm options across Markdown rendering and text projection.
 *
 * Disabling single-tilde strikethrough prevents CJK numeric ranges such as
 * `600~900` and `3,000~4,000` in the same paragraph from pairing into `<del>`
 * spans and breaking surrounding emphasis, while keeping standard `~~...~~`
 * strikethrough intact.
 */
export const MARKDOWN_GFM_OPTIONS = {
  singleTilde: false,
} as const satisfies RemarkGfmOptions;
