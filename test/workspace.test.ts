import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { ConfinementError, listFiles, getFile, resolveInside, putFile } from "../src/workspace.ts";

const limits = DEFAULT_CONFIG.workspace;

function sandbox(t: { after: (fn: () => void) => void }): { root: string; outside: string } {
  const base = mkdtempSync(join(tmpdir(), "runq-ws-"));
  const root = join(base, "workspace");
  const outside = join(base, "outside");
  mkdirSync(root);
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), "secret");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { root, outside };
}

test("a file round trips inside the workspace, in nested folders", (t) => {
  const { root } = sandbox(t);
  putFile(root, "notes/day-1/plan.md", "# Plan", limits);
  assert.equal(getFile(root, "notes/day-1/plan.md", limits).text, "# Plan");
  assert.deepEqual(listFiles(root), ["notes/day-1/plan.md"]);
});

test("absolute, drive, dot, empty and hidden paths are refused", (t) => {
  const { root } = sandbox(t);
  const bad = ["/etc/passwd", "\\windows\\x", "C:\\x.txt", "c:/x.txt", "../outside/secret.txt", "a/../b", "./a", "a//b", ".env", "a/.hidden", "", "a/", "a/."];
  for (const path of bad) assert.throws(() => resolveInside(root, path, limits), ConfinementError, JSON.stringify(path));
});

test("restricted characters, long names and deep paths are refused", (t) => {
  const { root } = sandbox(t);
  for (const path of ["a b.txt", "a\\b", "a:b", "a*.txt", "tab\t.txt", "caf\u00e9.txt", "x".repeat(65), "a\0b"]) {
    assert.throws(() => resolveInside(root, path, limits), ConfinementError, JSON.stringify(path));
  }
  assert.throws(() => resolveInside(root, "a/b/c/d/e.txt", limits), /deeper/);
  assert.doesNotThrow(() => resolveInside(root, "a/b/c/d.txt", limits));
});

test("a symlinked file or folder is refused, wherever it sits in the path", (t) => {
  const { root, outside } = sandbox(t);
  symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
  symlinkSync(outside, join(root, "linked-dir"));
  mkdirSync(join(root, "real"));
  symlinkSync(outside, join(root, "real", "inner"));
  for (const path of ["link.txt", "linked-dir/secret.txt", "linked-dir/new.txt", "real/inner/secret.txt"]) {
    assert.throws(() => getFile(root, path, limits), /symlinks are refused/, path);
    assert.throws(() => putFile(root, path, "x", limits), /symlinks are refused/, path);
  }
  assert.equal(existsSync(join(outside, "new.txt")), false);
  assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "secret");
});

test("a file larger than the cap is refused", (t) => {
  const { root } = sandbox(t);
  const small = { ...limits, maxFileBytes: 10 };
  putFile(root, "ok.txt", "1234567890", small);
  assert.throws(() => putFile(root, "big.txt", "12345678901", small), /larger than/);
  assert.throws(() => putFile(root, "wide.txt", "\u00e9\u00e9\u00e9\u00e9\u00e9\u00e9", small), /larger than/, "counted in bytes");
});

test("the total size and file count are capped, and overwriting does not double count", (t) => {
  const { root } = sandbox(t);
  const tight = { ...limits, maxTotalBytes: 20, maxFiles: 2 };
  putFile(root, "a.txt", "0123456789", tight);
  putFile(root, "a.txt", "0123456789", tight);
  putFile(root, "b.txt", "0123456789", tight);
  assert.throws(() => putFile(root, "c.txt", "x", tight), /already holds 2 files/);
  assert.throws(() => putFile(root, "b.txt", "0123456789ABC", tight), /would exceed/);
  putFile(root, "b.txt", "short", tight);
});

test("reads are truncated with a note", (t) => {
  const { root } = sandbox(t);
  putFile(root, "long.txt", "x".repeat(100), limits);
  const read = getFile(root, "long.txt", { ...limits, maxReadBytes: 10 });
  assert.equal(read.truncated, true);
  assert.match(read.text, /^x{10}\n\[truncated: showing the first 10 of 100 bytes\]$/);
  assert.equal(getFile(root, "long.txt", limits).truncated, false);
});

test("reading a folder or a missing file fails", (t) => {
  const { root } = sandbox(t);
  mkdirSync(join(root, "dir"));
  assert.throws(() => getFile(root, "dir", limits), /not a file/);
  assert.throws(() => getFile(root, "missing.txt", limits));
});
