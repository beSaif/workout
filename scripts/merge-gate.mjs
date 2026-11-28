#!/usr/bin/env node
// merge-gate: the required GitHub check that decides whether a pull request may merge.
//
//  1. Irreversible-change detection (on opened / synchronize / reopened, i.e. when the code
//     changes): Vercel config, env files, migrations, DNS, new env vars, KV/Redis/Blob deletes
//     and domain/DNS API calls. A hit adds the `needs-saif` label and one PR comment.
//  2. Gate (every event), from LIVE API state: fail while `needs-saif` is on the PR; agent PRs
//     (`claude/*` head branch, or auto-merge enabled) need a `forge/verify` success status on
//     the current head SHA.
//  3. Fast track (every event, when the PR has the `fast` label): fastTrackEligibility on the
//     live diff; a `fast` PR that does not qualify fails (outcome fast-ineligible). smoke.yml
//     asks `fast-check` the same question to decide whether to run Chromium only.
//
// Plain Node ESM, no dependencies: the workflow runs it without installing the app. The pure
// functions are exported for src/test/merge-gate.test.ts. Every failure names the root-cause
// fix (docs/agent-rules.md). Run `node scripts/merge-gate.mjs --help` for the CLI.

import { execFileSync } from "node:child_process"
import { appendFileSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const LABEL = "needs-saif"
export const MARKER = "<!-- merge-gate -->"
export const VERIFY_CONTEXT = "forge/verify"
export const FORGE_COMMAND = "~/.hermes/profiles/forge/scripts/forge_merge_if_green.sh workout <pr>"
export const IRREVERSIBLE_NOTICE =
  "Irreversible change: this PR never auto-merges. Saif reviews it; removing the `needs-saif` label approves this revision (a new push re-runs the check)."
/** Events on which the code changed, so detection runs. */
export const DETECT_ACTIONS = ["opened", "synchronize", "reopened"]

/**
 * @typedef {{ oldPath: string | null, newPath: string | null, added: string[], removed: string[] }} FileDiff
 * `oldPath` is null for an added file, `newPath` null for a deleted one.
 */

// ---------------------------------------------------------------------------------------------
// Diff parsing
// ---------------------------------------------------------------------------------------------

/** Undo git's C-style quoting of a path ("a/caf\303\251" -> a/café). */
function unquote(p) {
  if (!p.startsWith('"')) return p
  const bytes = []
  const s = p.slice(1, -1)
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== "\\") {
      bytes.push(...Buffer.from(s[i]))
      continue
    }
    const n = s[++i]
    if (/[0-7]/.test(n)) {
      bytes.push(parseInt(s.slice(i, i + 3), 8))
      i += 2
    } else {
      bytes.push(({ n: 10, t: 9, r: 13, b: 8, f: 12, v: 11, a: 7 })[n] ?? n.charCodeAt(0))
    }
  }
  return Buffer.from(bytes).toString("utf8")
}

/** "a/foo" -> "foo"; "/dev/null" -> null. */
function stripPrefix(p) {
  const s = unquote(p.trim())
  if (s === "/dev/null") return null
  return s.replace(/^[ab]\//, "")
}

/**
 * Parse a unified git diff (`gh pr diff`) into per-file added and removed lines.
 * @param {string} diff
 * @returns {FileDiff[]}
 */
export function parseDiff(diff) {
  /** @type {FileDiff[]} */
  const files = []
  /** @type {FileDiff | null} */
  let cur = null
  let inHunk = false
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      inHunk = false
      cur = { oldPath: null, newPath: null, added: [], removed: [] }
      files.push(cur)
      // Fallback for binary or mode-only changes, which have no ---/+++ lines.
      const rest = line.slice("diff --git ".length)
      const quoted = rest.match(/^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|\S+)$/)
      if (rest.startsWith('"') && quoted) {
        cur.oldPath = stripPrefix(quoted[1])
        cur.newPath = stripPrefix(quoted[2])
      } else {
        // "a/<p> b/<p>": both halves are the same path unless the file was renamed, in which
        // case "rename from/to" below overrides this.
        const len = (rest.length - 5) / 2
        const p = Number.isInteger(len) ? rest.slice(2, 2 + len) : rest.slice(2)
        cur.oldPath = p
        cur.newPath = p
      }
      continue
    }
    if (!cur) continue
    if (!inHunk) {
      if (line.startsWith("@@")) inHunk = true
      else if (line.startsWith("--- ")) cur.oldPath = stripPrefix(line.slice(4))
      else if (line.startsWith("+++ ")) cur.newPath = stripPrefix(line.slice(4))
      else if (line.startsWith("rename from ") || line.startsWith("copy from "))
        cur.oldPath = unquote(line.replace(/^(rename|copy) from /, ""))
      else if (line.startsWith("rename to ") || line.startsWith("copy to "))
        cur.newPath = unquote(line.replace(/^(rename|copy) to /, ""))
      else if (line.startsWith("new file mode")) cur.oldPath = null
      else if (line.startsWith("deleted file mode")) cur.newPath = null
      continue
    }
    if (line.startsWith("@@")) continue
    if (line.startsWith("+")) cur.added.push(line.slice(1))
    else if (line.startsWith("-")) cur.removed.push(line.slice(1))
  }
  return files
}

