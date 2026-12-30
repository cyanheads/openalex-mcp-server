/**
 * @fileoverview The works view inputs — `corpus`, `include_pulled`, `include_parts` — of the tools
 * that list works (`openalex_search_entities`, `openalex_analyze_trends`,
 * `openalex_get_citation_graph`): their names and echo renderings, the works-only refusal, and the
 * service's `WorksView`.
 * @module mcp-server/tools/works-view-input
 */

import type { Corpus, WorksView } from '@/services/openalex/types.js';

/** The works view inputs as a tool's parsed input carries them. */
export interface WorksViewInput {
  corpus?: Corpus | undefined;
  include_parts?: boolean | undefined;
  include_pulled?: boolean | undefined;
}

/**
 * The works view inputs a call set, in input order, each with its echo rendering. A `false` is
 * set: OpenAlex reads it, so the echo shows it and a works-only check refuses it.
 */
export function worksViewParts(input: WorksViewInput): { name: string; rendered: string }[] {
  const parts: { name: string; rendered: string }[] = [];
  if (input.corpus !== undefined) {
    parts.push({ name: 'corpus', rendered: `corpus=${input.corpus}` });
  }
  if (input.include_pulled !== undefined) {
    parts.push({ name: 'include_pulled', rendered: `include_pulled=${input.include_pulled}` });
  }
  if (input.include_parts !== undefined) {
    parts.push({ name: 'include_parts', rendered: `include_parts=${input.include_parts}` });
  }
  return parts;
}

/**
 * The `works_only_input` failure for a call on `entityType`, or undefined when there is none.
 * Only works have an expansion corpus, pulled works, or components, so every other entity type
 * answers a set works view input with an HTTP 400 and the call fails before any request. `scope`
 * names what the inputs apply to in the tool's own words ("works", "works lists"), and
 * `otherInputs` the inputs of the tool's own that the call set and only works take.
 */
export function worksOnlyFailure(
  entityType: string,
  input: WorksViewInput,
  scope: string,
  otherInputs: readonly string[] = [],
): { message: string; data: { entityType: string; inputs: string[] } } | undefined {
  if (entityType === 'works') return;
  const inputs = [...worksViewParts(input).map((part) => part.name), ...otherInputs];
  if (inputs.length === 0) return;
  const named = inputs.map((name) => `\`${name}\``).join(', ');
  return {
    message: `${named} ${inputs.length === 1 ? 'applies' : 'apply'} to ${scope} only — entity_type is "${entityType}".`,
    data: { entityType, inputs },
  };
}

/** The service's `WorksView` from a tool's input. */
export function worksView(input: WorksViewInput): WorksView {
  return {
    corpus: input.corpus,
    includePulled: input.include_pulled,
    includeParts: input.include_parts,
  };
}
