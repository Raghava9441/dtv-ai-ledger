#!/usr/bin/env node
/**
 * post-commit hook — publish ledger entries recorded since the last commit as
 * a git note on the new commit.
 *
 * <git-dir>/ai-ledger.jsonl is never pushed or fetched by git (it is a plain
 * local file, not a git object), so a CI runner checking out a merged PR has
 * no way to see it. Git notes ARE a real, push/fetchable git object type, so
 * copying each commit's new ledger entries onto a note is what makes the data
 * transportable to CI. This hook does not change what PostToolUse records; it
 * only republishes a slice of it onto refs/notes/ai-ledger.
 *
 * Entries are only attached to a commit if their file is actually part of
 * that commit's diff. If several edits pile up before any commit happens
 * (e.g. editing files A and B, then committing only A), the entries for B
 * stay pending rather than being wrongly swept onto A's note -- they wait
 * for whichever future commit actually includes B.
 *
 * Exits 0 unconditionally — a note-publishing problem must never block a commit.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NOTES_REF } from "./ai-ledger-common.mjs";

const git = (args) => {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

const main = () => {
  const gitDir = git(["rev-parse", "--absolute-git-dir"]);
  if (!gitDir) return;

  const ledgerPath = path.join(gitDir, "ai-ledger.jsonl");
  const cursorPath = path.join(gitDir, "ai-ledger-note-cursor");
  const pendingPath = path.join(gitDir, "ai-ledger-note-pending.json");

  let contents = "";
  try {
    contents = readFileSync(ledgerPath, "utf8");
  } catch {
    contents = ""; // No ledger yet -- still need to check pending below.
  }

  let cursor = 0;
  try {
    cursor = Number(readFileSync(cursorPath, "utf8").trim()) || 0;
  } catch {
    cursor = 0;
  }
  if (cursor > contents.length) cursor = 0; // ledger was reset/rewritten; start over rather than throw

  const newEntries =
    cursor >= contents.length
      ? []
      : contents
          .slice(cursor)
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            try {
              return JSON.parse(line);
            } catch {
              return null; // Skip a malformed row rather than losing the whole batch.
            }
          })
          .filter(Boolean);

  // Advance the read-cursor unconditionally -- these raw lines have now been
  // read into the pending buffer below, regardless of whether they end up
  // consumed by this commit or carried forward to a future one.
  writeFileSync(cursorPath, String(contents.length));

  let pending = [];
  try {
    pending = JSON.parse(readFileSync(pendingPath, "utf8"));
  } catch {
    pending = [];
  }
  pending = pending.concat(newEntries);

  if (pending.length === 0) return;

  const head = git(["rev-parse", "HEAD"]);
  if (!head) return;

  // --root: diff-tree compares a commit against its parent, so a parentless root commit would
  // otherwise report no files at all -- the repo's very first commit would never get a note, and
  // its entries would sit in the pending buffer until some later commit touched the same file and
  // silently claimed them. The flag makes git diff a root commit against the empty tree instead,
  // and changes nothing for a commit that has a parent.
  //
  // Merge commits still report no files here, and that is correct: a merge introduces no newly
  // authored lines, so their entries rightly stay pending.
  const changedFiles = new Set(git(["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", head]).split(/\r?\n/).filter(Boolean));

  const consumed = pending.filter((e) => changedFiles.has(e.f));
  const remaining = pending.filter((e) => !changedFiles.has(e.f));

  // Carry forward whatever this commit didn't touch, for a future commit.
  writeFileSync(pendingPath, JSON.stringify(remaining));

  if (consumed.length === 0) return;

  const note = JSON.stringify({ commit: head, entries: consumed });

  // `git notes add -m <content>` puts the note on the command line, which on
  // Windows blows past the ~8K character limit for anything but a handful of
  // entries (spawnSync throws ENAMETOOLONG). Writing to a temp file and using
  // `-F <file>` avoids the limit regardless of note size.
  const tmpDir = mkdtempSync(path.join(tmpdir(), "ai-ledger-note-"));
  const notePath = path.join(tmpDir, "note.json");
  try {
    writeFileSync(notePath, note);
    git(["notes", "--ref", NOTES_REF, "add", "-f", "-F", notePath, head]);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
};

try {
  main();
} catch {
  // Intentionally silent: a hook that throws must never block a commit.
}
process.exit(0);
