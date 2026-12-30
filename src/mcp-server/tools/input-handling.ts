/**
 * @fileoverview The argument-handling switches this server passes to `createApp()`, held apart from
 * the entry point so the contract tests run every call under the same ones.
 * @module mcp-server/tools/input-handling
 */

import { type InputHandlingOptions, z } from '@cyanheads/mcp-ts-core';
import { getServerConfig } from '@/config/server-config.js';
import { isRecord } from '@/services/openalex/types.js';

/**
 * A form client sends `""` for every optional field left empty. While OPENALEX_BLANK_OPTIONAL_ENUM
 * allows it, the framework deletes one an input's own schema refuses, so it reads as unset; with
 * the setting off, that input refuses it.
 *
 * `blankAsUnset` is a getter so the config is read on a call, not while `src/index.ts` builds the
 * `createApp()` options: an invalid setting thrown there is a stack trace, where one thrown inside
 * `createApp()` is reported by variable name.
 */
export const INPUT_HANDLING: InputHandlingOptions = {
  get blankAsUnset() {
    return getServerConfig().blankOptionalEnum;
  },
};

/** A part of an object input that was left empty or not sent. */
const isUnset = (value: unknown): boolean => value === undefined || value === null || value === '';

/**
 * An optional object input, read as a form client fills it in: with nothing set in it the whole
 * object is absent, and otherwise an empty part the object can go without is dropped. A value under
 * a name the object doesn't have counts as set, so the schema refuses the call for the parts it
 * lacks. The framework deletes an empty optional part itself, but not a required one, and not one
 * inside an object sent as JSON text, which it repairs one level deep. An empty required part
 * beside a filled one stays, for the schema to refuse. `tools/list` shows `schema` as it is.
 */
export function blankableObject<S extends z.ZodObject>(schema: S) {
  const parts = new Map<string, z.core.$ZodType>(Object.entries(schema.shape));
  return z.preprocess((raw) => {
    if (!getServerConfig().blankOptionalEnum || !isRecord(raw)) return raw;
    if (Object.values(raw).every(isUnset)) return;
    return Object.fromEntries(
      Object.entries(raw).filter(([part, value]) => {
        const declared = parts.get(part);
        return !isUnset(value) || !declared || !z.safeParse(declared, undefined).success;
      }),
    );
  }, schema.optional());
}

/**
 * An optional list of objects. A lone object is read as a list of one, and an entry a form client
 * left empty is dropped, as `blankableObject()` drops an object with no part set.
 */
export function blankableObjects<S extends z.ZodObject>(schema: S) {
  return z.preprocess((raw) => {
    const entries = isRecord(raw) ? [raw] : raw;
    if (!getServerConfig().blankOptionalEnum || !Array.isArray(entries)) return entries;
    return entries.filter((entry) => !isRecord(entry) || !Object.values(entry).every(isUnset));
  }, z.array(schema).optional());
}
