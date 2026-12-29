#!/usr/bin/env node
/**
 * Report the human/AI split for a commit range, using the ledger written by
 * ai-ledger-record.mjs.
 *
 *   node ai-ledger-report.mjs [<range>] [--json]
 *
 * A line counts as AI only if it was committed byte-identical (whitespace
 * normalized) to something Claude wrote in that same file. Anything a human
 * rewrote afterwards therefore falls back to human — the conservative direction,
 * so this under-claims AI rather than over-claiming it.
 *
 * Files with no ledger entries at all (committed before the hook existed, or by
 * someone else) are reported as UNMEASURED rather than silently counted as
 * human, which would otherwise understate AI across a long-lived branch.
 *
 * Lines too short to fingerprint (closing braces, blank lines) are reported
 * separately as "trivial" instead of being guessed at.
 *
 * Pass --from-notes to source the ledger from refs/notes/ai-ledger (walking
 * every commit in <range> via `git notes show`) instead of the local
 * <git-dir>/ai-ledger.jsonl file. This is the CI-portable path: a fresh
 * checkout has no local ledger, but notes travel with `git fetch` once
 * pushed (see ai-ledger-note-commit.mjs and ai-ledger-note-remap-squash.mjs).
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { hash, isSignificant, NOTES_REF, normalize } from "./ai-ledger-common.mjs";

/** Integration branches to try as the default base, nearest ancestor wins. */
const BASE_CANDIDATES = ["origin/devdeploy/future", "devdeploy/future", "origin/master", "master", "origin/main", "main"];

const git = (args) => {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

const loadLedger = () => {
  const gitDir = git(["rev-parse", "--absolute-git-dir"]);
  const byFile = new Map();
  if (!gitDir) return byFile;

  let contents = "";
  try {
    contents = readFileSync(path.join(gitDir, "ai-ledger.jsonl"), "utf8");
  } catch {
    return byFile;
  }

  for (const line of contents.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const { h, f } = JSON.parse(line);
      if (!byFile.has(f)) byFile.set(f, new Map());
      const counts = byFile.get(f);
      counts.set(h, (counts.get(h) ?? 0) + 1);
    } catch {
      // Skip malformed rows rather than abandoning the whole ledger.
    }
  }
  return byFile;
};

/**
 * Same shape as loadLedger(), but sourced from git notes across every commit
 * in `range` instead of the local file. Also returns how many of those
 * commits actually had a note, so the caller can judge how much to trust
 * "not in the ledger" as a genuine human-only signal versus a coverage gap.
 */
const loadLedgerFromNotes = (range) => {
  const byFile = new Map();
  const commits = git(["rev-list", range]).split(/\r?\n/).filter(Boolean);

  let commitsWithNotes = 0;
  for (const commit of commits) {
    const raw = git(["notes", "--ref", NOTES_REF, "show", commit]);
    if (!raw) continue;
    commitsWithNotes += 1;
    try {
      const { entries } = JSON.parse(raw);
      for (const entry of entries ?? []) {
        // Two spellings in the wild, and reading only one silently yields 0%.
        // The `ai-ledger/1.1.0` recorder writes line_hash/file_path; notes written by the
        // earlier recorder use the short h/f. The HASHES are identical either way -- both
        // sides compute sha256(normalize(line)).slice(0, 16) over the same normalise rules --
        // so accepting both key names is all that is needed to read either generation.
        const h = entry.h ?? entry.line_hash;
        const f = entry.f ?? entry.file_path;
        if (!h || !f) continue;
        if (!byFile.has(f)) byFile.set(f, new Map());
        const counts = byFile.get(f);
        counts.set(h, (counts.get(h) ?? 0) + 1);
      }
    } catch {
      // Skip an unparsable note rather than abandoning the whole range.
    }
  }

  return { byFile, totalCommits: commits.length, commitsWithNotes };
};

/**
 * The nearest integration branch this HEAD descends from. Picking the candidate
 * with the fewest commits ahead avoids reporting across an entire release
 * branch's history when the feature actually forked from somewhere closer.
 */
const detectBase = () => {
  let best = null;
  for (const candidate of BASE_CANDIDATES) {
    if (!git(["rev-parse", "--verify", "--quiet", candidate])) continue;
    const ahead = Number(git(["rev-list", "--count", `${candidate}..HEAD`]));
    if (!Number.isFinite(ahead)) continue;
    if (best === null || ahead < best.ahead) best = { candidate, ahead };
  }
  return best?.candidate ?? null;
};

const resolveRange = (requested) => {
  if (requested) return requested.includes("..") ? requested : `${requested}^..${requested}`;
  const base = detectBase();
  return base ? `${base}..HEAD` : "HEAD~1..HEAD";
};

