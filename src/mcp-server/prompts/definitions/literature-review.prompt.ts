/**
 * @fileoverview Prompt template for guided systematic literature review using OpenAlex tools.
 * @module mcp-server/prompts/definitions/literature-review.prompt
 */

import { prompt, z } from '@cyanheads/mcp-ts-core';
import { optionalEnum, unwrapOptionalPromptEnum } from '@/mcp-server/tools/optional-enum.js';

export const literatureReviewPrompt = prompt('openalex_literature_review', {
  description:
    'Guides a systematic literature search: formulate query, search, filter, analyze citation network, synthesize findings.',
  sourceUrl:
    'https://github.com/cyanheads/openalex-mcp-server/blob/main/src/mcp-server/prompts/definitions/literature-review.prompt.ts',
  args: z.object({
    topic: z
      .string()
      .describe(
        'Research topic or question to review (e.g., "CRISPR off-target effects in human cell lines").',
      ),
    scope: optionalEnum(['narrow', 'broad']).describe(
      '"narrow": focused on specific question. "broad": survey of the field. Defaults to "narrow" if omitted.',
    ),
  }),
  generate: (args) => {
    const scope =
      unwrapOptionalPromptEnum(args.scope, 'openalex_literature_review', 'scope') ?? 'narrow';
    return [
      {
        role: 'user',
        content: {
          type: 'text',
          text: `Conduct a systematic literature review on: "${args.topic}"

Scope: ${scope}

Follow this workflow using the OpenAlex tools:

1. **Resolve entities** — Use openalex_resolve_name to identify key authors, institutions, or topics related to "${args.topic}". Collect their OpenAlex IDs.

2. **Search literature** — Use openalex_search_entities to find relevant works.${
            scope === 'narrow'
              ? `
   - Use exact search mode with specific phrases
   - Filter tightly by resolved topic IDs
   - Focus on a single topic cluster`
              : `
   - Try keyword search for the topic
   - Use semantic search for conceptually related work across subfields
   - Search with multiple related topic IDs to capture adjacent areas`
          }
   Use select to keep payloads manageable.

3. **Identify key papers** — Re-run the step 2 search with sort: "-cited_by_count" to surface landmark works, keeping the topical filters in place: an explicit sort replaces relevance ranking, so without them you get the most-cited works in the catalog rather than in "${args.topic}". Then call openalex_search_entities with id and a select naming the fields you need (e.g. ["abstract", "author_list", "primary_location"]) for the most important ones — an id lookup on its own returns the curated default projection. author_list gives each author's name, ID, and ORCID; select authorships instead when you need affiliations, at several times the size. The lookup returns author_list whole, which runs to thousands of entries on a large collaboration; to read it in parts, page it with slice: {"field": "author_list", "offset": 0, "limit": 100} on the same id, then make the next call each response's windows entry names until it is null.

4. **Trace citations** — For each key paper, use openalex_get_citation_graph with direction "citations" to find subsequent work that cites it, and direction "references" to find foundational work it references. Direction "reviews" lists the peer reviews and book reviews OpenAlex links to it, which most works have none of; read them for how the paper was judged.

5. **Analyze the landscape** — Use openalex_analyze_trends to understand:
   - Publication volume over time (group_by: publication_year)
   - Top contributing institutions (group_by: authorships.institutions.id)
   - Open access availability (group_by: oa_status)

6. **Synthesize** — Summarize findings: key themes, seminal papers, active research fronts, gaps in the literature, and methodological trends.`,
        },
      },
    ];
  },
});
