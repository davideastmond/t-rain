// The daily seeded board: one board per calendar day, with the seed
// taken from the local date as YYYYMMDD (19 Dec 2026 → 20261219), so
// everyone who opens it that day gets the same board, biome and first
// player — and yesterday's board is just yesterday's number in "Go to
// seed". The record of daily results lives in this browser only
// (localStorage), like the ladder: one result per date, the first
// finished CPU game locks the day, and the streak counts consecutive
// win days. Hotseat games never count.

export type DailyResult = "win" | "loss";

/** Results by date key (local YYYY-MM-DD). */
export type DailyRecord = Record<string, DailyResult>;

export const DAILY_STORAGE_KEY = "train-daily";

/**
 * Shared empty record for the server snapshot: useSyncExternalStore
 * requires getServerSnapshot to return the same value on every call.
 * Never mutated (recordDaily always builds a new record).
 */
export const EMPTY_DAILY: DailyRecord = {};

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** The daily seed for a date: the local date as a YYYYMMDD number. */
export function dailySeed(date: Date): number {
  return Number(
    `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`,
  );
}

/** Record key for a date: the local date as YYYY-MM-DD. */
export function dailyKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * The record key a seed belongs to, or null when the seed isn't a daily
 * board — anything that doesn't read as a real calendar date in
 * YYYYMMDD form (a random roll, 30 Feb, and so on).
 */
export function seedDailyKey(seed: number): string | null {
  if (!Number.isInteger(seed)) return null;
  const text = String(seed);
  if (!/^\d{8}$/.test(text)) return null;
  const year = Number(text.slice(0, 4));
  const month = Number(text.slice(4, 6));
  const day = Number(text.slice(6, 8));
  // Round-trip through Date to reject impossible dates like 30 Feb.
  const date = new Date(year, month - 1, day);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null;
  }
  return dailyKey(date);
}

/**
 * Record one finished daily game. Pure; the first result for a date
 * locks it, so a replay returns the record unchanged (same reference,
 * which the caller uses to skip a redundant save).
 */
export function recordDaily(
  record: DailyRecord,
  key: string,
  won: boolean,
): DailyRecord {
  if (key in record) return record;
  return { ...record, [key]: won ? "win" : "loss" };
}

function keyToDayNumber(key: string): number {
  const [year, month, day] = key.split("-").map(Number);
  return Date.UTC(year, month - 1, day) / 86_400_000;
}

function dayNumberToKey(dayNumber: number): string {
  const date = new Date(dayNumber * 86_400_000);
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

/**
 * Consecutive win days ending today — or yesterday, when today hasn't
 * been played yet and the streak is still alive. A loss today, or a
 * gap, breaks it.
 */
export function dailyStreak(record: DailyRecord, todayKey: string): number {
  let day = keyToDayNumber(todayKey);
  if (!(todayKey in record)) day -= 1;
  let streak = 0;
  while (record[dayNumberToKey(day)] === "win") {
    streak += 1;
    day -= 1;
  }
  return streak;
}

/** Load from localStorage; missing or corrupt data falls back to an
    empty record, and malformed entries are dropped one by one so a
    hand-edited value never breaks the page. */
export function loadDaily(): DailyRecord {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(DAILY_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return {};
    const record: DailyRecord = {};
    for (const [key, result] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (
        /^\d{4}-\d{2}-\d{2}$/.test(key) &&
        (result === "win" || result === "loss")
      ) {
        record[key] = result;
      }
    }
    return record;
  } catch {
    return {};
  }
}

let dailyCache: DailyRecord | null = null;

type DailyListener = () => void;
const dailyListeners = new Set<DailyListener>();

/** Subscribe to daily-record changes (same-tab writes don't fire the
    `storage` event, so `saveDaily` notifies directly). Pairs with
    `useSyncExternalStore` in the UI — the same pattern as the ladder. */
export function subscribeDaily(listener: DailyListener): () => void {
  dailyListeners.add(listener);
  return () => {
    dailyListeners.delete(listener);
  };
}

/** Current daily record, cached so the snapshot is referentially stable
    between writes (useSyncExternalStore requires that). */
export function getDailySnapshot(): DailyRecord {
  if (dailyCache === null) dailyCache = loadDaily();
  return dailyCache;
}

/** Persist the daily record and notify subscribers; a storage failure
    (private mode, full storage) just means the record doesn't survive
    — the game plays on. */
export function saveDaily(record: DailyRecord): void {
  dailyCache = record;
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(DAILY_STORAGE_KEY, JSON.stringify(record));
  } catch {
    // Nothing to do: the daily record is a nice-to-have, not game state.
  }
  for (const listener of dailyListeners) listener();
}

/** Today, as the daily board sees it: the record key and the seed. */
export interface Today {
  key: string;
  seed: number;
}

let todayCache: Today | null = null;

/**
 * Today's daily board, cached per day so the snapshot is referentially
 * stable. Read through useSyncExternalStore with a null server
 * snapshot: the prerender must not bake in a date (Next blocks
 * `new Date()` there), so the client fills today in after hydration.
 */
export function getTodaySnapshot(): Today {
  const now = new Date();
  const key = dailyKey(now);
  if (todayCache?.key !== key) {
    todayCache = { key, seed: dailySeed(now) };
  }
  return todayCache;
}

/** Notify at local midnight, so a page left open rolls to the new
    day's board. */
export function subscribeToday(listener: () => void): () => void {
  const now = new Date();
  const midnight = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
  );
  const timer = window.setTimeout(
    listener,
    midnight.getTime() - now.getTime(),
  );
  return () => window.clearTimeout(timer);
}
