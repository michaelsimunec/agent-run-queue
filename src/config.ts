// Every number the queue uses lives here and can be overridden per app.
export interface Config {
  /** How long a claim holds a turn before the sweep may take it back. */
  leaseMs: number;
  /** How often a busy worker extends its lease. */
  heartbeatMs: number;
  /** After this long past run-after, any fitting runner may take a turn. */
  graceMs: number;
  /** How long a conversation prefers the runner its session last ran on. */
  stickyMs: number;
  /** A runner seen within this window counts as live for placement. */
  liveMs: number;
  /** A runner silent for this long is marked down. */
  downAfterMs: number;
  maxAttempts: number;
  /** Delay before a failed attempt becomes claimable again. */
  retryDelayMs: number;
  /** Agent turns allowed after each human message in a group. */
  hopCap: number;
  /** Tokens a chat may use per day. */
  dailyBudget: number;
  dayMs: number;
  /** Schedules may not fire more often than this. */
  minScheduleIntervalMs: number;
  approvalTtlMs: number;
  maxMessageChars: number;
  recentMessages: number;
  workspace: {
    maxFileBytes: number;
    maxTotalBytes: number;
    maxFiles: number;
    maxDepth: number;
    maxReadBytes: number;
  };
}

export const DEFAULT_CONFIG: Config = {
  leaseMs: 60_000,
  heartbeatMs: 20_000,
  graceMs: 15_000,
  stickyMs: 30 * 60_000,
  liveMs: 30_000,
  downAfterMs: 90_000,
  maxAttempts: 3,
  retryDelayMs: 5_000,
  hopCap: 4,
  dailyBudget: 20_000,
  dayMs: 86_400_000,
  minScheduleIntervalMs: 2 * 3_600_000,
  approvalTtlMs: 24 * 3_600_000,
  maxMessageChars: 8_000,
  recentMessages: 20,
  workspace: {
    maxFileBytes: 64 * 1024,
    maxTotalBytes: 1024 * 1024,
    maxFiles: 100,
    maxDepth: 4,
    maxReadBytes: 8 * 1024,
  },
};

export function mergeConfig(over: Partial<Config> = {}): Config {
  return { ...DEFAULT_CONFIG, ...over, workspace: { ...DEFAULT_CONFIG.workspace, ...over.workspace } };
}
