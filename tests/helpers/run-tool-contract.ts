/**
 * @fileoverview `runToolContract()` under the argument-handling switches `src/index.ts` passes to
 * `createApp()`, so a contract test accepts and rejects what the deployed server does.
 * @module tests/helpers/run-tool-contract
 */

import { runToolContract as runContract } from '@cyanheads/mcp-ts-core/testing';
import { INPUT_HANDLING } from '@/mcp-server/tools/input-handling.js';

type Definition = Parameters<typeof runContract>[0];

export function runToolContract<T extends Definition>(
  definition: T,
  input: Parameters<typeof runContract<T>>[1],
): ReturnType<typeof runContract> {
  return runContract(definition, input, { input: INPUT_HANDLING });
}
