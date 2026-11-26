import { watch, type FSWatcher } from "chokidar";

export interface DesiredStateWatcherOptions {
  debounceMs?: number;
  /** Optional unconditional fallback poll. Off by default: the reconcile engine's own 60s timer already re-checks everything, and this poll used to fire every 30s on top of it, roughly tripling the reconcile rate (each run spawning plugin children and writing audit entries) for no new information. */
  pollIntervalMs?: number;
}

export interface DesiredStateWatcherHandle {
  /** Programmatic trigger equivalent to a filesystem change (POST /nudge). */
  nudge: () => void;
  stop: () => Promise<void>;
}

/**
 * Watches wanfw_desired for changes (spec §7 triggers): chokidar watch with
 * a debounce so a burst of file writes collapses into one reconcile.
 * Filesystems where inotify-style events don't propagate reliably are
 * covered by the engine's own 60s timer (or an opt-in `pollIntervalMs`).
 * `nudge()` gives the status-socket's POST /nudge a matching trigger path.
 */
export function watchDesiredState(
  desiredDir: string,
  onChange: () => void,
  options: DesiredStateWatcherOptions = {},
): DesiredStateWatcherHandle {
  const debounceMs = options.debounceMs ?? 2_000;
  const pollIntervalMs = options.pollIntervalMs;

  let debounceTimer: NodeJS.Timeout | undefined;
  function scheduleChange(): void {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(onChange, debounceMs);
  }

  const watcher: FSWatcher = watch(desiredDir, {
    ignoreInitial: true,
    persistent: true,
  });
  watcher.on("add", scheduleChange);
  watcher.on("change", scheduleChange);
  watcher.on("unlink", scheduleChange);

  const pollTimer: NodeJS.Timeout | undefined = pollIntervalMs ? setInterval(onChange, pollIntervalMs) : undefined;

  return {
    nudge: () => scheduleChange(),
    stop: async () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      if (pollTimer) clearInterval(pollTimer);
      await watcher.close();
    },
  };
}
