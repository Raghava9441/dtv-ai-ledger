#!/usr/bin/env node
/**
 * Builds the installable plugin zip for Claude Code.
 *
 * Usage:  node tools/build-zip.mjs
 * Output: dist/dtv-ai-ledger-plugin.zip
 *
 * Two things about this are not optional, and both were learned by having an upload rejected:
 *
 * 1. THE PLUGIN MUST BE AT THE ZIP ROOT. Claude Code expects to find `.claude-plugin/plugin.json`
 *    at the top level of the archive. Zipping the repository, or the marketplace folder that
 *    *contains* the plugin, puts it one level down and the upload is refused.
 *
 * 2. ENTRY PATHS MUST USE FORWARD SLASHES. PowerShell's Compress-Archive writes Windows
 *    backslashes into the entry names, which the uploader rejects as "a path with invalid
 *    characters". bsdtar -- shipped with Windows as C:\Windows\System32\tar.exe -- writes correct
 *    zip paths. Git Bash's own /usr/bin/tar is GNU tar, which cannot write zip at all, so this
 *    deliberately resolves System32 rather than trusting whatever `tar` is first on PATH.
 *
 * The script validates before packaging and verifies after, because every failure mode in this
 * plugin is silent at runtime: a broken hook does not block a tool call, it just records nothing,
 * and that surfaces weeks later as a pull request measured at 0%.
 */

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pluginDir = path.join(repoRoot, "dtv-ai-ledger");
const distDir = path.join(repoRoot, "dist");
const zipPath = path.join(distDir, "dtv-ai-ledger-plugin.zip");

const die = (message) => {
  console.error(`\n  FAILED: ${message}\n`);
  process.exit(1);
};
const ok = (message) => console.log(`  ok    ${message}`);

console.log("\nBuilding dtv-ai-ledger plugin zip\n");

// ---------------------------------------------------------------- validate

const REQUIRED = [".claude-plugin/plugin.json", "hooks/hooks.json"];
for (const rel of REQUIRED) {
  if (!existsSync(path.join(pluginDir, rel))) die(`missing ${rel} in ${pluginDir}`);
}
ok(`required files present`);

let manifest;
try {
  manifest = JSON.parse(readFileSync(path.join(pluginDir, ".claude-plugin", "plugin.json"), "utf8"));
} catch (error) {
  die(`plugin.json is not valid JSON: ${error.message}`);
}
if (!manifest.name) die("plugin.json has no name");
ok(`plugin.json parses -- ${manifest.name} v${manifest.version ?? "0.0.0"}`);

let hooks;
try {
  hooks = readFileSync(path.join(pluginDir, "hooks", "hooks.json"), "utf8");
  JSON.parse(hooks);
} catch (error) {
  die(`hooks.json is not valid JSON: ${error.message}`);
}

// A hook path written as a bare relative path, or with ${CLAUDE_PROJECT_DIR}, resolves to the
// consuming project rather than the installed plugin. It would load nothing and fail silently.
if (!hooks.includes("${CLAUDE_PLUGIN_ROOT}")) {
  die("hooks.json does not reference ${CLAUDE_PLUGIN_ROOT}; hook paths would resolve to the wrong directory");
}
if (hooks.includes("${CLAUDE_PROJECT_DIR}")) {
  die("hooks.json references ${CLAUDE_PROJECT_DIR}; inside a plugin that points at the consuming repo, not the plugin");
}
ok("hooks.json uses ${CLAUDE_PLUGIN_ROOT}");

// Every script a hook invokes must actually ship. A missing one is, again, silent.
const referenced = [...hooks.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)/g)].map((m) => m[1]);
const absent = referenced.filter((rel) => !existsSync(path.join(pluginDir, rel)));
if (absent.length) die(`hooks.json references missing file(s): ${absent.join(", ")}`);
ok(`${referenced.length} hook script(s) referenced, all present`);

// The scripts import each other; a missing sibling breaks at hook time, not at install time.
const scriptsDir = path.join(pluginDir, "scripts");
for (const required of ["ai-ledger-common.mjs", "ai-ledger-report.mjs", "ai-ledger-note-commit.mjs"]) {
  if (!existsSync(path.join(scriptsDir, required))) die(`scripts/${required} is missing`);
}
ok("shared scripts present");

// ---------------------------------------------------------------- stage

// Staged into a clean temp directory so the archive can never pick up dist/, .git/ or an editor's
// stray files, and so the plugin lands at the archive root.
const stage = mkdtempSync(path.join(tmpdir(), "ai-ledger-zip-"));
try {
  cpSync(pluginDir, stage, {
    recursive: true,
    filter: (src) => !/[\\/](\.git|node_modules|dist)$/.test(src),
  });
  ok(`staged at archive root (${stage})`);

  // ---------------------------------------------------------------- pack

  mkdirSync(distDir, { recursive: true });
  rmSync(zipPath, { force: true });

  const bsdtar =
    process.platform === "win32"
      ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
      : "tar";
  if (process.platform === "win32" && !existsSync(bsdtar)) {
    die(`bsdtar not found at ${bsdtar}. Do NOT substitute Compress-Archive -- it writes backslash paths the uploader rejects.`);
  }

  execFileSync(bsdtar, ["-a", "-c", "-f", zipPath, "."], { cwd: stage, stdio: "inherit" });
  ok(`packed ${path.relative(repoRoot, zipPath)}`);

  // ---------------------------------------------------------------- verify

  const listing = execFileSync(bsdtar, ["-tf", zipPath], { encoding: "utf8" })
    .split(/\r?\n/)
    .filter(Boolean)
    .map((e) => e.replace(/^\.\//, ""));

  const backslashed = listing.filter((e) => e.includes("\\"));
  if (backslashed.length) die(`archive contains backslash paths, upload will be rejected: ${backslashed[0]}`);
  ok("no backslash paths");

  if (!listing.includes(".claude-plugin/plugin.json")) {
    die(`.claude-plugin/plugin.json is not at the archive root. Entries: ${listing.slice(0, 5).join(", ")}`);
  }
  ok(".claude-plugin/plugin.json at archive root");

  const size = statSync(zipPath).size;
  console.log(`\n  ${listing.length} entries, ${(size / 1024).toFixed(1)} KB`);
  console.log(`\n  ${zipPath}\n`);
  console.log("  Upload this file in Claude Code: Settings -> Plugins -> install from zip.\n");
} finally {
  rmSync(stage, { recursive: true, force: true });
}
