export interface BackoffOpts {
  baseMs?: number;
  factor?: number;
  maxMs?: number;
}

/** Delay before poll number `attempt` (0-based): 2 s, growing x1.5, capped at 15 s. */
export function nextPollDelay(attempt: number, { baseMs = 2000, factor = 1.5, maxMs = 15_000 }: BackoffOpts = {}): number {
  return Math.min(maxMs, Math.round(baseMs * factor ** attempt));
}

export interface PollEnv {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (h: unknown) => void;
  isHidden: () => boolean;
  /** Registers a visibility-change listener; returns a remover. */
  onVisibility: (fn: () => void) => () => void;
}

export const browserPollEnv: PollEnv = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  isHidden: () => document.hidden,
  onVisibility: (fn) => {
    document.addEventListener("visibilitychange", fn);
    return () => document.removeEventListener("visibilitychange", fn);
  },
};

/** What one poll reports: "stop" ends polling (terminal status), otherwise a key (e.g. the status). */
export type PollResult = "stop" | { key: string };

/**
 * Polls `run` with backoff. The backoff resets to the base delay whenever the reported key changes
 * (a thrown error keeps backing off). Polling pauses while the tab is hidden and resumes with an
 * immediate poll when it becomes visible. Returns a stop function.
 */
export function startPolling(
  run: () => Promise<PollResult>,
  opts: BackoffOpts = {},
  env: PollEnv = browserPollEnv,
): () => void {
  let stopped = false;
  let attempt = 0;
  let lastKey: string | null = null;
  let timer: unknown;
  let pending = false;
  let waiting = false; // true when paused because hidden

  const schedule = () => {
    if (stopped) return;
    if (env.isHidden()) {
      waiting = true;
      return;
    }
    timer = env.setTimeout(() => {
      if (env.isHidden()) waiting = true;
      else void tick();
    }, nextPollDelay(attempt++, opts));
  };
  const tick = async () => {
    if (stopped || pending) return;
    pending = true;
    try {
      const r = await run();
      if (r === "stop") {
        stopped = true;
        off();
      } else {
        if (r.key !== lastKey) attempt = 0;
        lastKey = r.key;
      }
    } catch {
      /* keep backing off */
    } finally {
      pending = false;
    }
    schedule();
  };
  let off: () => void = () => {};
  off = env.onVisibility(() => {
    if (stopped || env.isHidden() || !waiting) return;
    waiting = false;
    void tick();
  });
  void tick();
  return () => {
    stopped = true;
    env.clearTimeout(timer);
    off();
  };
}