/**
 * Every path a diff touches: old and new names of renamed files, deleted files included.
 * @param {FileDiff[]} files
 * @returns {string[]}
 */
export function changedPaths(files) {
  const out = new Set()
  for (const f of files) {
    if (f.oldPath) out.add(f.oldPath)
    if (f.newPath) out.add(f.newPath)
  }
  return [...out]
}

// ---------------------------------------------------------------------------------------------
// Detection rules
// ---------------------------------------------------------------------------------------------

/**
 * Reasons a changed path alone makes a PR irreversible (deploy config, secrets, data
 * migrations, DNS). Empty if none.
 * @param {string} p
 * @returns {string[]}
 */
export function pathReasons(p) {
  const base = path.posix.basename(p)
  const segments = p.split("/")
  const reasons = []
  if (base === "vercel.json" || base === "vercel.ts")
    reasons.push(`\`${p}\`: Vercel project config (routing, crons, headers, build) changes what production runs.`)
  if (segments.slice(0, -1).includes(".vercel"))
    reasons.push(`\`${p}\`: under \`.vercel/\` (project link / deployment settings).`)
  if (base === ".env" || base.startsWith(".env."))
    reasons.push(`\`${p}\`: env file; matching values must be set in Vercel by hand.`)
  if (/migrat(e|ion)/i.test(p)) reasons.push(`\`${p}\`: path mentions a migration; data migrations cannot be undone.`)
  if (base === "CNAME") reasons.push(`\`${p}\`: CNAME file (custom domain).`)
  if (segments.slice(0, -1).includes("dns")) reasons.push(`\`${p}\`: under \`dns/\` (DNS records).`)
  return reasons
}

/**
 * Paths whose added/removed lines are not scanned for env vars, deletes or domain calls:
 * tests, docs, agent skills, and this gate with its test (they quote every pattern).
 * Path rules still apply to them.
 * @param {string} p
 */
export function isExcludedFromContentScan(p) {
  const base = path.posix.basename(p)
  return (
    /\.(test|spec)\./.test(base) ||
    base.endsWith(".md") ||
    /^(e2e|tests|\.claude|docs)\//.test(p) ||
    p === "scripts/merge-gate.mjs" ||
    p === "src/test/merge-gate.test.ts"
  )
}

/**
 * Env var names a line reads via `process.env.NAME` or `process.env["NAME"]`.
 * @param {string} line
 * @returns {string[]}
 */
