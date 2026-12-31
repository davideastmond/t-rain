// The player's remembered display name, kept in localStorage so each
// new online game starts named. External-store shape (like the ladder
// and the mute preference) so pages can read it during render without
// a hydration mismatch: the server snapshot is always "".

export const NAME_STORAGE_KEY = "train-name";

let cache: string | null = null;
const listeners = new Set<() => void>();

export function getRememberedName(): string {
  if (cache !== null) return cache;
  if (typeof window === "undefined") return "";
  try {
    cache = window.localStorage.getItem(NAME_STORAGE_KEY) ?? "";
  } catch {
    cache = "";
  }
  return cache;
}

export function subscribeRememberedName(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Remember a name for future games; "" forgets it. Best-effort. */
export function rememberName(name: string): void {
  cache = name;
  if (typeof window !== "undefined") {
    try {
      if (name) window.localStorage.setItem(NAME_STORAGE_KEY, name);
      else window.localStorage.removeItem(NAME_STORAGE_KEY);
    } catch {
      // Private mode or blocked storage: the name just won't stick.
    }
  }
  for (const listener of listeners) listener();
}
