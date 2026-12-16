import type { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { systemClock } from "./clock.ts";
import type { Clock } from "./clock.ts";
import { mergeConfig } from "./config.ts";
import type { Config } from "./config.ts";
import { openDb } from "./db.ts";

/** Everything a function needs: the database, the numbers, the clock and the data folder. */
export interface App {
  db: DatabaseSync;
  cfg: Config;
  clock: Clock;
  home: string;
  close(): void;
}

export interface AppOptions {
  home: string;
  clock?: Clock;
  config?: Partial<Config>;
}

export function openApp(opts: AppOptions): App {
  mkdirSync(join(opts.home, "agents"), { recursive: true });
  mkdirSync(join(opts.home, "archive"), { recursive: true });
  const db = openDb(join(opts.home, "queue.db"));
  return {
    db,
    cfg: mergeConfig(opts.config),
    clock: opts.clock ?? systemClock,
    home: opts.home,
    close: () => db.close(),
  };
}
