/**
 * @fileoverview The argument-handling switches this server passes to `createApp()`, held apart from
 * the entry point so the contract tests run every call under the same ones.
 * @module mcp-server/tools/input-handling
 */

import type { InputHandlingOptions } from '@cyanheads/mcp-ts-core';

/**
 * `blankAsUnset: false` keeps `""` rejected on an optional input that refuses it. Read as unset, a
 * blank `cursor` restarts a walk at page one, and a blank `query` or `id` returns the whole catalog.
 * An input where a blank safely means unset accepts it in its own schema, as `optionalEnum()` does
 * while OPENALEX_BLANK_OPTIONAL_ENUM allows it.
 */
export const INPUT_HANDLING = { blankAsUnset: false } as const satisfies InputHandlingOptions;
