/**
 * @fileoverview Test helpers that read what a tool call returned: its `content[]` text, the
 * request query string the mocked `fetch` saw, and the quote block a notice renders in.
 * @module tests/helpers/tool-result
 */

/** The `content[]` text blocks of a tool result, joined by newlines. */
export function textOf(result: { content?: { type: string; text?: string }[] }): string {
  return (result.content ?? []).map((block) => block.text ?? '').join('\n');
}

/** A request's query string without the credentials the config may have added. */
export function queryOf(url: URL | undefined): string {
  const params = new URLSearchParams(url?.search);
  params.delete('api_key');
  params.delete('mailto');
  return params.toString();
}

/**
 * The `>` quote lines of a rendered text, as the Markdown they are and as the text they quote
 * with the `>` markers stripped.
 */
export function quotedNotice(text: string): { markdown: string; quoted: string } {
  const lines = text.split('\n').filter((line) => line.startsWith('>'));
  return {
    markdown: lines.join('\n'),
    quoted: lines.map((line) => line.replace(/^> ?/, '')).join('\n'),
  };
}
