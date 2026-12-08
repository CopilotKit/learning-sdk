type ResumeRecord = { nonce: string; token?: string };

const storageKey = (endpoint: string) => `learning.capture:${endpoint}`;

export function clearTabResume(target: Window, endpoint: string) {
  try {
    target.sessionStorage.removeItem(storageKey(endpoint));
  } catch {
    // Storage may be unavailable.
  }
}

export async function tabResume(target: Window, endpoint: string, signal: AbortSignal) {
  const key = storageKey(endpoint);
  let storage: Storage | undefined;
  let saved: ResumeRecord | undefined;
  try {
    storage = target.sessionStorage;
    const raw = storage.getItem(key);
    const value = raw ? JSON.parse(raw) : undefined;
    if (typeof value?.nonce === "string" && typeof value.token === "string") saved = value;
  } catch {
    // A browser can restrict storage. Capture still works for the current document.
  }

  let nonce = saved?.nonce ?? crypto.randomUUID();
  const locks = target.navigator.locks;
  const lock = (id: string) =>
    new Promise<boolean>((resolve) => {
      if (!locks || signal.aborted) return resolve(false);
      void locks
        .request(`learning.capture:${id}`, { ifAvailable: true }, (held) => {
          if (!held || signal.aborted) return resolve(false);
          return new Promise<void>((release) => {
            signal.addEventListener("abort", () => release(), { once: true });
            resolve(true);
          });
        })
        .catch(() => resolve(false));
    });

  let owned = await lock(nonce);
  if (saved && !owned && !signal.aborted) {
    saved = undefined;
    nonce = crypto.randomUUID();
    owned = await lock(nonce);
  }

  return {
    token: owned ? saved?.token : undefined,
    save(token: string) {
      if (owned && !signal.aborted) {
        try {
          storage?.setItem(key, JSON.stringify({ nonce, token }));
        } catch {
          // Continue with in-memory reconnects.
        }
      }
    },
    clear() {
      try {
        storage?.removeItem(key);
      } catch {
        // Storage can become unavailable after capture starts.
      }
    },
  };
}