export function envVarsIn(line) {
  const names = []
  for (const m of line.matchAll(/process\.env(?:\.([A-Za-z_$][\w$]*)|\[\s*["'`]([A-Za-z_$][\w$]*)["'`]\s*\])/g))
    names.push(m[1] ?? m[2])
  return names
}

/** KV/Redis/Blob calls that delete data or change its lifetime. */
export const DESTRUCTIVE_METHODS = [
  "del",
  "unlink",
  "flushdb",
  "flushall",
  "hdel",
  "srem",
  "zrem",
  "lrem",
  "ltrim",
  "getdel",
  "rename",
  "expire",
  "persist",
]
const DESTRUCTIVE_RE = new RegExp(`\\.(${DESTRUCTIVE_METHODS.join("|")})\\(`)

/** Domain / DNS API markers. */
export const DOMAIN_MARKERS = ["/domains", "api.vercel.com", "api.cloudflare.com", "/zones/"]

/**
 * Local names under which a source file imports `del` from `@vercel/blob`
 * (`import { del }`, `import { del as remove }`).
 * @param {string} source
 * @returns {string[]}
 */
export function blobDelNames(source) {
  const names = []
  for (const m of source.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["']@vercel\/blob["']/g)) {
    for (const spec of m[1].split(",")) {
      const s = spec.trim().match(/^del(?:\s+as\s+([A-Za-z_$][\w$]*))?$/)
      if (s) names.push(s[1] ?? "del")
    }
  }
  return names
}

/**
 * Escape every regex metacharacter so `s` matches literally inside `new RegExp(...)`.
 * @param {string} s
 */
export function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function excerpt(line) {
  const t = line.trim()
  return t.length > 120 ? `${t.slice(0, 117)}...` : t
}

/**
 * Irreversible-change reasons for a PR diff. Empty means nothing irreversible was found.
 *
 * @param {object} input
 * @param {FileDiff[]} input.files Parsed diff (parseDiff).
 * @param {string[]} [input.paths] Changed paths from another source (e.g. the files API); merged with the diff's.
 * @param {(name: string) => boolean} input.isEnvKnown True if the env var name is referenced anywhere in the base branch tree.
 * @param {(path: string) => string | null} [input.headSource] The file's content at the PR head (null if unavailable), used to resolve `del` imported from `@vercel/blob`.
 * @returns {string[]}
 */
export function detectIrreversible({ files, paths = [], isEnvKnown, headSource = () => null }) {
  const reasons = []
  const seen = new Set()
  const add = (r) => {
    if (!seen.has(r)) {
      seen.add(r)
      reasons.push(r)
    }
  }

  for (const p of [...new Set([...changedPaths(files), ...paths])].sort()) for (const r of pathReasons(p)) add(r)

  for (const f of files) {
    const p = /** @type {string} */ (f.newPath ?? f.oldPath)
    if ((f.newPath && isExcludedFromContentScan(f.newPath)) || (!f.newPath && isExcludedFromContentScan(p))) continue

    // `del` from @vercel/blob: names imported in the head file, or in the changed lines themselves.
    let blobNames = null
    const resolveBlobNames = () => {
      if (blobNames) return blobNames
      const src = headSource(p)
      blobNames = { names: blobDelNames([src ?? "", ...f.added, ...f.removed].join("\n")), known: src !== null }
      return blobNames
    }

    for (const [verb, lines] of /** @type {const} */ ([
      ["adds", f.added],
      ["removes", f.removed],
    ])) {
      for (const line of lines) {
        for (const name of envVarsIn(line)) {
          if (!isEnvKnown(name))
            add(
              `\`${p}\`: ${verb} \`process.env.${name}\`, which nothing on the base branch references: a new env var someone must set in Vercel. (\`${excerpt(line)}\`)`,
            )
        }
        const d = line.match(DESTRUCTIVE_RE)
        if (d) add(`\`${p}\`: ${verb} a \`.${d[1]}(\` call (KV/Redis/Blob delete or destructive op). (\`${excerpt(line)}\`)`)

        if (/@vercel\/blob/.test(line) && blobDelNames(line).length)
          add(`\`${p}\`: ${verb} an import of \`del\` from \`@vercel/blob\` (deletes blobs). (\`${excerpt(line)}\`)`)
        else if (/(^|[^\w.$])[A-Za-z_$][\w$]*\s*\(/.test(line)) {
          const { names, known } = resolveBlobNames()
          for (const n of names) {
            if (new RegExp(`(^|[^\\w.$])${escapeRegExp(n)}\\s*\\(`).test(line))
              add(`\`${p}\`: ${verb} a \`${n}(\` call (\`del\` from \`@vercel/blob\`, deletes blobs). (\`${excerpt(line)}\`)`)
          }
          // Fail closed: a bare del( in a file whose head content could not be read.
          if (!known && !names.length && /(^|[^\w.$])del\s*\(/.test(line))
            add(
              `\`${p}\`: ${verb} a bare \`del(\` call and the file could not be read to rule out \`del\` from \`@vercel/blob\`. (\`${excerpt(line)}\`)`,
            )
        }

        const marker = DOMAIN_MARKERS.find((m) => line.includes(m))
        if (marker) add(`\`${p}\`: ${verb} a domain/DNS reference \`${marker}\`. (\`${excerpt(line)}\`)`)
      }
    }
  }
  return reasons
}

// ---------------------------------------------------------------------------------------------
// Fast track
// ---------------------------------------------------------------------------------------------
//
// A PR labelled `fast` takes a shorter path: smoke runs Chromium only and Forge runs a targeted
// verify. It qualifies only if this function says so; nobody decides it by hand. The gate and the
// smoke mode both run the BASE branch's copy of this file, so a PR cannot widen its own fast track.

export const FAST_LABEL = "fast"
export const FAST_MAX_FILES = 8
/** Added + removed text lines over the whole diff. */
export const FAST_MAX_LINES = 150

/** Paths a fast-track PR may touch (new and old names). Anything else takes the normal path. */
export const FAST_PATHS = [
  /^src\/components\/.+/,
  /^public\/.+/,
  /^src\/app\/(?:.+\/)?page\.tsx$/,
  /^src\/app\/(?:.+\/)?[^/]+\.css$/,
  /^\.claude\/skills\/verify-workout\/features\/[^/]+\.md$/,
]

/** Carve-outs from FAST_PATHS: the service worker, the PWA manifest, API routes, dev pages. */
export const FAST_EXCLUDED_PATHS = [
  /^public\/sw[^/]*\.js$/,
  /^public\/[^/]*\.webmanifest$/,
  /^public\/manifest[^/]*$/,
  /^src\/app\/api\//,
  /^src\/app\/dev\//,
]

/** Tokens no ADDED line of a fast-track PR may contain (server code, secrets, network, eval). */
export const FAST_RISKY_TOKENS = [
  "process.env",
  '"use server"',
  "'use server'",
  "dangerouslySetInnerHTML",
  "fetch(",
  "next/headers",
  "@vercel/",
  "eval(",
  "new Function(",
]
// A token ending in "(" also matches with whitespace before the paren (`fetch (url)`).
const FAST_RISKY_RES = FAST_RISKY_TOKENS.map((t) => ({
  token: t,
  re: new RegExp(t.endsWith("(") ? `${escapeRegExp(t.slice(0, -1))}\\s*\\(` : escapeRegExp(t)),
}))

/** @param {string} p */
export function isFastPath(p) {
  return FAST_PATHS.some((re) => re.test(p)) && !FAST_EXCLUDED_PATHS.some((re) => re.test(p))
}

const NORMAL_PATH = "use the normal path (remove the `fast` label)"

/**
 * Whether a PR qualifies for the fast track. Pure: the caller supplies the parsed diff and the
 * irreversible-change reasons (detectIrreversible) for the same diff.
 *
 * @param {object} input
 * @param {FileDiff[]} input.files Parsed diff (parseDiff).
 * @param {string[]} [input.paths] Changed paths from another source (the files API); merged with the diff's.
 * @param {string[]} [input.irreversible] detectIrreversible's reasons for this diff.
 * @returns {{ eligible: boolean, reasons: string[], stats: { files: number, lines: number } }}
 */
export function fastTrackEligibility({ files, paths = [], irreversible = [] }) {
  const reasons = []
  const all = [...new Set([...changedPaths(files), ...paths])].sort()
  const lines = files.reduce((n, f) => n + f.added.length + f.removed.length, 0)
  const stats = { files: all.length, lines }

  if (irreversible.length) {
    reasons.push(
      `The irreversible-change scan flagged ${irreversible.length} change(s), so this PR can never be fast-tracked: ${NORMAL_PATH}; Saif reviews it (\`${LABEL}\`).`,
      ...irreversible.map((r) => `Irreversible: ${r}`),
    )
  }
  if (all.length > FAST_MAX_FILES)
    reasons.push(
      `${all.length} changed paths, over the fast-track limit of ${FAST_MAX_FILES} (rename old names and binary files count): split the PR or ${NORMAL_PATH}.`,
    )
  if (lines > FAST_MAX_LINES)
    reasons.push(
      `${lines} changed lines (added + removed), over the fast-track limit of ${FAST_MAX_LINES}: split the PR or ${NORMAL_PATH}.`,
    )
  for (const p of all) {
    if (!isFastPath(p))
      reasons.push(
        `\`${p}\` is outside the fast-track allowlist (src/components/**, public/** except the service worker and manifest, src/app/**/page.tsx and src/app/**/*.css outside api/ and dev/, verify-workout features/*.md): ${NORMAL_PATH}, or move this file's change to its own PR.`,
      )
  }
  for (const f of files) {
    const p = /** @type {string} */ (f.newPath ?? f.oldPath)
    const hit = new Set()
    for (const line of f.added) {
      for (const { token, re } of FAST_RISKY_RES) {
        if (!hit.has(token) && re.test(line)) {
          hit.add(token)
          reasons.push(
            `\`${p}\`: adds \`${token}\` (server code, env, network or eval is never fast-tracked): ${NORMAL_PATH}. (\`${excerpt(line)}\`)`,
          )
        }
      }
    }
  }
  return { eligible: reasons.length === 0, reasons, stats }
}

/** The fix shown when a `fast` PR does not qualify. */
export const FAST_INELIGIBLE_FIX =
  "Fix: Remove the `fast` label: the PR then takes the normal path (full smoke matrix + full verify). Or shrink the change to fit the fast-track rules (docs/agent-rules.md)."

// ---------------------------------------------------------------------------------------------
// Gate decision
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {object} GateInput
 * @property {string[]} labels Live labels on the PR.
 * @property {string} headRef Head branch name.
 * @property {string} headSha Current head SHA.
 * @property {boolean} autoMergeEnabled GraphQL pullRequest.autoMergeRequest is set.
 * @property {string | null} verifyState State of the `forge/verify` commit status on headSha (null if missing).
 * @property {number | string} pr PR number, for the Forge command.
 * @property {string[]} [flaggedNow] Irreversible reasons found in this run (fails even if labelling failed).
 * @property {{ requested: boolean, eligible: boolean, reasons: string[] }} [fast] The `fast` label is on
 *   (requested) and fastTrackEligibility's verdict on the live diff.
 */

/**
 * Order: `needs-saif`, then `fast` + ineligible, then the agent / forge-verify rule. An eligible
 * fast PR is judged by the agent rule exactly like any other PR.
 * @param {GateInput} input
 * @returns {{ pass: boolean, decision: string, outcome: string, reasons: string[] }}
 */
export function decideGate({
  labels,
  headRef,
  headSha,
  autoMergeEnabled,
  verifyState,
  pr,
  flaggedNow = [],
  fast = { requested: false, eligible: true, reasons: [] },
}) {
  if (labels.includes(LABEL) || flaggedNow.length) {
    return {
      pass: false,
      decision: `fail: \`${LABEL}\``,
      outcome: "needs-saif",
      reasons: [
        `${IRREVERSIBLE_NOTICE} Fix: Saif reviews the change and removes the \`${LABEL}\` label, which re-runs this check; agents never remove it. If the label is wrong, fix the detection in scripts/merge-gate.mjs (with a test) rather than removing it.`,
        ...flaggedNow,
      ],
    }
  }

  if (fast.requested && !fast.eligible) {
    return {
      pass: false,
      decision: "fail: fast-ineligible",
      outcome: "fast-ineligible",
      reasons: [
        `The PR has the \`${FAST_LABEL}\` label but does not qualify for the fast track (\`merge-gate.mjs fast-check\` on the live diff):`,
        ...fast.reasons,
        FAST_INELIGIBLE_FIX,
      ],
    }
  }

  const why = []
  if (headRef.startsWith("claude/")) why.push(`head branch \`${headRef}\` is an agent branch (\`claude/*\`)`)
  if (autoMergeEnabled) why.push("auto-merge is enabled")
  if (!why.length) {
    return {
      pass: true,
      decision: "pass",
      outcome: "pass",
      reasons: [
        `Not an agent PR (head branch \`${headRef}\` is not \`claude/*\` and auto-merge is off), so no \`${VERIFY_CONTEXT}\` evidence is required. No \`${LABEL}\` label.`,
      ],
    }
  }

  if (verifyState === "success") {
    return {
      pass: true,
      decision: "pass",
      outcome: "pass",
      reasons: [`\`${VERIFY_CONTEXT}\` is \`success\` on head ${headSha} (required because ${why.join(" and ")}).`],
    }
  }

  const state = verifyState ?? "missing"
  return {
    pass: false,
    decision: `fail: \`${VERIFY_CONTEXT}\` ${state}`,
    outcome: "verify-missing",
    reasons: [
      `Commit status \`${VERIFY_CONTEXT}\` is ${state === "missing" ? "missing" : `\`${state}\``} on the current head ${headSha}; it must be \`success\` because ${why.join(" and ")}.`,
      `Fix: on Forge's host run \`${FORGE_COMMAND.replace("<pr>", String(pr))}\`. After \`ci\` and \`smoke\` pass it runs the verify-workout skill against this PR's Vercel preview, posts \`${VERIFY_CONTEXT}\` = success on the head SHA and enables auto-merge, which re-runs this check. Every new push needs a new verify run; never post the status by hand without a passing verify run.`,
    ],
  }
}

// ---------------------------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------------------------

/**
 * @param {string[]} reasons
 * @param {string} headSha
 */
export function renderComment(reasons, headSha) {
  return [
    MARKER,
    `### merge-gate: \`${LABEL}\``,
    "",
    IRREVERSIBLE_NOTICE,
    "",
    `Found in ${headSha.slice(0, 7)}:`,
    "",
    ...reasons.map((r) => `- ${r}`),
    "",
  ].join("\n")
}

/**
 * @param {{ pass: boolean, decision: string, reasons: string[] }} result
 * @param {{ pr: number | string, headSha: string, action: string, detection: string, fast?: FastSummary }} ctx
 */
export function renderSummary(result, ctx) {
  return [
    `## merge-gate: ${result.pass ? "✅" : "❌"} ${result.decision}`,
    "",
    `PR #${ctx.pr}, head ${ctx.headSha}, event \`${ctx.action}\`. Detection: ${ctx.detection}.`,
    "",
    ...result.reasons.map((r) => `- ${r}`),
    "",
    ...(ctx.fast ? [renderFastSection(ctx.fast)] : []),
  ].join("\n")
}

/**
 * @typedef {{ requested: boolean, eligible?: boolean, reasons?: string[], stats?: { files: number, lines: number } }} FastSummary
 */

/** The "Fast track" section of the job summary. @param {FastSummary} fast */
export function renderFastSection(fast) {
  if (!fast.requested)
    return ["### Fast track", "", `Not requested (no \`${FAST_LABEL}\` label): normal path.`, ""].join("\n")
  const s = fast.stats ?? { files: 0, lines: 0 }
  return [
    "### Fast track",
    "",
    `Requested (\`${FAST_LABEL}\` label). Eligible: ${fast.eligible ? "yes" : "no"}. ${s.files}/${FAST_MAX_FILES} paths, ${s.lines}/${FAST_MAX_LINES} changed lines.`,
    "",
    ...(fast.reasons ?? []).map((r) => `- ${r}`),
    "",
  ].join("\n")
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

export const HELP = `Usage:
  node scripts/merge-gate.mjs run    --repo <owner/name> --pr <number> --action <event action>
  node scripts/merge-gate.mjs detect --diff <file> [--base-dir <dir>]
  node scripts/merge-gate.mjs fast-check --diff <file|-> [--base-dir <dir> | --base-ref <ref>] [--json]
  node scripts/merge-gate.mjs fast-check --repo <owner/name> --pr <number> [--base-dir <dir>] [--json]
  node scripts/merge-gate.mjs --help

run      What .github/workflows/merge-gate.yml calls. Needs GH_TOKEN (or GITHUB_TOKEN) for gh.
         On --action opened|synchronize|reopened it scans the PR diff for irreversible changes;
         a hit adds the \`${LABEL}\` label and creates or updates one PR comment (marker
         ${MARKER}). Then, on every action, it reads the PR's live labels, head branch,
         head SHA, auto-merge state and the \`${VERIFY_CONTEXT}\` commit status, and exits 1 if:
           - the PR has the \`${LABEL}\` label (or this run flagged it), or
           - the PR has the \`${FAST_LABEL}\` label and the live diff is not fast-track eligible
             (see fast-check; judged on every action), or
           - the head branch is claude/* or auto-merge is enabled, and \`${VERIFY_CONTEXT}\`
             is not success on the current head SHA.
         Writes the decision to $GITHUB_STEP_SUMMARY when set.
         Env vars new to the PR are checked with \`git grep\` in --base-dir (default: the
         current directory), which must be a checkout of the base branch.

detect   Local dry run of the detection on a saved diff (e.g. \`gh pr diff 123 > pr.diff\` or
         \`git diff main... > pr.diff\`), run from a checkout of the PR head (head files are
         read from the current directory); prints the reasons and exits 1 if any. No API calls.
         Point --base-dir at a checkout of the base branch (e.g. a \`git worktree\` of main),
         or new env vars count as known.

fast-check
         Does the change qualify for the fast track (\`${FAST_LABEL}\` label)? Eligible only if ALL hold:
           - the irreversible-change scan (as in \`detect\`) finds nothing;
           - at most ${FAST_MAX_FILES} changed paths (rename old names and binary files count) and at
             most ${FAST_MAX_LINES} changed lines (added + removed);
           - every path is under src/components/**, public/** (not public/sw*.js,
             public/*.webmanifest, public/manifest*), src/app/**/page.tsx or src/app/**/*.css
             (not under src/app/api/ or src/app/dev/), or .claude/skills/verify-workout/features/*.md;
           - no added line contains ${FAST_RISKY_TOKENS.map((t) => `\`${t}\``).join(", ")}.
         --diff reads a saved diff (\`-\` = stdin) and head files from the current directory, e.g.
           git diff origin/main...HEAD | node scripts/merge-gate.mjs fast-check --diff - --base-ref origin/main
         --repo/--pr reads the live PR diff and files list through gh, like \`run\`.
         Prints the stats and every failed rule (--json: the result object). Exit 0 eligible,
         1 not eligible, 2 usage or I/O error. \`run\` fails a \`${FAST_LABEL}\` PR that is not eligible
         (outcome fast-ineligible); smoke.yml runs Chromium only for an eligible one.

Options:
  --repo       owner/name (default: $GITHUB_REPOSITORY)
  --pr         pull request number
  --action     pull_request event action (default: synchronize)
  --base-dir   checkout of the base branch, for the env var check (default: .)
  --base-ref   git ref of the base branch, for \`fast-check --diff\` (instead of --base-dir)
  --diff       diff file for \`detect\` / \`fast-check\` (\`-\` = stdin for fast-check)
  --json       \`fast-check\`: print the result object as JSON
  -h, --help   this text
`

const BOOLEAN_FLAGS = ["--json"]

function parseArgs(argv) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "-h" || a === "--help") args.help = true
    else if (BOOLEAN_FLAGS.includes(a)) args[a.slice(2)] = true
    else if (a.startsWith("--")) args[a.slice(2)] = argv[++i]
    else args._.push(a)
  }
  return args
}

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], ...opts })
}

