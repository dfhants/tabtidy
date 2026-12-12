import { z } from 'zod';
import { PlanSchema, type Plan } from './schema';
import { SYSTEM_PROMPT, buildPrompt, type ExistingGroup } from './prompt';
import { UserFacingError } from './errors';
import type { TabItem } from './tabs';

// Chrome's built-in Prompt API (Gemini Nano). Runs on this device: no API key,
// no network call, nothing leaves the machine.
// https://developer.chrome.com/docs/ai/prompt-api

export type NanoAvailability = 'unavailable' | 'downloadable' | 'downloading' | 'available';

interface LanguageModelSession {
  prompt(input: string, options?: { responseConstraint?: object; signal?: AbortSignal }): Promise<string>;
  measureInputUsage?(input: string): Promise<number>;
  inputQuota?: number;
  inputUsage?: number;
  destroy(): void;
}

interface DownloadMonitor {
  addEventListener(type: 'downloadprogress', listener: (e: { loaded: number }) => void): void;
}

interface LanguageModelStatic {
  availability(options?: object): Promise<NanoAvailability>;
  create(options?: Record<string, unknown> & { monitor?: (m: DownloadMonitor) => void }): Promise<LanguageModelSession>;
}

const IO = {
  expectedInputs: [{ type: 'text', languages: ['en'] }],
  expectedOutputs: [{ type: 'text', languages: ['en'] }],
};

/**
 * The on-device model has a small context window, so a run is split into
 * batches of this many tabs. Groups made by one batch are offered to the next.
 */
export const NANO_BATCH = 25;

function api(): LanguageModelStatic | undefined {
  return (globalThis as { LanguageModel?: LanguageModelStatic }).LanguageModel;
}

export async function nanoAvailability(): Promise<NanoAvailability> {
  const lm = api();
  if (!lm) return 'unavailable';
  try {
    return await lm.availability(IO);
  } catch {
    return 'unavailable';
  }
}

/**
 * Downloads the model. Chrome only allows this from a page with a user gesture
 * (a click), so the settings page calls it, not the service worker.
 */
export async function downloadNano(onProgress?: (fraction: number) => void): Promise<void> {
  const lm = api();
  if (!lm) throw new UserFacingError('This Chrome has no on-device AI.');
  const session = await lm.create({
    ...IO,
    monitor: (m) => m.addEventListener('downloadprogress', (e) => onProgress?.(e.loaded)),
  });
  session.destroy();
}

const PLAN_JSON_SCHEMA = z.toJSONSchema(PlanSchema);

export async function suggestGroupsOnDevice(opts: {
  items: TabItem[];
  groups: ExistingGroup[];
  minGroupSize: number;
}): Promise<Plan> {
  const lm = api();
  if (!lm || (await nanoAvailability()) !== 'available') {
    throw new UserFacingError('On-device AI is not ready. Check it in Settings, or switch to "Site rules".');
  }

  const text = buildPrompt(opts.items, opts.groups, opts.minGroupSize);
  const session = await lm.create({ ...IO, initialPrompts: [{ role: 'system', content: SYSTEM_PROMPT }] });
  try {
    if (session.measureInputUsage && session.inputQuota) {
      const need = await session.measureInputUsage(text);
      if (need > session.inputQuota - (session.inputUsage ?? 0)) {
        throw new UserFacingError('Too many tabs for the on-device model in one go. Try "Site rules" instead.');
      }
    }
    const raw = await session.prompt(text, { responseConstraint: PLAN_JSON_SCHEMA });
    return parsePlan(raw);
  } catch (err) {
    if (err instanceof UserFacingError) throw err;
    console.warn('On-device AI error', err);
    throw new UserFacingError(`On-device AI failed: ${(err as Error)?.message ?? err}`);
  } finally {
    session.destroy();
  }
}

/** Parses the model's JSON answer. Exported for tests. */
export function parsePlan(raw: string): Plan {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new UserFacingError('The on-device model returned an answer that could not be read. Try again.');
  }
  const parsed = PlanSchema.safeParse(json);
  if (!parsed.success) throw new UserFacingError('The on-device model returned an answer that could not be read. Try again.');
  return parsed.data;
}
