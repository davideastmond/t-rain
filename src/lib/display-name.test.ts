// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from "vitest";

import {
  getRememberedName,
  NAME_STORAGE_KEY,
  rememberName,
  subscribeRememberedName,
} from "./display-name";

beforeEach(() => {
  window.localStorage.clear();
  rememberName("");
});

describe("remembered display name", () => {
  it("starts empty", () => {
    expect(getRememberedName()).toBe("");
  });

  it("remembers a name in localStorage and reads it back", () => {
    rememberName("David");
    expect(getRememberedName()).toBe("David");
    expect(window.localStorage.getItem(NAME_STORAGE_KEY)).toBe("David");
  });

  it("forgets the name on an empty string", () => {
    rememberName("David");
    rememberName("");
    expect(getRememberedName()).toBe("");
    expect(window.localStorage.getItem(NAME_STORAGE_KEY)).toBeNull();
  });

  it("notifies subscribers on change, until unsubscribed", () => {
    let calls = 0;
    const unsubscribe = subscribeRememberedName(() => {
      calls++;
    });
    rememberName("Sam");
    expect(calls).toBe(1);
    unsubscribe();
    rememberName("David");
    expect(calls).toBe(1);
  });
});