const gh = (...args) => sh("gh", args)

/** True if `name` appears as a whole word in any file tracked in `dir`. */
function envKnownIn(dir) {
  const cache = new Map()
  return (name) => {
    if (!cache.has(name)) {
      let known
      try {
        sh("git", ["grep", "-q", "-w", "-F", "-e", name], { cwd: dir })
        known = true
      } catch (e) {
        if (e.status !== 1) throw new Error(`git grep failed in ${dir}: ${e.stderr || e.message}`)
        known = false
      }
      cache.set(name, known)
    }
    return cache.get(name)
  }
}

/**
 * The live PR diff, its changed paths and the irreversible-change reasons for it.
 * A diff that cannot be fetched yields one irreversible reason (fail closed) and `diffError`.
 * @returns {{ files: FileDiff[], paths: string[], irreversible: string[], diffError: string | null }}
 */
function liveScan(repo, pr, headSha, baseDir) {
  let diff
  try {
    diff = gh("pr", "diff", String(pr), "--repo", repo)
  } catch (e) {
    const err = String(e.stderr || e.message).trim().split("\n")[0]
    return {
      files: [],
      paths: [],
      diffError: err,
      irreversible: [
        `Could not fetch the PR diff to scan it (${err}). Unscanned changes are treated as irreversible; split the PR if GitHub refuses the diff as too large.`,
      ],
    }
  }
  let paths = []
  try {
    paths = gh("api", "--paginate", `repos/${repo}/pulls/${pr}/files`, "--jq", ".[] | .filename, (.previous_filename // empty)")
      .split("\n")
      .filter(Boolean)
  } catch {
    // The diff headers already list every path; this is a cross-check only.
  }
  // Head file contents (to resolve `del` imported from @vercel/blob): one shallow fetch of the
  // PR head, with the contents API as a per-file fallback.
  let headRef = null
  try {
    sh("git", ["fetch", "--no-tags", "--depth=1", "origin", `+refs/pull/${pr}/head:refs/merge-gate/head`], { cwd: baseDir })
    headRef = "refs/merge-gate/head"
  } catch {
    // fall back below
  }
  const headSource = (p) => {
    try {
      if (headRef) return sh("git", ["show", `${headRef}:${p}`], { cwd: baseDir })
      return gh("api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/${encodeURI(p)}?ref=${headSha}`)
    } catch {
      return null
    }
  }
  const files = parseDiff(diff)
  return {
    files,
    paths,
    diffError: null,
    irreversible: detectIrreversible({ files, paths, isEnvKnown: envKnownIn(baseDir), headSource }),
  }
}

function flagPr(repo, pr, reasons, headSha, labels) {
  if (!labels.includes(LABEL)) gh("api", "-X", "POST", `repos/${repo}/issues/${pr}/labels`, "-f", `labels[]=${LABEL}`)
  const body = renderComment(reasons, headSha)
  const existing = gh(
    "api",
    "--paginate",
    `repos/${repo}/issues/${pr}/comments`,
    "--jq",
    `.[] | select(.user.login == "github-actions[bot]" and (.body | contains("${MARKER}"))) | .id`,
  )
    .split("\n")
    .filter(Boolean)[0]
  if (existing) gh("api", "-X", "PATCH", `repos/${repo}/issues/comments/${existing}`, "-f", `body=${body}`)
  else gh("api", "-X", "POST", `repos/${repo}/issues/${pr}/comments`, "-f", `body=${body}`)
}

const PR_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefName
      headRefOid
      autoMergeRequest { enabledAt }
      labels(first: 100) { nodes { name } }
    }
  }
}`

function livePr(repo, pr) {
  const [owner, name] = repo.split("/")
  const res = JSON.parse(
    gh("api", "graphql", "-f", `query=${PR_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${pr}`),
  )
  const p = res.data.repository.pullRequest
  return {
    headRef: p.headRefName,
    headSha: p.headRefOid,
    autoMergeEnabled: p.autoMergeRequest != null,
    labels: p.labels.nodes.map((l) => l.name),
  }
}

function verifyStateOf(repo, sha) {
  // The combined status lists the newest status per context.
  const out = gh(
    "api",
    "--paginate",
    `repos/${repo}/commits/${sha}/status?per_page=100`,
    "--jq",
    `.statuses[] | select(.context == "${VERIFY_CONTEXT}") | .state`,
  ).trim()
  return out ? out.split("\n")[0] : null
}

function run(args) {
  const repo = args.repo ?? process.env.GITHUB_REPOSITORY
  const pr = Number(args.pr)
  const action = args.action ?? "synchronize"
  if (!repo || !Number.isInteger(pr) || pr <= 0) {
    console.error(`run needs --repo owner/name and --pr <number>.\n\n${HELP}`)
    return 2
  }
  if (!process.env.GH_TOKEN && process.env.GITHUB_TOKEN) process.env.GH_TOKEN = process.env.GITHUB_TOKEN

  const baseDir = args["base-dir"] ?? "."
  let live = livePr(repo, pr)
  /** @type {ReturnType<typeof liveScan> | null} */
  let scan = null
  const scanOnce = () => (scan ??= liveScan(repo, pr, live.headSha, baseDir))

  let flaggedNow = []
  let detection = `skipped (\`${action}\` does not change code)`
  if (DETECT_ACTIONS.includes(action)) {
    flaggedNow = scanOnce().irreversible
    detection = flaggedNow.length ? `${flaggedNow.length} irreversible change(s) found` : "nothing irreversible found"
    if (flaggedNow.length) {
      try {
        flagPr(repo, pr, flaggedNow, live.headSha, live.labels)
      } catch (e) {
        // The gate still fails through flaggedNow; say why the label/comment is missing.
        console.log(`::warning::Could not label or comment on #${pr}: ${String(e.stderr || e.message).trim()}`)
      }
      live = livePr(repo, pr)
    }
  }

  // Fast track: judged on the live diff on every event, since the label usually arrives after
  // `opened`. Its scan only feeds the eligibility verdict; labelling stays on code events above.
  /** @type {FastSummary & { eligible: boolean, reasons: string[] }} */
  let fast = { requested: false, eligible: true, reasons: [] }
  if (live.labels.includes(FAST_LABEL)) {
    const s = scanOnce()
    fast = { requested: true, ...fastTrackEligibility({ files: s.files, paths: s.paths, irreversible: s.irreversible }) }
  }

  const result = decideGate({ ...live, verifyState: verifyStateOf(repo, live.headSha), pr, flaggedNow, fast })
  const summary = renderSummary(result, { pr, headSha: live.headSha, action, detection, fast })
  console.log(summary)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary)
  if (!result.pass) for (const r of result.reasons) console.log(`::error title=merge-gate::${r.replace(/\n/g, " ")}`)
  return result.pass ? 0 : 1
}

