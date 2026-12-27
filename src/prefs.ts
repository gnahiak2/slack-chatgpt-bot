import { z } from 'zod';
import type { Effort } from './contracts';
import { JsonStore } from './store';

const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MODEL_ID_PATTERN = /^[A-Za-z0-9._:/-]+$/;
const MAX_MODEL_ID_CHARS = 75;

export type Preferences = {
  model?: string;
  effort?: Effort;
};

const preferencesSchema = z
  .object({
    model: z.string().min(1).max(MAX_MODEL_ID_CHARS).regex(MODEL_ID_PATTERN).optional(),
    effort: z.enum(['low', 'medium', 'high', 'xhigh']).optional(),
  })
  .strict();

export type PreferencesStore = {
  /** Returns the user's saved overrides; omitted fields mean "no preference". */
  get(userId: string): Preferences;
  /** Replaces the user's preferences. Omit a field to clear that override. */
  set(userId: string, preferences: Preferences): Promise<Preferences>;
};

export type CreatePreferencesStoreOptions = {
  filePath: string;
  name?: string;
};

function assertUserId(userId: string): void {
  if (typeof userId !== 'string' || !USER_ID_PATTERN.test(userId)) {
    throw new Error('Invalid user id');
  }
}

function normalizePreferences(input: Preferences): Preferences {
  const parsed = preferencesSchema.parse(input);
  const normalized: Preferences = {};
  if (parsed.model !== undefined) normalized.model = parsed.model;
  if (parsed.effort !== undefined) normalized.effort = parsed.effort;
  return normalized;
}

export function createPreferencesStore(
  options: CreatePreferencesStoreOptions,
): PreferencesStore {
  if (typeof options?.filePath !== 'string' || options.filePath.length === 0) {
    throw new Error('filePath is required');
  }
  const store = new JsonStore<Preferences>({
    name: options.name ?? 'preferences',
    filePath: options.filePath,
    schema: preferencesSchema,
  });

  return {
    get(userId: string): Preferences {
      assertUserId(userId);
      const stored = store.get(userId);
      if (!stored) return {};
      return normalizePreferences(stored);
    },
    async set(userId: string, preferences: Preferences): Promise<Preferences> {
      assertUserId(userId);
      const normalized = normalizePreferences(preferences);
      await store.set(userId, normalized);
      return { ...normalized };
    },
  };
}

/** Alias matching the shorter module name. */
export const createPrefsStore = createPreferencesStore;
