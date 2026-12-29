/**
 * @fileoverview The `src/index.ts` startup order: a setting held only in `./.env` reaches the
 * server config that definition modules cache as they load. Also pins the `createApp` options
 * the entry point passes beyond its definitions.
 * @module tests/index
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const originalCwd = process.cwd();
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'openalex-startup-'));
  process.chdir(dir);
  vi.resetModules();
});

afterEach(() => {
  process.chdir(originalCwd);
  rmSync(dir, { recursive: true, force: true });
  vi.doUnmock('@cyanheads/mcp-ts-core');
  vi.unstubAllEnvs();
  vi.resetModules();
});

/** Unset each variable for one test; `vi.unstubAllEnvs()` restores it over whatever `.env` wrote. */
function unsetEnv(...names: string[]) {
  for (const name of names) vi.stubEnv(name, undefined);
}

/** Run the real entry module with only `createApp` stubbed, so no transport starts. */
async function importEntryWithStubbedCreateApp() {
  const createApp = vi.fn(async () => undefined);
  vi.doMock('@cyanheads/mcp-ts-core', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core')>()),
    createApp,
  }));
  await import('@/index.js');
  return createApp;
}

describe('src/index.ts startup order', () => {
  /**
   * `tool()` emits each definition's input JSON Schema when its module is imported, and the count
   * inputs read the cached server config during that emission — before `createApp()` runs. The
   * server config's `parseEnvConfig` call loads `./.env` on that first read.
   */
  it('loads .env before a definition module caches the server config', async () => {
    writeFileSync('.env', 'OPENALEX_API_KEY=test-key-probe\nOPENALEX_CLAMP_PER_PAGE=false\n');
    unsetEnv('OPENALEX_API_KEY', 'OPENALEX_CLAMP_PER_PAGE');

    const createApp = await importEntryWithStubbedCreateApp();

    expect(createApp).toHaveBeenCalledOnce();
    const { getServerConfig } = await import('@/config/server-config.js');
    expect(getServerConfig()).toMatchObject({ apiKey: 'test-key-probe', clampPerPage: false });
    const { searchEntitiesTool } = await import(
      '@/mcp-server/tools/definitions/search-entities.tool.js'
    );
    expect(
      z.toJSONSchema(searchEntitiesTool.input, { io: 'input' }).properties?.per_page,
    ).toMatchObject({ maximum: 100 });
  });
});

describe('src/index.ts createApp options', () => {
  it('opts in to usage reports at the cyanheads receiver', async () => {
    const createApp = await importEntryWithStubbedCreateApp();

    expect(createApp).toHaveBeenCalledWith(
      expect.objectContaining({
        usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
      }),
    );
  });

  it('keeps a blank optional input rejected on its read-only tools (gh #183)', async () => {
    const createApp = await importEntryWithStubbedCreateApp();

    expect(createApp).toHaveBeenCalledWith(
      expect.objectContaining({ input: { blankAsUnset: false } }),
    );
  });
});
