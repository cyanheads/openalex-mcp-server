/**
 * @fileoverview Tool for checking references as printed against OpenAlex: whether each cited work is
 * there, whether its printed identifiers are its own, what differs, and what was retracted.
 * @module mcp-server/tools/definitions/check-references.tool
 */

import { isDeepStrictEqual } from 'node:util';
import { disabledTool, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { referenceCheckGate } from '@/config/server-config.js';
import { escapeMarkdown } from '@/mcp-server/tools/escape-markdown.js';
import { joinNotices, LIST_FORMAT } from '@/mcp-server/tools/record-page.js';
import { renderBudgetTrailer } from '@/mcp-server/tools/render-budget.js';
import { getOpenAlexService } from '@/services/openalex/openalex-service.js';
import {
  MAX_REFERENCE_LENGTH,
  MAX_REFERENCES_PER_LIST,
  MIN_REFERENCE_LENGTH,
} from '@/services/openalex/reference-check.js';

const UNCHECKED_REASONS = ['blank', 'too_short', 'too_long'] as const;
type UncheckedReason = (typeof UNCHECKED_REASONS)[number];

/** Why OpenAlex would refuse a trimmed reference, and the whole list with it, or undefined. */
function refusalReason(reference: string): UncheckedReason | undefined {
  if (reference === '') return 'blank';
  if (reference.length < MIN_REFERENCE_LENGTH) return 'too_short';
  if (reference.length > MAX_REFERENCE_LENGTH) return 'too_long';
  return;
}

/**
 * Split the caller's list into the references one request can carry, the ones OpenAlex would refuse
 * before the next usable one, and the position of that next one. Positions count from 1.
 */
function planCheck(references: readonly string[]) {
  const sent: { position: number; reference: string }[] = [];
  const unchecked: { position: number; reason: UncheckedReason }[] = [];
  for (const [index, given] of references.entries()) {
    const position = index + 1;
    const reference = given.trim();
    const reason = refusalReason(reference);
    if (reason) unchecked.push({ position, reason });
    else if (sent.length === MAX_REFERENCES_PER_LIST) {
      return { sent, unchecked, nextPosition: position };
    } else sent.push({ position, reference });
  }
  return { sent, unchecked, nextPosition: null };
}

const WorkOutput = z
  .object({
    id: z.string().describe('OpenAlex ID of the work, as a URL.'),
    doi: z.string().nullable().describe('DOI of the work, as a URL, or null when it has none.'),
    title: z.string().nullable().describe('Title as plain text, or null for an untitled work.'),
    publication_year: z.number().nullable().describe('Publication year, or null when unknown.'),
    authors: z
      .array(z.string())
      .describe('Author names in byline order. OpenAlex sends the first 10 at most.'),
    source: z
      .string()
      .nullable()
      .describe('Journal, repository, or other source of the work, or null when unknown.'),
    is_retracted: z
      .boolean()
      .describe(
        'Whether OpenAlex marks this record retracted. false is not proof that the paper was not: OpenAlex can hold a second, unmarked record of a retracted paper, and a reference without its DOI can match that one. A `title` ending "(Retracted article …)" is such a record.',
      ),
    is_pulled: z
      .boolean()
      .describe(
        'Whether OpenAlex marks this record pulled: retracted, withdrawn, or removed. It can be false where is_retracted is true, so read both.',
      ),
  })
  .nullable();

type Work = NonNullable<z.infer<typeof WorkOutput>>;

const CheckedReferenceOutput = z.object({
  position: z.number().describe('Position of the reference in your `references`, from 1.'),
  raw_reference_string: z
    .string()
    .describe('The reference as checked: yours without its surrounding whitespace.'),
  status: z
    .string()
    .describe(
      'The verdict on the work cited. "found": OpenAlex has it, and it is `work`; for a reference that is only an identifier, it means just that the identifier exists. "uncertain": compare the reference with the candidate in `work` yourself; `work` is null when there was too little to go on. "not_found": OpenAlex does not have it, which is not proof that the reference is made up. "error": OpenAlex could not check it and did not charge for it.',
    ),
  matched_on: z
    .string()
    .nullable()
    .describe('What found the work: "identifier" or "text", or null with no match.'),
  match_probability: z
    .number()
    .nullable()
    .describe(
      "OpenAlex's estimate from 0 to 1 that `work` is the one cited; null for a bare identifier or no match. It does not rank the verdicts: a 0.55 can be found and a 0.85 uncertain, so go by `status`.",
    ),
  work_id: z
    .string()
    .nullable()
    .describe('OpenAlex ID of `work`, as a URL, or null with no match.'),
  work: WorkOutput.describe(
    'The work the reference matched, or its best candidate when uncertain. null with no match.',
  ),
  differences: z
    .array(z.string())
    .describe(
      'Where the reference and `work` disagree: "title", "authors", or "year" (two or more years apart). Usually the reference is wrong, sometimes the OpenAlex record. Empty means that no difference was seen or that there was no work to compare with, not that every detail is right.',
    ),
  identifiers: z
    .array(
      z
        .object({
          type: z.string().describe('"doi", "pmid", "pmcid", "arxiv", or "openalex".'),
          value: z.string().describe('The identifier as printed, without a URL or label.'),
          status: z
            .string()
            .describe(
              '"match": it belongs to the work described. "mismatch": it belongs to a different work, shown in this entry\'s `work`. "not_found": OpenAlex has no work with it. "uncertain": it exists, but whether it belongs to the work described is unclear. "not_compared": it exists, and the reference held no text to compare it with.',
            ),
          work_id: z
            .string()
            .nullable()
            .describe('OpenAlex ID of the work it belongs to, as a URL, or null when not found.'),
          work: WorkOutput.describe('The work the identifier belongs to, or null when not found.'),
        })
        .describe('One printed identifier.'),
    )
    .describe(
      'The identifiers printed in the reference. OpenAlex checks four at most and leaves out the rest without saying so.',
    ),
  note: z
    .string()
    .optional()
    .describe(
      "OpenAlex's explanation of the result, such as the years compared, or that the match is a review or notice about the work cited. Absent when it has nothing to add.",
    ),
});

type CheckedReference = z.infer<typeof CheckedReferenceOutput>;

/** One work on one line. `workId` is dropped when it repeats the work's own ID. */
function renderWork(workId: string | null, work: Work | null): string {
  if (work === null) return workId === null ? 'none' : escapeMarkdown(workId);
  const year = work.publication_year ?? 'year unknown';
  return [
    `**${work.title === null ? '(untitled)' : escapeMarkdown(work.title)}** (${year})`,
    work.authors.map((author) => escapeMarkdown(author)).join('; ') || 'no authors listed',
    work.source === null ? 'no source' : escapeMarkdown(work.source),
    work.doi === null ? 'no DOI' : escapeMarkdown(work.doi),
    ...[...new Set([work.id, workId ?? work.id])].map((id) => escapeMarkdown(id)),
    `retracted: ${work.is_retracted}`,
    `pulled: ${work.is_pulled}`,
  ].join(' | ');
}

function renderIdentifier(
  identifier: CheckedReference['identifiers'][number],
  matched: Work | null,
): string {
  const { type, value, status, work_id, work } = identifier;
  const same = work !== null && work_id === work.id && isDeepStrictEqual(work, matched);
  const owner = same ? 'the work above' : renderWork(work_id, work);
  return `- Identifier ${escapeMarkdown(type)} ${escapeMarkdown(value)}: **${escapeMarkdown(status)}** | work: ${owner}`;
}

function renderResult(result: CheckedReference): string[] {
  const differences =
    result.differences.map((difference) => escapeMarkdown(difference)).join(', ') ||
    (result.work === null ? 'nothing to compare' : 'none seen');
  return [
    '',
    `**${result.position}. ${escapeMarkdown(result.status)}** — ${escapeMarkdown(result.raw_reference_string)}`,
    `- Matched on: ${result.matched_on === null ? 'nothing' : escapeMarkdown(result.matched_on)} | probability: ${result.match_probability ?? 'none'}`,
    `- Work: ${renderWork(result.work_id, result.work)}`,
    `- Differences: ${differences}`,
    ...(result.identifiers.length === 0 ? ['- Identifiers: none printed'] : []),
    ...result.identifiers.map((identifier) => renderIdentifier(identifier, result.work)),
    ...(result.note === undefined ? [] : [`- Note: ${escapeMarkdown(result.note)}`]),
  ];
}

const definition = tool('openalex_check_references', {
  description:
    'Check references as printed, such as a bibliography or citations an AI wrote, against OpenAlex. For each one: whether OpenAlex has the work cited, whether every printed DOI, PMID, PMCID, arXiv ID, or OpenAlex ID belongs to that work, which of its title, authors, and year differ, and whether OpenAlex marks the work retracted. Pass the whole bibliography as one list: OpenAlex runs one list at a time, and a call checks the first 100 usable references and gives the position to continue from in `next_position`. Each reference costs $0.001, repeats included; one that comes back as `error` is free. `not_found` is not proof that a reference is made up, since OpenAlex lacks many books, theses, reports, and older or non-English works; `found` does not mean that every detail is right. The text of each reference goes to OpenAlex and to an outside AI provider it uses. A list usually takes seconds, and can take over a minute when OpenAlex is busy, so give the call at least 90 seconds: a list the client stops waiting for can still be charged. For a bare DOI, openalex_resolve_name says for free whether OpenAlex has it.',
  sourceUrl:
    'https://github.com/cyanheads/openalex-mcp-server/blob/main/src/mcp-server/tools/definitions/check-references.tool.ts',
  // Not idempotent: OpenAlex bills a repeated list again.
  annotations: { readOnlyHint: true, idempotentHint: false, openWorldHint: true },
  errors: [
    {
      reason: 'no_checkable_reference',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Every reference is blank, under 3 characters, or over 1,000 once its surrounding whitespace is removed. Nothing was sent or charged.',
      recovery:
        'Pass each reference as its own string of 3 to 1,000 characters. Shorten a longer one to the citation itself, keeping its DOI or other identifier, which usually comes last.',
    },
    {
      reason: 'check_outcome_unknown',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The list was sent and no usable answer came back: none within 90 seconds, a dropped connection, or an answer that could not be read. OpenAlex may have checked and charged for it, so the server does not send it again.',
      retryable: false,
      recovery:
        "Sending the list again may be charged again, at $0.001 a reference. The error's costUsd, when present, is what this attempt cost. If the results are still needed, send the list once more, or a shorter one, which OpenAlex answers sooner.",
      thrownBy: 'service',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: "OpenAlex refused the list before reading it (HTTP 429): another list is running on this server's account or finished a moment ago, or a new account reached its spending pace. The server already waited and sent it twice more when OpenAlex asked for 30 seconds or less.",
      retryable: true,
      recovery:
        "Nothing was charged. Wait the number of seconds in the error's retryAfter, or a minute without one, then send the same list again, one list at a time.",
      thrownBy: 'service',
    },
    {
      reason: 'upstream_budget_exhausted',
      code: JsonRpcErrorCode.RateLimited,
      when: 'The list costs more than the OpenAlex account has left today (HTTP 429). OpenAlex checked none of it.',
      retryable: false,
      recovery:
        "Nothing was charged. Each reference costs $0.001, so a shorter list may still fit in what is left. The daily budget refills once a day at a fixed time, and the error's retryAfter, when present, is the seconds until then.",
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'OpenAlex refused the list with HTTP 503 or another server error, or no connection to it could be opened.',
      retryable: true,
      recovery:
        "Nothing was charged. Wait the number of seconds in the error's retryAfter, or a minute without one, then send the same list again. Check https://openalex.org for service status if this persists.",
      thrownBy: 'service',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'OpenAlex answered that it ran out of time (HTTP 504).',
      retryable: true,
      recovery:
        'Nothing was charged. Wait a minute, then send the same list again, or a shorter one.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unauthorized',
      code: JsonRpcErrorCode.Unauthorized,
      when: 'OpenAlex rejected the API key (HTTP 401).',
      recovery:
        'Check that OPENALEX_API_KEY is set to a valid OpenAlex account API key (free from https://openalex.org/settings/api).',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_forbidden',
      code: JsonRpcErrorCode.Forbidden,
      when: 'OpenAlex denied this account access to the reference check (HTTP 403).',
      recovery: 'Confirm the API key has access to the reference check, then send the list again.',
      thrownBy: 'service',
    },
    {
      reason: 'request_too_long',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'OpenAlex refused the list for its size in bytes (HTTP 413).',
      recovery:
        'Nothing was charged. Send half as many references in one call, then the rest in the next.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_invalid_params_other',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'OpenAlex refused the whole list as malformed (HTTP 400), such as over a length limit it has since changed.',
      recovery:
        'Nothing was charged. Correct or drop the reference the upstream message names, then send the list again. That message counts from 0 and skips references that are blank, under 3 characters, or over 1,000.',
      thrownBy: 'service',
    },
  ],
  input: z.object({
    references: z
      .array(z.string())
      .min(1)
      .max(1000)
      .describe(
        'References as printed, one string each, in any citation style, with whatever identifiers they carry. A bare identifier works too, and a line break inside a reference is fine. Up to 1,000 strings; one call checks the first 100 usable ones. Surrounding whitespace is removed. OpenAlex refuses a whole list over one bad reference, so one that is blank, under 3 characters, or over 1,000 is left out and reported in `unchecked`.',
      ),
  }),
  output: z.object({
    meta: z
      .object({
        count: z.number().describe('References checked.'),
        found: z.number().describe('Results with status "found".'),
        uncertain: z.number().describe('Results with status "uncertain".'),
        not_found: z.number().describe('Results with status "not_found".'),
        error: z.number().describe('Results with status "error", which are not charged.'),
        identifier_mismatches: z
          .number()
          .describe('Printed identifiers that belong to a different work.'),
      })
      .describe('Counts over the references this call checked.'),
    results: z
      .array(CheckedReferenceOutput.describe('One checked reference.'))
      .describe('One result per checked reference, in the order given.'),
    unchecked: z
      .array(
        z
          .object({
            position: z.number().describe('Position in your `references`, from 1.'),
            reason: z
              .enum(UNCHECKED_REASONS)
              .describe(
                'Why OpenAlex would refuse it: "blank", "too_short" (under 3 characters), or "too_long" (over 1,000).',
              ),
          })
          .describe('One reference left out.'),
      )
      .optional()
      .describe(
        'References before `next_position` that were not sent, and so not charged. Absent when there are none.',
      ),
    next_position: z
      .number()
      .nullable()
      .describe(
        'Position of the first usable reference past the 100 this call checked: send your list from there in another call. null when none is left.',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance notice. Set when references were left out as unusable, when OpenAlex could not check some (it names their positions, which are uncharged and safe to send again), or when the list goes on past the 100 checked. Absent otherwise.',
      ),
    budget: z
      .object({
        costUsd: z
          .number()
          .describe('USD this call spent: $0.001 for each reference checked without an error.'),
        remainingUsd: z.number().describe("USD left in today's OpenAlex budget after this call."),
        resetsInSeconds: z
          .number()
          .describe('Seconds until the daily budget refills, once a day at a fixed time.'),
        prepaidRemainingUsd: z
          .number()
          .optional()
          .describe(
            'USD left in the prepaid balance — a separate pool OpenAlex draws on only after the daily allowance runs out, and which the daily reset does not refill. Add it to `remainingUsd` for the full spendable amount. Absent when the account holds no prepaid balance.',
          ),
      })
      .optional()
      .describe(
        'What this call cost against the OpenAlex daily budget and what is left of it: `remainingUsd` ÷ 0.001 is how many more references fit today. Absent when OpenAlex omitted the accounting headers.',
      ),
  },

  enrichmentTrailer: {
    budget: { render: renderBudgetTrailer },
  },

  async handler(input, ctx) {
    const { sent, unchecked, nextPosition } = planCheck(input.references);
    if (sent.length === 0) {
      const counts = UNCHECKED_REASONS.map((reason) => ({
        reason,
        count: unchecked.filter((entry) => entry.reason === reason).length,
      })).filter(({ count }) => count > 0);
      throw ctx.fail(
        'no_checkable_reference',
        `No reference in the list can be checked: ${LIST_FORMAT.format(counts.map(({ reason, count }) => `${count} ${reason.replaceAll('_', ' ')}`))}. OpenAlex takes 3 to 1,000 characters each.`,
      );
    }

    const { meta, results: checked } = await getOpenAlexService().checkReferences(
      sent.map(({ reference }) => reference),
      ctx,
    );
    // One result came back for each reference sent, in the same order.
    const results = checked.map(({ note, ...result }, index) => ({
      position: (sent[index] as (typeof sent)[number]).position,
      ...result,
      ...(note && { note }),
    }));
    const failed = results.filter(({ status }) => status === 'error').map((r) => `${r.position}`);

    // The references are the caller's text, so only counts go to the log.
    ctx.log.info('References checked', {
      counts: meta,
      uncheckedCount: unchecked.length,
      nextPosition,
    });
    const notice = joinNotices([
      unchecked.length > 0
        ? `Left out ${unchecked.length} ${unchecked.length === 1 ? 'reference' : 'references'}, with the position and reason of each in \`unchecked\`: OpenAlex takes 3 to 1,000 characters a reference and refuses a whole list over one outside that.`
        : undefined,
      failed.length > 0
        ? `OpenAlex could not check the ${failed.length === 1 ? 'reference at position' : 'references at positions'} ${LIST_FORMAT.format(failed)} and did not charge for ${failed.length === 1 ? 'it' : 'them'}, so sending ${failed.length === 1 ? 'it' : 'them'} again is safe.`
        : undefined,
      nextPosition === null
        ? undefined
        : `This call checked its limit of ${MAX_REFERENCES_PER_LIST} references. Send the rest, from position ${nextPosition} on, in another call.`,
    ]);
    if (notice) ctx.enrich.notice(notice);

    return {
      meta,
      results,
      ...(unchecked.length > 0 && { unchecked }),
      next_position: nextPosition,
    };
  },

  format: ({ meta, results, unchecked, next_position }) => {
    const lines = [
      `**${meta.count} checked** — found: ${meta.found} | uncertain: ${meta.uncertain} | not_found: ${meta.not_found} | error: ${meta.error} | identifier mismatches: ${meta.identifier_mismatches}`,
      ...results.flatMap(renderResult),
      '',
    ];
    if (unchecked) {
      lines.push(
        `**Not sent:** ${unchecked.map(({ position, reason }) => `${position} (${reason})`).join(', ')}`,
      );
    }
    lines.push(`**Next position:** ${next_position ?? 'none, no usable reference is left'}`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** What an operator sets to turn the tool on, for its landing-page card; undefined where it is on. */
function missingSettings() {
  const { keyed, switchedOn } = referenceCheckGate();
  const missing: { reason: string; hint: string }[] = [];
  if (!keyed) {
    missing.push({
      reason: 'OpenAlex checks references only with an API key, and this server has none.',
      hint: 'OPENALEX_API_KEY=your-openalex-api-key',
    });
  }
  if (!switchedOn) {
    missing.push({
      reason: 'Reference checks are switched off on this server.',
      hint: 'OPENALEX_REFERENCE_CHECK=true',
    });
  }
  if (missing.length === 0) return;
  return {
    reason: missing.map(({ reason }) => reason).join(' '),
    hint: missing.map(({ hint }) => hint).join('\n'),
  };
}

const missing = missingSettings();

/** Left out of `tools/list` without an API key or with OPENALEX_REFERENCE_CHECK=false. */
export const checkReferencesTool = missing ? disabledTool(definition, missing) : definition;