function detect(args) {
  if (!args.diff) {
    console.error(`detect needs --diff <file>.\n\n${HELP}`)
    return 2
  }
  const baseDir = args["base-dir"] ?? "."
  const files = parseDiff(readFileSync(args.diff, "utf8"))
  const reasons = detectIrreversible({
    files,
    isEnvKnown: envKnownIn(baseDir),
    headSource: (p) => {
      try {
        return readFileSync(p, "utf8")
      } catch {
        return null
      }
    },
  })
  if (!reasons.length) console.log("Nothing irreversible found.")
  else console.log([IRREVERSIBLE_NOTICE, "", ...reasons.map((r) => `- ${r}`)].join("\n"))
  return reasons.length ? 1 : 0
}

/** True if `name` appears as a whole word in any file of tree-ish `ref` (cwd's repository). */
function envKnownAtRef(ref) {
  const cache = new Map()
  return (name) => {
    if (!cache.has(name)) {
      let known
      try {
        sh("git", ["grep", "-q", "-w", "-F", "-e", name, ref])
        known = true
      } catch (e) {
        if (e.status !== 1) throw new Error(`git grep in ${ref} failed: ${String(e.stderr || e.message).trim()}`)
        known = false
      }
      cache.set(name, known)
    }
    return cache.get(name)
  }
}