/** Unix time from which this repo has been tracked, or null if never. */
const loadEpoch = () => {
  const gitDir = git(["rev-parse", "--absolute-git-dir"]);
  if (!gitDir) return null;
  try {
    const value = Number(readFileSync(path.join(gitDir, "ai-ledger-epoch"), "utf8").trim());
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
};

/**
 * A file is measurable when the ledger was already running the first time this
 * range touched it. Without that check, "the human wrote all of it" and "this
 * predates the hook" are indistinguishable, and honest reporting has to treat
 * both as unknown.
 */
const isMeasurable = (range, file, epoch) => {
  if (epoch === null) return false;
  const stamps = git(["log", "--format=%ct", range, "--", file]).split(/\r?\n/).filter(Boolean);
  const earliest = Number(stamps[stamps.length - 1]);
  return Number.isFinite(earliest) && earliest >= epoch;
};

/**
 * @param forceMeasured - Notes mode has its own coverage signal (commitsWithNotes
 *   vs totalCommits in the range) instead of the local epoch marker, so when the
 *   whole range's commits were all noted, a file absent from the ledger genuinely
 *   means "no AI-claimed lines", not "unknown" -- pass true to skip epoch gating.
 */
const collect = (range, ledger, epoch, forceMeasured = false) => {
  const diff = git(["diff", "--unified=0", "--no-color", "--no-ext-diff", range]);
  const byFile = new Map();
  /**
   * Remaining AI credit per hash. Claude writing `return null;` once does not make
   * every later copy of that line AI-authored, so each ledgered occurrence is spent
   * at most once and duplicates beyond it fall through to human.
   */
  const budget = new Map();
  let current = null;

  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      current = target === "/dev/null" ? null : target.replace(/^b\//, "");
      continue;
    }
    if (!current || !line.startsWith("+") || line.startsWith("+++")) continue;

    if (!byFile.has(current)) {
      const measured = forceMeasured || ledger.has(current) || isMeasurable(range, current, epoch);
      byFile.set(current, { ai: 0, human: 0, trivial: 0, unmeasured: 0, measured });
    }
    const bucket = byFile.get(current);
    const normalized = normalize(line.slice(1));

    if (!isSignificant(normalized)) {
      bucket.trivial += 1;
      continue;
    }
    if (!bucket.measured) {
      bucket.unmeasured += 1;
      continue;
    }

    const key = `${current}\u0000${hash(normalized)}`;
    if (!budget.has(key)) budget.set(key, ledger.get(current)?.get(hash(normalized)) ?? 0);
    const remaining = budget.get(key);

    if (remaining > 0) {
      budget.set(key, remaining - 1);
      bucket.ai += 1;
    } else {
      bucket.human += 1;
    }
  }
  return byFile;
};

const fromNotes = process.argv.includes("--from-notes");
const range = resolveRange(process.argv.slice(2).find((arg) => !arg.startsWith("--")));

let ledger;
let epoch = null;
let noteCoverage = null;
let byFile;

if (fromNotes) {
  const loaded = loadLedgerFromNotes(range);
  ledger = loaded.byFile;
  noteCoverage = { total: loaded.totalCommits, withNotes: loaded.commitsWithNotes };
  // Only skip epoch gating when every commit in range had a note -- partial
  // coverage falls back to the cautious per-file behavior (ledger.has(file)
  // still measures files notes actually claimed something in).
  const fullCoverage = loaded.totalCommits > 0 && loaded.commitsWithNotes === loaded.totalCommits;
  byFile = collect(range, ledger, epoch, fullCoverage);
} else {
  ledger = loadLedger();
  epoch = loadEpoch();
  byFile = collect(range, ledger, epoch);
}

const totals = { ai: 0, human: 0, trivial: 0, unmeasured: 0 };
for (const bucket of byFile.values()) {
  totals.ai += bucket.ai;
  totals.human += bucket.human;
  totals.trivial += bucket.trivial;
  totals.unmeasured += bucket.unmeasured;
}
const attributed = totals.ai + totals.human;
const aiPercent = attributed === 0 ? 0 : Math.round((totals.ai / attributed) * 1000) / 10;
const coverage = attributed + totals.unmeasured === 0 ? 0 : Math.round((attributed / (attributed + totals.unmeasured)) * 1000) / 10;

if (process.argv.includes("--json")) {
  console.log(
    JSON.stringify(
      {
        range,
        source: fromNotes ? "notes" : "local-file",
        ...(noteCoverage ? { commit_coverage: noteCoverage } : {}),
        ...totals,
        attributed,
        ai_percent: aiPercent,
        coverage_percent: coverage,
      },
      null,
      2
    )
  );
} else {
  console.log(`\nRange: ${range}${fromNotes ? " (source: git notes)" : ""}`);
  if (noteCoverage) {
    console.log(`Commit note coverage: ${noteCoverage.withNotes}/${noteCoverage.total} commits had a note.`);
  }
  if (ledger.size === 0) console.log("WARNING: ledger is empty — nothing in this range can be attributed.\n");

  const measured = [...byFile.entries()].filter(([, b]) => b.measured);
  const unmeasured = [...byFile.entries()].filter(([, b]) => !b.measured && b.unmeasured > 0);

  for (const [file, bucket] of measured.sort((a, b) => b[1].ai + b[1].human - (a[1].ai + a[1].human))) {
    console.log(`  ${file}`);
    console.log(`    ai ${bucket.ai}   human ${bucket.human}   trivial ${bucket.trivial}`);
  }

  if (unmeasured.length > 0) {
    console.log(`\n  UNMEASURED — no ledger data, authorship unknown (NOT counted as human):`);
    for (const [file, bucket] of unmeasured.sort((a, b) => b[1].unmeasured - a[1].unmeasured)) {
      console.log(`    ${file}  (${bucket.unmeasured} lines)`);
    }
  }

  console.log(`\n  TOTAL   ai ${totals.ai}   human ${totals.human}   trivial ${totals.trivial} (excluded)`);
  console.log(`  AI share of attributable lines: ${aiPercent}%`);
  console.log(`  Ledger coverage: ${coverage}% of significant lines (${totals.unmeasured} unmeasured)\n`);
}
