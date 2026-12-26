// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DAILY_STORAGE_KEY,
  dailyKey,
  dailySeed,
  dailyStreak,
  EMPTY_DAILY,
  getDailySnapshot,
  getTodaySnapshot,
  loadDaily,
  recordDaily,
  saveDaily,
  seedDailyKey,
  subscribeDaily,
  type DailyRecord,
} from "./daily";

describe("dailySeed / dailyKey", () => {
  it("reads the local date as YYYYMMDD and YYYY-MM-DD", () => {
    const date = new Date(2026, 11, 19);
    expect(dailySeed(date)).toBe(20261219);
    expect(dailyKey(date)).toBe("2026-12-19");
  });

  it("zero-pads single-digit months and days", () => {
    const date = new Date(2027, 0, 5);
    expect(dailySeed(date)).toBe(20270105);
    expect(dailyKey(date)).toBe("2027-01-05");
  });
});

describe("seedDailyKey", () => {
  it("maps a daily seed back to its date key", () => {
    expect(seedDailyKey(20261219)).toBe("2026-12-19");
    expect(seedDailyKey(dailySeed(new Date(2027, 0, 5)))).toBe("2027-01-05");
  });

  it("rejects seeds that aren't daily boards", () => {
    expect(seedDailyKey(42)).toBeNull();
    expect(seedDailyKey(604363891)).toBeNull(); // 9 digits, a typed seed
    expect(seedDailyKey(20261219.5)).toBeNull();
    expect(seedDailyKey(-20261219)).toBeNull();
  });

  it("rejects impossible calendar dates", () => {
    expect(seedDailyKey(20260230)).toBeNull(); // 30 Feb
    expect(seedDailyKey(20261301)).toBeNull(); // month 13
    expect(seedDailyKey(20261200)).toBeNull(); // day 0
    expect(seedDailyKey(20230229)).toBeNull(); // not a leap year
    expect(seedDailyKey(20240229)).toBe("2024-02-29"); // leap year
  });
});

describe("recordDaily", () => {
  it("records a win and a loss", () => {
    expect(recordDaily({}, "2026-12-19", true)).toEqual({
      "2026-12-19": "win",
    });
    expect(recordDaily({}, "2026-12-19", false)).toEqual({
      "2026-12-19": "loss",
    });
  });

  it("locks the day at the first result", () => {
    const record = recordDaily({}, "2026-12-19", false);
    const replay = recordDaily(record, "2026-12-19", true);
    expect(replay).toBe(record);
    expect(replay["2026-12-19"]).toBe("loss");
  });

  it("does not mutate the input record", () => {
    const record: DailyRecord = { "2026-12-18": "win" };
    recordDaily(record, "2026-12-19", true);
    expect(record).toEqual({ "2026-12-18": "win" });
  });
});

describe("dailyStreak", () => {
  it("counts consecutive win days ending today", () => {
    const record: DailyRecord = {
      "2026-12-17": "win",
      "2026-12-18": "win",
      "2026-12-19": "win",
    };
    expect(dailyStreak(record, "2026-12-19")).toBe(3);
  });

  it("stays alive while today is unplayed", () => {
    const record: DailyRecord = {
      "2026-12-17": "win",
      "2026-12-18": "win",
    };
    expect(dailyStreak(record, "2026-12-19")).toBe(2);
  });

  it("breaks on a loss today", () => {
    const record: DailyRecord = {
      "2026-12-18": "win",
      "2026-12-19": "loss",
    };
    expect(dailyStreak(record, "2026-12-19")).toBe(0);
  });

  it("breaks on a gap", () => {
    const record: DailyRecord = {
      "2026-12-16": "win",
      "2026-12-18": "win",
      "2026-12-19": "win",
    };
    expect(dailyStreak(record, "2026-12-19")).toBe(2);
  });

  it("is zero with no record", () => {
    expect(dailyStreak({}, "2026-12-19")).toBe(0);
  });

  it("crosses month and year boundaries", () => {
    const record: DailyRecord = {
      "2026-12-31": "win",
      "2027-01-01": "win",
    };
    expect(dailyStreak(record, "2027-01-01")).toBe(2);
  });
});

describe("loadDaily / saveDaily", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("loads an empty record when nothing is stored", () => {
    expect(loadDaily()).toEqual({});
  });

  it("round-trips a recorded result", () => {
    const record = recordDaily({}, "2026-12-19", true);
    saveDaily(record);
    expect(loadDaily()).toEqual(record);
  });

  it("falls back to empty on corrupt JSON", () => {
    window.localStorage.setItem(DAILY_STORAGE_KEY, "not json{");
    expect(loadDaily()).toEqual({});
  });

  it("drops malformed entries and keeps the good ones", () => {
    window.localStorage.setItem(
      DAILY_STORAGE_KEY,
      JSON.stringify({
        "2026-12-18": "win",
        "2026-12-19": "draw",
        yesterday: "win",
      }),
    );
    expect(loadDaily()).toEqual({ "2026-12-18": "win" });
  });
});

describe("EMPTY_DAILY", () => {
  it("is an empty record, shared by reference for the server snapshot", () => {
    // useSyncExternalStore requires getServerSnapshot to return the
    // same reference on every call — see EMPTY_LADDER for the story.
    expect(EMPTY_DAILY).toEqual({});
    expect(EMPTY_DAILY).toBe(EMPTY_DAILY);
  });
});

describe("getTodaySnapshot", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns today's seed and key, cached within the day", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 19, 15, 0));
    const first = getTodaySnapshot();
    expect(first).toEqual({ key: "2026-12-19", seed: 20261219 });
    expect(getTodaySnapshot()).toBe(first);
    vi.setSystemTime(new Date(2026, 11, 20, 0, 1));
    const next = getTodaySnapshot();
    expect(next).toEqual({ key: "2026-12-20", seed: 20261220 });
    expect(next).not.toBe(first);
  });
});

describe("subscribeDaily / getDailySnapshot", () => {
  it("returns the saved record and notifies subscribers on save", () => {
    const seen: DailyRecord[] = [];
    const unsubscribe = subscribeDaily(() => {
      seen.push(getDailySnapshot());
    });
    const record = recordDaily({}, "2026-12-19", true);
    saveDaily(record);
    expect(getDailySnapshot()).toEqual(record);
    expect(seen).toEqual([record]);
    unsubscribe();
    saveDaily({});
    expect(seen).toEqual([record]);
  });
});
