// Unit tests for scripts/merge-gate.mjs, the required `merge-gate` check
// (.github/workflows/merge-gate.yml). See docs/agent-rules.md.
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
  blobDelNames,
  changedPaths,
  decideGate,
  detectIrreversible,
  envVarsIn,
  escapeRegExp,
  FAST_EXCLUDED_PATHS,
  FAST_INELIGIBLE_FIX,
  FAST_LABEL,
  FAST_MAX_FILES,
  FAST_MAX_LINES,
  FAST_PATHS,
  FAST_RISKY_TOKENS,
  fastTrackEligibility,
  HELP,
  isExcludedFromContentScan,
  IRREVERSIBLE_NOTICE,
  LABEL,
  MARKER,
  parseDiff,
  pathReasons,
  renderComment,
  renderFastSection,
} from "../../scripts/merge-gate.mjs"

/** A minimal unified diff for one modified file. */
function diffOf(file: string, added: string[] = [], removed: string[] = []): string {
  return [
    `diff --git a/${file} b/${file}`,
    "index 1111111..2222222 100644",
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -1,${removed.length + 1} +1,${added.length + 1} @@`,
    " unchanged context",
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
    "",
  ].join("\n")
}

/** Base branch knows the env vars the app reads today. */
const BASE_ENV = new Set(["NODE_ENV", "CRON_SECRET", "KV_REST_API_URL", "PLANNER_API_KEY"])
const isEnvKnown = (name: string) => BASE_ENV.has(name)

function detect(diff: string, headSource?: (p: string) => string | null): string[] {
  return detectIrreversible({ files: parseDiff(diff), isEnvKnown, headSource })
}

describe("parseDiff", () => {
  it("splits added and removed lines per file and ignores headers and context", () => {
    const files = parseDiff(diffOf("src/a.ts", ["+++ looks like a header"], ["--- also content"]))
    expect(files).toEqual([
      { oldPath: "src/a.ts", newPath: "src/a.ts", added: ["+++ looks like a header"], removed: ["--- also content"] },
    ])
  })

  it("handles added, deleted, renamed, binary and quoted paths", () => {
    const diff = [
      "diff --git a/new.ts b/new.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/new.ts",
      "@@ -0,0 +1 @@",
      "+x",
      "diff --git a/gone.ts b/gone.ts",
      "deleted file mode 100644",
      "--- a/gone.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-y",
      "diff --git a/db/old.sql b/db/migrations/001.sql",
      "similarity index 100%",
      "rename from db/old.sql",
      "rename to db/migrations/001.sql",
      "diff --git a/public/my logo.png b/public/my logo.png",
      "Binary files a/public/my logo.png and b/public/my logo.png differ",
      'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"',
      '--- "a/caf\\303\\251.ts"',
      '+++ "b/caf\\303\\251.ts"',
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "",
    ].join("\n")
    const files = parseDiff(diff)
    expect(files.map((f) => [f.oldPath, f.newPath])).toEqual([
      [null, "new.ts"],
      ["gone.ts", null],
      ["db/old.sql", "db/migrations/001.sql"],
      ["public/my logo.png", "public/my logo.png"],
      ["café.ts", "café.ts"],
    ])
    expect(changedPaths(files)).toContain("db/migrations/001.sql")
    expect(changedPaths(files)).toContain("gone.ts")
  })
})

describe("irreversible paths", () => {
  it.each([
    ["vercel.json", /Vercel project config/],
    ["vercel.ts", /Vercel project config/],
    [".vercel/project.json", /\.vercel\//],
    [".env", /env file/],
    [".env.production", /env file/],
    ["apps/api/.env.local", /env file/],
    ["src/lib/migrateSessions.ts", /migration/],
    ["db/Migrations/001.sql", /migration/],
    ["MIGRATE.txt", /migration/],
    ["CNAME", /CNAME/],
    ["dns/records.zone", /dns\//],
  ])("flags %s", (p, reason) => {
    const reasons = pathReasons(p)
    expect(reasons.length).toBeGreaterThan(0)
    expect(reasons.join("\n")).toMatch(reason)
  })

  it.each(["src/app/page.tsx", "src/lib/environment.ts", "docs/DEPLOY.md", "public/cname.svg", "src/dnsHelper.ts"])(
    "does not flag %s",
    (p) => expect(pathReasons(p)).toEqual([]),
  )

  it("flags a renamed-away path and a deleted file through the diff", () => {
    const diff = [
      "diff --git a/vercel.json b/vercel.json",
      "deleted file mode 100644",
      "--- a/vercel.json",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-{}",
      "",
    ].join("\n")
    expect(detect(diff).join("\n")).toMatch(/`vercel\.json`: Vercel project config/)
  })

  it("applies path rules even to excluded paths (docs about migrations)", () => {
    expect(detect(diffOf("docs/migration-guide.md", ["text"])).join("\n")).toMatch(/migration/)
  })

  it("merges paths from another source (files API)", () => {
    expect(detectIrreversible({ files: [], paths: ["CNAME"], isEnvKnown })).toHaveLength(1)
  })
})

describe("content scan exclusions", () => {
  it.each([
    "src/lib/__tests__/stats.test.ts",
    "src/foo.spec.tsx",
    "e2e/smoke.spec.ts",
    "e2e/fixtures.ts",
    "tests/helpers.ts",
    ".claude/skills/verify-workout/verify.mjs",
    "docs/DEPLOY.md",
    "README.md",
    "scripts/merge-gate.mjs",
    "src/test/merge-gate.test.ts",
  ])("excludes %s", (p) => expect(isExcludedFromContentScan(p)).toBe(true))

  it.each(["src/lib/userKeys.ts", "src/app/api/sessions/route.ts", "scripts/redact-playwright-report.py", "next.config.ts"])(
    "scans %s",
    (p) => expect(isExcludedFromContentScan(p)).toBe(false),
  )
})

describe("new env vars", () => {
  it("reads dotted and bracketed process.env access", () => {
    expect(envVarsIn('const a = process.env.FOO_BAR ?? process.env["BAZ"]')).toEqual(["FOO_BAR", "BAZ"])
  })

  it("flags an env var the base branch never references", () => {
    const reasons = detect(diffOf("src/lib/stripe.ts", ["const key = process.env.STRIPE_SECRET_KEY"]))
    expect(reasons).toHaveLength(1)
    expect(reasons[0]).toMatch(/process\.env\.STRIPE_SECRET_KEY.*new env var someone must set in Vercel/)
  })

  it("does not flag an env var the base branch already references", () => {
    expect(detect(diffOf("src/app/api/cron/reminders/route.ts", ["const s = process.env.CRON_SECRET"]))).toEqual([])
  })

  it("does not flag a new env var in a test file", () => {
    expect(detect(diffOf("src/lib/__tests__/planner.test.ts", ["process.env.TEST_ONLY_FLAG = '1'"]))).toEqual([])
  })
})

describe("destructive KV/Redis/Blob ops", () => {
  it.each([
    "await kv.del(key)",
    "await redis.unlink(k)",
    "await kv.flushdb()",
    "await kv.flushall()",
    "await kv.hdel(h, f)",
    "await kv.srem(s, m)",
    "await kv.zrem(z, m)",
    "await kv.lrem(l, 0, v)",
    "await kv.ltrim(l, 0, 9)",
    "await kv.getdel(k)",
    "await kv.rename(a, b)",
    "await kv.expire(k, 60)",
    "await kv.persist(k)",
  ])("flags an added `%s`", (line) => {
    const reasons = detect(diffOf("src/lib/store.ts", [line]))
    expect(reasons).toHaveLength(1)
    expect(reasons[0]).toMatch(/adds a `\.\w+\(` call \(KV\/Redis\/Blob delete/)
  })

  it("flags a removed destructive call too", () => {
    expect(detect(diffOf("src/lib/store.ts", [], ["await kv.del(key)"]))[0]).toMatch(/removes a `\.del\(` call/)
  })

  it("does not flag `.del(` in a test file", () => {
    expect(detect(diffOf("src/lib/__tests__/store.test.ts", ["await kv.del(key)"]))).toEqual([])
    expect(detect(diffOf("e2e/fixtures.ts", ["fake.del(key)"]))).toEqual([])
  })

  it("does not flag look-alikes (model(), .delete() on a Map, .expires)", () => {
    expect(detect(diffOf("src/lib/x.ts", ["const m = model(x)", "cache.delete(k)", "if (s.expires) {}"]))).toEqual([])
  })

  describe("del from @vercel/blob", () => {
    it("parses plain and aliased imports", () => {
      expect(blobDelNames('import { put, del } from "@vercel/blob"')).toEqual(["del"])
      expect(blobDelNames("import { del as removeBlob, list } from '@vercel/blob'")).toEqual(["removeBlob"])
      expect(blobDelNames('import { del } from "./kv"')).toEqual([])
    })

    it("flags adding the import", () => {
      expect(detect(diffOf("src/lib/blob.ts", ['import { del } from "@vercel/blob"']))[0]).toMatch(
        /import of `del` from `@vercel\/blob`/,
      )
    })

    it("flags a bare call when the head file imports it (aliased)", () => {
      const head = 'import { del as removeBlob } from "@vercel/blob"\nexport const f = () => removeBlob(url)\n'
      const reasons = detect(diffOf("src/lib/blob.ts", ["  await removeBlob(url)"]), () => head)
      expect(reasons).toHaveLength(1)
      expect(reasons[0]).toMatch(/`removeBlob\(` call \(`del` from `@vercel\/blob`/)
    })

    it("flags a call through an alias containing $, and escapeRegExp escapes every metacharacter", () => {
      const head = 'import { del as $del } from "@vercel/blob"\n'
      const reasons = detect(diffOf("src/lib/blob.ts", ["  await $del(url)", "  await x$del(url)"]), () => head)
      expect(reasons).toHaveLength(1)
      expect(reasons[0]).toMatch(/`\$del\(` call/)
      expect(escapeRegExp(".*+?^${}()|[]\\")).toBe("\\.\\*\\+\\?\\^\\$\\{\\}\\(\\)\\|\\[\\]\\\\")
      expect(new RegExp(escapeRegExp("a$b\\c")).test("a$b\\c")).toBe(true)
    })

    it("does not flag a bare del( defined locally", () => {
      const head = "function del(k: string) { return k }\nexport const x = del('a')\n"
      expect(detect(diffOf("src/lib/local.ts", ["export const x = del('a')"]), () => head)).toEqual([])
    })

    it("fails closed on a bare del( when the head file cannot be read", () => {
      expect(detect(diffOf("src/lib/unknown.ts", ["await del(url)"]), () => null)[0]).toMatch(/could not be read/)
    })
  })
})

describe("domains and DNS", () => {
  it.each([
    'fetch(`https://api.vercel.com/v10/projects/${id}/domains`)',
    'fetch("https://api.cloudflare.com/client/v4/user")',
    "const url = base + `/zones/${zone}/dns_records`",
  ])("flags `%s`", (line) => {
    expect(detect(diffOf("src/lib/infra.ts", [line])).join("\n")).toMatch(/domain\/DNS reference/)
  })

  it("does not flag docs mentioning domains", () => {
    expect(detect(diffOf("docs/DEPLOY.md", ["Add the domain under Settings > /domains on api.vercel.com"]))).toEqual([])
    expect(detect(diffOf("README.md", ["See /zones/ in api.cloudflare.com"]))).toEqual([])
  })
})

describe("clean PRs", () => {
  it("finds nothing in an ordinary UI change", () => {
    const diff =
      diffOf("src/components/Card.tsx", ['<div className="p-4">{title}</div>'], ['<div className="p-2">{title}</div>']) +
      diffOf("src/lib/stats.ts", ["const enabled = process.env.NODE_ENV === 'production'"])
    expect(detect(diff)).toEqual([])
  })

  it("does not scan the gate's own source", () => {
    expect(detect(diffOf("scripts/merge-gate.mjs", ['  "flushall",', "await kv.del(k)", "api.cloudflare.com"]))).toEqual([])
  })
})

describe("decideGate", () => {
  const base = {
    labels: [] as string[],
    headRef: "feature/x",
    headSha: "abc1234def",
    autoMergeEnabled: false,
    verifyState: null as string | null,
    pr: 42,
  }

  it("fails on the needs-saif label, even with forge/verify success, and names the fix", () => {
    const r = decideGate({ ...base, labels: ["bug", LABEL], headRef: "claude/x", verifyState: "success" })
    expect(r.pass).toBe(false)
    expect(r.decision).toContain(LABEL)
    expect(r.reasons[0]).toContain(IRREVERSIBLE_NOTICE)
    expect(r.reasons[0]).toMatch(/Fix: Saif reviews the change and removes the `needs-saif` label/)
  })

  it("fails when this run flagged the PR even if the label could not be added", () => {
    const r = decideGate({ ...base, flaggedNow: ["`vercel.json`: Vercel project config"] })
    expect(r.pass).toBe(false)
    expect(r.reasons).toContain("`vercel.json`: Vercel project config")
  })

  it.each([
    ["claude/ branch", { headRef: "claude/merge-gate" }],
    ["auto-merge enabled", { autoMergeEnabled: true }],
  ])("%s: passes with forge/verify success on the head", (_, extra) => {
    const r = decideGate({ ...base, ...extra, verifyState: "success" })
    expect(r).toMatchObject({ pass: true, decision: "pass" })
    expect(r.reasons[0]).toContain("abc1234def")
  })

  it.each([
    [null, "missing"],
    ["pending", "`pending`"],
    ["failure", "`failure`"],
    ["error", "`error`"],
  ])("claude/ branch with forge/verify %s fails and says how Forge produces it", (state, shown) => {
    const r = decideGate({ ...base, headRef: "claude/x", verifyState: state })
    expect(r.pass).toBe(false)
    expect(r.reasons[0]).toContain(`Commit status \`forge/verify\` is ${shown} on the current head abc1234def`)
    expect(r.reasons[1]).toContain("~/.hermes/profiles/forge/scripts/forge_merge_if_green.sh workout 42")
    expect(r.reasons[1]).toMatch(/^Fix: on Forge's host run/)
  })

  it("auto-merge on a human branch also needs forge/verify", () => {
    const r = decideGate({ ...base, autoMergeEnabled: true, verifyState: "pending" })
    expect(r.pass).toBe(false)
    expect(r.reasons[0]).toContain("auto-merge is enabled")
  })

  it("passes a human PR without auto-merge or label, no evidence needed", () => {
    expect(decideGate(base)).toMatchObject({ pass: true, decision: "pass" })
  })
})

describe("rendering and CLI", () => {
  it("comment carries the marker, the notice and every reason", () => {
    const body = renderComment(["reason one", "reason two"], "abcdef1234567")
    expect(body.startsWith(MARKER)).toBe(true)
    expect(body).toContain(IRREVERSIBLE_NOTICE)
    expect(body).toContain("Found in abcdef1:")
    expect(body).toContain("- reason one\n- reason two")
  })

  it("--help documents both commands", () => {
    expect(HELP).toMatch(/node scripts\/merge-gate\.mjs run +--repo/)
    expect(HELP).toMatch(/node scripts\/merge-gate\.mjs detect --diff/)
  })
})

describe("fast track eligibility", () => {
  /** Eligibility of a diff, with the irreversible scan run on it like the CLI does. */
  function fast(diff: string, irreversible?: string[]) {
    const files = parseDiff(diff)
    return fastTrackEligibility({ files, irreversible: irreversible ?? detectIrreversible({ files, isEnvKnown }) })
  }

  it("exports the limits, label, allowlist, exclusions and risky tokens", () => {
    expect([FAST_LABEL, FAST_MAX_FILES, FAST_MAX_LINES]).toEqual(["fast", 8, 150])
    expect(FAST_PATHS.every((re) => re instanceof RegExp)).toBe(true)
    expect(FAST_EXCLUDED_PATHS.every((re) => re instanceof RegExp)).toBe(true)
    expect(FAST_RISKY_TOKENS).toEqual(expect.arrayContaining(["process.env", "fetch(", '"use server"', "'use server'"]))
  })

  it("allows a copy change in src/app/welcome/page.tsx", () => {
    const r = fast(diffOf("src/app/welcome/page.tsx", ["<h1>Train your bench</h1>"], ["<h1>Track your bench</h1>"]))
    expect(r).toEqual({ eligible: true, reasons: [], stats: { files: 1, lines: 2 } })
  })

  it("allows a new SVG under public/ plus a component edit", () => {
    const svg = [
      "diff --git a/public/icons/plate.svg b/public/icons/plate.svg",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/public/icons/plate.svg",
      "@@ -0,0 +1,3 @@",
      '+<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">',
      '+  <circle cx="12" cy="12" r="10"/>',
      "+</svg>",
      "",
    ].join("\n")
    const r = fast(svg + diffOf("src/components/PlateIcon.tsx", ['<img src="/icons/plate.svg" alt="" />']))
    expect(r.reasons).toEqual([])
    expect(r).toMatchObject({ eligible: true, stats: { files: 2, lines: 4 } })
  })

  it("counts binary files and rename old names as paths", () => {
    const diff = [
      "diff --git a/public/a.png b/public/b.png",
      "similarity index 100%",
      "rename from public/a.png",
      "rename to public/b.png",
      "diff --git a/public/c.png b/public/c.png",
      "Binary files a/public/c.png and b/public/c.png differ",
      "",
    ].join("\n")
    expect(fast(diff)).toEqual({ eligible: true, reasons: [], stats: { files: 3, lines: 0 } })
  })

  it(`rejects more than ${FAST_MAX_FILES} changed paths`, () => {
    const diff = Array.from({ length: 9 }, (_, i) => diffOf(`src/components/C${i}.tsx`, ["<p />"])).join("")
    const r = fast(diff)
    expect(r.eligible).toBe(false)
    expect(r.stats.files).toBe(9)
    expect(r.reasons).toHaveLength(1)
    expect(r.reasons[0]).toMatch(/9 changed paths, over the fast-track limit of 8.*use the normal path/)
  })

  it(`rejects more than ${FAST_MAX_LINES} changed lines`, () => {
    const r = fast(diffOf("src/components/Big.tsx", Array.from({ length: 100 }, () => "<p />"), Array.from({ length: 51 }, () => "<b />")))
    expect(r.eligible).toBe(false)
    expect(r.stats.lines).toBe(151)
    expect(r.reasons[0]).toMatch(/151 changed lines.*limit of 150.*use the normal path/)
    expect(fast(diffOf("src/components/Big.tsx", Array.from({ length: 150 }, () => "<p />"))).eligible).toBe(true)
  })

  it.each([
    "package.json",
    "pnpm-lock.yaml",
    ".github/workflows/x.yml",
    "src/proxy.ts",
    "src/app/api/sessions/route.ts",
    "public/sw.js",
    "src/lib/x.ts",
    "public/manifest.json",
    "public/site.webmanifest",
    "src/app/layout.tsx",
    "src/app/manifest.ts",
    "src/app/icon.tsx",
    "src/app/apple-icon/route.tsx",
    "src/app/dev/page.tsx",
    "src/app/api/x/page.tsx",
    "next.config.ts",
    "tsconfig.json",
    "scripts/merge-gate.mjs",
    "e2e/smoke.spec.ts",
    "src/test/repo-policy.test.ts",
    ".claude/skills/verify-workout/features/routes.json",
    ".claude/skills/verify-workout/journeys/history.journey.ts",
    "docs/agent-rules.md",
  ])("rejects a change to %s and names the fix", (p) => {
    const r = fast(diffOf(p, ["x"]))
    expect(r.eligible).toBe(false)
    expect(r.reasons.join("\n")).toContain(`\`${p}\` is outside the fast-track allowlist`)
    expect(r.reasons.join("\n")).toMatch(/use the normal path/)
  })

  it("checks the old name of a rename too", () => {
    const diff = [
      "diff --git a/src/lib/Old.tsx b/src/components/New.tsx",
      "similarity index 100%",
      "rename from src/lib/Old.tsx",
      "rename to src/components/New.tsx",
      "",
    ].join("\n")
    expect(fast(diff).reasons.join("\n")).toContain("`src/lib/Old.tsx` is outside the fast-track allowlist")
  })

  it.each([
    "src/components/Card.tsx",
    "src/components/ui/deep/Button.tsx",
    "public/icons/x.svg",
    "public/sw-icon.png",
    "src/app/page.tsx",
    "src/app/history/page.tsx",
    "src/app/globals.css",
    "src/app/profile/profile.module.css",
    ".claude/skills/verify-workout/features/history.md",
  ])("allows a change to %s", (p) => expect(fast(diffOf(p, ["x"])).eligible).toBe(true))

  it.each([
    ["process.env.FOO", "const flag = process.env.FOO === '1'", "process.env"],
    ["fetch(", 'const r = await fetch("/api/sessions")', "fetch("],
    ["fetch ( with a space", "await fetch (url)", "fetch("],
    ['"use server"', '"use server"', '"use server"'],
    ["dangerouslySetInnerHTML", "<div dangerouslySetInnerHTML={{ __html: x }} />", "dangerouslySetInnerHTML"],
    ["next/headers", 'import { cookies } from "next/headers"', "next/headers"],
    ["@vercel/", 'import { kv } from "@vercel/kv"', "@vercel/"],
    ["eval(", "eval(code)", "eval("],
    ["new Function(", 'new Function("return 1")', "new Function("],
  ])("rejects an added `%s` in a component", (_, line, token) => {
    const r = fastTrackEligibility({ files: parseDiff(diffOf("src/components/Card.tsx", [line])) })
    expect(r.eligible).toBe(false)
    expect(r.reasons).toHaveLength(1)
    expect(r.reasons[0]).toContain(`\`src/components/Card.tsx\`: adds \`${token}\``)
    expect(r.reasons[0]).toMatch(/use the normal path/)
  })

  it("rejects an added process.env.FOO in a component also through the irreversible scan (new env var)", () => {
    const r = fast(diffOf("src/components/Card.tsx", ["const flag = process.env.FOO"]))
    expect(r.eligible).toBe(false)
    expect(r.reasons.join("\n")).toMatch(/Irreversible: .*process\.env\.FOO.*new env var/)
  })

  it("ignores risky tokens on removed lines", () => {
    expect(fast(diffOf("src/components/Card.tsx", ["<p />"], ['await fetch("/api/x")'])).eligible).toBe(true)
  })

  it("an irreversible reason passed in makes it ineligible and is listed", () => {
    const r = fastTrackEligibility({
      files: parseDiff(diffOf("src/components/Card.tsx", ["<p />"])),
      irreversible: ["`vercel.json`: Vercel project config"],
    })
    expect(r.eligible).toBe(false)
    expect(r.reasons[0]).toMatch(/irreversible-change scan flagged 1 change.*never be fast-tracked: use the normal path/)
    expect(r.reasons).toContain("Irreversible: `vercel.json`: Vercel project config")
  })

  it("lists every failed rule, not just the first", () => {
    const diff =
      Array.from({ length: 9 }, (_, i) => diffOf(`src/components/C${i}.tsx`, ["<p />"])).join("") +
      diffOf("package.json", ['"x": "1"']) +
      diffOf("src/components/Net.tsx", ["fetch(u)"])
    const reasons = fast(diff).reasons.join("\n")
    expect(reasons).toMatch(/11 changed paths/)
    expect(reasons).toContain("`package.json` is outside")
    expect(reasons).toContain("adds `fetch(`")
  })
})

describe("decideGate with the fast track", () => {
  const base = {
    labels: [FAST_LABEL] as string[],
    headRef: "claude/copy-tweak",
    headSha: "abc1234def",
    autoMergeEnabled: true,
    verifyState: null as string | null,
    pr: 7,
  }
  const eligible = { requested: true, eligible: true, reasons: [] as string[] }
  const ineligible = { requested: true, eligible: false, reasons: ["`package.json` is outside the fast-track allowlist"] }

  it("needs-saif beats fast", () => {
    const r = decideGate({ ...base, labels: [FAST_LABEL, LABEL], verifyState: "success", fast: ineligible })
    expect(r).toMatchObject({ pass: false, outcome: "needs-saif" })
    expect(r.decision).toContain(LABEL)
  })

  it("fast requested + ineligible fails with outcome fast-ineligible, lists the reasons and the fix", () => {
    const r = decideGate({ ...base, verifyState: "success", fast: ineligible })
    expect(r).toMatchObject({ pass: false, outcome: "fast-ineligible", decision: "fail: fast-ineligible" })
    expect(r.reasons).toContain("`package.json` is outside the fast-track allowlist")
    expect(r.reasons.at(-1)).toBe(FAST_INELIGIBLE_FIX)
    expect(FAST_INELIGIBLE_FIX).toMatch(/Remove the `fast` label: the PR then takes the normal path/)
  })

  it("fast requested + eligible + forge/verify success passes", () => {
    expect(decideGate({ ...base, verifyState: "success", fast: eligible })).toMatchObject({ pass: true, outcome: "pass" })
  })

  it("fast requested + eligible + forge/verify missing fails as before", () => {
    const withFast = decideGate({ ...base, fast: eligible })
    const withoutFast = decideGate({ ...base, labels: [] })
    expect(withFast).toEqual(withoutFast)
    expect(withFast).toMatchObject({ pass: false, outcome: "verify-missing" })
  })

  it("an ineligible verdict without the label is ignored", () => {
    const r = decideGate({ ...base, labels: [], verifyState: "success", fast: { ...ineligible, requested: false } })
    expect(r.pass).toBe(true)
  })

  it("the summary section shows requested, eligible, stats and reasons", () => {
    const s = renderFastSection({ ...ineligible, stats: { files: 3, lines: 40 } })
    expect(s).toContain("### Fast track")
    expect(s).toContain("Eligible: no. 3/8 paths, 40/150 changed lines.")
    expect(s).toContain("- `package.json` is outside the fast-track allowlist")
    expect(renderFastSection({ requested: false })).toMatch(/Not requested/)
  })
})

describe("fast-check CLI", () => {
  const script = path.resolve(__dirname, "../../scripts/merge-gate.mjs")
  const runCli = (args: string[], cwd: string) => {
    try {
      return { code: 0, out: execFileSync("node", [script, ...args], { cwd, encoding: "utf8", stdio: "pipe" }) }
    } catch (e) {
      const err = e as { status: number; stdout: string; stderr: string }
      return { code: err.status, out: err.stdout + err.stderr }
    }
  }

  it("exits 0 for an eligible diff, 1 for an ineligible one, 2 on usage errors", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "fast-check-"))
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir })
      writeFileSync(path.join(dir, "ok.diff"), diffOf("src/app/welcome/page.tsx", ["<h1>Hi</h1>"], ["<h1>Hey</h1>"]))
      writeFileSync(path.join(dir, "bad.diff"), diffOf("package.json", ['"x": "1"']))

      const ok = runCli(["fast-check", "--diff", "ok.diff", "--base-dir", dir], dir)
      expect(ok.code).toBe(0)
      expect(ok.out).toMatch(/Fast track: ELIGIBLE \(1\/8 paths, 2\/150 changed lines\)/)

      const bad = runCli(["fast-check", "--diff", "bad.diff", "--base-dir", dir, "--json"], dir)
      expect(bad.code).toBe(1)
      const parsed = JSON.parse(bad.out)
      expect(parsed.eligible).toBe(false)
      expect(parsed.reasons[0]).toContain("`package.json` is outside the fast-track allowlist")

      expect(runCli(["fast-check"], dir).code).toBe(2)
      expect(runCli(["fast-check", "--diff", "missing.diff"], dir).code).toBe(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("--help documents fast-check", () => {
    expect(HELP).toMatch(/node scripts\/merge-gate\.mjs fast-check --diff <file\|->/)
    expect(HELP).toMatch(/node scripts\/merge-gate\.mjs fast-check --repo <owner\/name> --pr <number>/)
  })
})
