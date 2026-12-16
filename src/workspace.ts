import {
  closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";

type Limits = Config["workspace"];

const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const MAX_SEGMENT = 64;

export class ConfinementError extends Error {}

/**
 * Turns an agent-supplied relative path into a real path inside root, or throws.
 * Every part that already exists is checked, so a symlink anywhere on the way is refused.
 */
export function resolveInside(root: string, rel: string, limits: Limits): string {
  if (typeof rel !== "string" || rel.length === 0 || rel.length > 200) throw new ConfinementError("path must be 1 to 200 characters");
  if (rel.startsWith("/") || rel.startsWith("\\") || /^[A-Za-z]:/.test(rel)) throw new ConfinementError("absolute paths are refused");
  const parts = rel.split("/");
  if (parts.length > limits.maxDepth) throw new ConfinementError(`path is deeper than ${limits.maxDepth} levels`);
  for (const part of parts) {
    if (part === "" ) throw new ConfinementError("empty path segment");
    if (part === "." || part === "..") throw new ConfinementError("dot segments are refused");
    if (part.startsWith(".")) throw new ConfinementError("hidden files are refused");
    if (part.length > MAX_SEGMENT || !SEGMENT.test(part)) throw new ConfinementError(`restricted characters in segment: ${part}`);
  }
  const base = realpathSync(root);
  let current = base;
  for (const part of parts) {
    current = join(current, part);
    let info;
    try {
      info = lstatSync(current);
    } catch {
      break;
    }
    if (info.isSymbolicLink()) throw new ConfinementError(`symlinks are refused: ${part}`);
  }
  return join(base, ...parts);
}

interface Usage {
  files: number;
  bytes: number;
}

function usage(dir: string): Usage {
  const total: Usage = { files: 0, bytes: 0 };
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const inner = usage(full);
      total.files += inner.files;
      total.bytes += inner.bytes;
    } else if (entry.isFile()) {
      total.files += 1;
      total.bytes += lstatSync(full).size;
    }
  }
  return total;
}

function sizeOf(path: string): number | null {
  try {
    const info = lstatSync(path);
    return info.isFile() ? info.size : null;
  } catch {
    return null;
  }
}

export function putFile(root: string, rel: string, content: string, limits: Limits): void {
  const target = resolveInside(root, rel, limits);
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > limits.maxFileBytes) throw new ConfinementError(`file is larger than ${limits.maxFileBytes} bytes`);
  const used = usage(realpathSync(root));
  const existing = sizeOf(target);
  if (existing === null && used.files + 1 > limits.maxFiles) throw new ConfinementError(`workspace already holds ${limits.maxFiles} files`);
  if (used.bytes - (existing ?? 0) + bytes > limits.maxTotalBytes) throw new ConfinementError(`workspace would exceed ${limits.maxTotalBytes} bytes`);
  const parts = rel.split("/");
  let dir = realpathSync(root);
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part);
    mkdirSync(dir, { recursive: true });
    if (lstatSync(dir).isSymbolicLink()) throw new ConfinementError("symlinks are refused");
  }
  writeFileSync(target, content);
}

export interface ReadResult {
  text: string;
  truncated: boolean;
}

export function getFile(root: string, rel: string, limits: Limits): ReadResult {
  const target = resolveInside(root, rel, limits);
  const info = lstatSync(target);
  if (!info.isFile()) throw new ConfinementError("not a file");
  const fd = openSync(target, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, limits.maxReadBytes);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, 0);
    const truncated = size > length;
    const text = buffer.toString("utf8");
    return { text: truncated ? `${text}\n[truncated: showing the first ${length} of ${size} bytes]` : text, truncated };
  } finally {
    closeSync(fd);
  }
}

export function listFiles(root: string): string[] {
  const base = realpathSync(root);
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) walk(join(dir, entry.name), `${prefix}${entry.name}/`);
      else if (entry.isFile()) out.push(`${prefix}${entry.name}`);
    }
  };
  walk(base, "");
  return out;
}