/** Print a fast-check verdict; 0 eligible, 1 not. */
function reportFast(result, json) {
  if (json) console.log(JSON.stringify(result, null, 2))
  else
    console.log(
      [
        `Fast track: ${result.eligible ? "ELIGIBLE" : "NOT eligible"} (${result.stats.files}/${FAST_MAX_FILES} paths, ${result.stats.lines}/${FAST_MAX_LINES} changed lines).`,
        ...result.reasons.map((r) => `- ${r}`),
        ...(result.eligible ? [] : ["", FAST_INELIGIBLE_FIX]),
      ].join("\n"),
    )
  return result.eligible ? 0 : 1
}

function fastCheck(args) {
  const json = args.json === true
  if (args.diff !== undefined && args.pr === undefined) {
    if (typeof args.diff !== "string") {
      console.error(`fast-check --diff needs a file or \`-\` (stdin).\n\n${HELP}`)
      return 2
    }
    if (args["base-dir"] && args["base-ref"]) {
      console.error(`fast-check takes --base-dir or --base-ref, not both.\n\n${HELP}`)
      return 2
    }
    let text
    try {
      text = readFileSync(args.diff === "-" ? 0 : args.diff, "utf8")
    } catch (e) {
      console.error(`Could not read the diff ${args.diff}: ${e.message}. Fix: pass a saved diff file, or \`-\` and pipe \`git diff origin/main...HEAD\` in.`)
      return 2
    }
    const files = parseDiff(text)
    const isEnvKnown = args["base-ref"] ? envKnownAtRef(args["base-ref"]) : envKnownIn(args["base-dir"] ?? ".")
    let irreversible
    try {
      irreversible = detectIrreversible({
        files,
        isEnvKnown,
        headSource: (p) => {
          try {
            return readFileSync(p, "utf8")
          } catch {
            return null
          }
        },
      })
    } catch (e) {
      console.error(`${e.message}. Fix: point --base-ref at a ref that exists here (\`git fetch origin main\`) or --base-dir at a checkout of the base branch.`)
      return 2
    }
    return reportFast(fastTrackEligibility({ files, irreversible }), json)
  }

  if (args.pr !== undefined && args.diff === undefined) {
    const repo = args.repo ?? process.env.GITHUB_REPOSITORY
    const pr = Number(args.pr)
    if (!repo || !Number.isInteger(pr) || pr <= 0) {
      console.error(`fast-check --pr needs --repo owner/name and a PR number.\n\n${HELP}`)
      return 2
    }
    if (!process.env.GH_TOKEN && process.env.GITHUB_TOKEN) process.env.GH_TOKEN = process.env.GITHUB_TOKEN
    let scan
    try {
      const { headSha } = livePr(repo, pr)
      scan = liveScan(repo, pr, headSha, args["base-dir"] ?? ".")
    } catch (e) {
      console.error(
        `Could not read PR #${pr} through the GitHub API: ${String(e.stderr || e.message).trim()}. Fix: set GH_TOKEN with pull-requests: read and contents: read, and check that \`gh\` is installed.`,
      )
      return 2
    }
    if (scan.diffError) {
      console.error(`Could not fetch the diff of PR #${pr}: ${scan.diffError}. Fix: re-run; a diff GitHub refuses as too large is never fast-tracked.`)
      return 2
    }
    return reportFast(fastTrackEligibility({ files: scan.files, paths: scan.paths, irreversible: scan.irreversible }), json)
  }

  console.error(`fast-check needs exactly one of --diff <file|-> or --repo owner/name --pr <number>.\n\n${HELP}`)
  return 2
}

export function main(argv) {
  const args = parseArgs(argv)
  if (args.help || !args._.length) {
    console.log(HELP)
    return args.help ? 0 : 2
  }
  if (args._[0] === "run") {
    try {
      return run(args)
    } catch (e) {
      const err = /** @type {{ stderr?: string, message: string }} */ (e)
      console.log(
        `::error title=merge-gate::Could not read or update the PR through the GitHub API: ${String(err.stderr || err.message).trim()}. ` +
          "Fix: re-run the job; if it fails again, check the workflow's `permissions:` (contents: read, pull-requests: write, issues: write, statuses: read) and that `gh` is on the runner.",
      )
      return 1
    }
  }
  if (args._[0] === "detect") return detect(args)
  if (args._[0] === "fast-check") return fastCheck(args)
  console.error(`Unknown command \`${args._[0]}\`.\n\n${HELP}`)
  return 2
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
