import test from "node:test";
import assert from "node:assert/strict";
import { anchorsOf, nameProblems } from "../mods/agent-names/check.js";
import { ruleName } from "../mods/agent-names/namer.js";

const baseInfo = {
  space: "work",
  typed: null,
  role: null,
  panes: [{
    program: "Claude", shell: false, session: "Fix login bug",
    laneName: "auth-fix", laneNote: "Fix login for ACME-123",
    folderName: "webapp", branch: "feat/auth-fix", folder: "~/src/webapp",
    title: null,
  }],
};

test("anchorsOf extracts all anchors and normalizes PR forms", () => {
  assert.deepEqual(anchorsOf("Review PR 29 and PR#30"), ["PR#29", "PR#30"]);
  assert.deepEqual(anchorsOf("PR-29 PR #29 PR#29 #29"), ["PR#29"]);
  assert.deepEqual(anchorsOf("Fix ACME-123 and XY-9"), ["ACME-123", "XY-9"]);
  assert.deepEqual(anchorsOf("no anchors here"), []);
});

test("anchorsOf returns first anchor like the old anchor reader", () => {
  const first = (s) => anchorsOf(s)[0] ?? null;
  assert.equal(first("working on do-507 auth"), "DO-507");
  assert.equal(first("ticket DOSD-4854 deploy"), "DOSD-4854");
  assert.equal(first("review pr 29 wa docs"), "PR#29");
  assert.equal(first("merge PR #338 now"), "PR#338");
  assert.equal(first("check pr#42"), "PR#42");
  assert.equal(first("PR #29 for DO-507"), "PR#29");
  assert.equal(first("DO-507 fixes PR #29"), "DO-507");
  assert.equal(first("plain task without anchor"), null);
  assert.equal(first(null), null);
});

test("anchorsOf matches bare #29 forms but not word-glued #29", () => {
  for (const s of ["#29", "fix #29", "(#29)", "PR 29", "PR-29", "PR #29", "PR#29"]) {
    assert.deepEqual(anchorsOf(s), ["PR#29"], s);
  }
  assert.deepEqual(anchorsOf("abc#29"), []);
});

test("anchorsOf ignores version-like tickets", () => {
  for (const v of ["UTF-8", "SHA-256", "GPT-5", "HTTP-2", "ISO-8601", "RFC-9110", "NODE-22", "aes-256", "RSA-2048", "HMAC-512", "UTF-32", "SHA-384", "NODE-24"]) {
    assert.deepEqual(anchorsOf(`Use ${v} now`), [], v);
  }
});

test("anchor rule: fails when name has anchor not in durable evidence", () => {
  const problems = nameProblems("ACME-999 Login Fix", { info: baseInfo });
  assert.equal(problems[0]?.kind, "anchor");
  assert.match(problems[0].reason, /ACME-999/);
});

test("anchor rule: passes when anchor is in durable evidence", () => {
  const problems = nameProblems("ACME-123 Login Fix", { info: baseInfo });
  assert.equal(problems.some((p) => p.kind === "anchor"), false);
});

test("anchor rule: passes for PR anchor present in lane note", () => {
  const info = { ...baseInfo, panes: [{ ...baseInfo.panes[0], laneNote: "Review PR #29 docs" }] };
  assert.equal(nameProblems("PR#29 Docs Review", { info }).some((p) => p.kind === "anchor"), false);
  assert.equal(nameProblems("PR 29 Docs Review", { info }).some((p) => p.kind === "anchor"), false);
});

test("anchor rule: all anchors are checked, not just first", () => {
  const info = { ...baseInfo, panes: [{ ...baseInfo.panes[0], laneNote: "ACME-123 and ACME-456" }] };
  assert.equal(nameProblems("ACME-123 ACME-456 Fix", { info }).some((p) => p.kind === "anchor"), false);
  assert.equal(nameProblems("ACME-123 ACME-999 Fix", { info }).some((p) => p.kind === "anchor"), true);
});

test("missing-anchor: fails when lane note has anchor but name does not", () => {
  const problems = nameProblems("Login Fix", { info: baseInfo });
  assert.equal(problems.some((p) => p.kind === "missing-anchor"), true);
});

test("missing-anchor: passes when name includes an anchor from lane note", () => {
  const problems = nameProblems("ACME-123 Login Fix", { info: baseInfo });
  assert.equal(problems.some((p) => p.kind === "missing-anchor"), false);
});

test("missing-anchor: not required when lane note has no anchors", () => {
  const info = { ...baseInfo, panes: [{ ...baseInfo.panes[0], laneNote: "just do the work" }] };
  assert.equal(nameProblems("Login Fix", { info }).some((p) => p.kind === "missing-anchor"), false);
});

test("slug: rejects lane/resume/l<number> prefixes", () => {
  for (const name of ["lane-auth-fix", "resume-auth-fix", "l25-auth-fix"]) {
    const problems = nameProblems(name, { info: baseInfo });
    assert.equal(problems.some((p) => p.kind === "slug"), true, name);
  }
});

test("slug: rejects 3+ part slug equal to lane/folder/branch segment", () => {
  const info = { ...baseInfo, panes: [{ ...baseInfo.panes[0], laneName: "my-cool-feature", laneNote: "work", branch: "feat/my-cool-feature", folderName: "webapp" }] };
  assert.equal(nameProblems("my-cool-feature", { info }).some((p) => p.kind === "slug"), true);
});

test("slug: allows CVE and GHSA", () => {
  const info = { ...baseInfo, panes: [{ ...baseInfo.panes[0], laneNote: "security fix", session: "security fix", branch: "cve-2024-1234", laneName: "CVE-2024-1234", folderName: "ghsa-abcd-1234-efgh" }] };
  assert.equal(nameProblems("CVE-2024-1234 Fix", { info }).some((p) => p.kind === "slug"), false);
  assert.equal(nameProblems("GHSA-abcd-1234-efgh Fix", { info }).some((p) => p.kind === "slug"), false);
});

test("CVE and GHSA anchors are whole tokens", () => {
  assert.deepEqual(anchorsOf("Fix CVE-2024-1234"), ["CVE-2024-1234"]);
  assert.deepEqual(anchorsOf("GHSA-abcd-1234-efgh"), ["GHSA-ABCD-1234-EFGH"]);
  const info = { ...baseInfo, panes: [{ ...baseInfo.panes[0], laneNote: "Fix CVE-2024-1234", session: "Fix CVE-2024-1234", branch: "cve-2024-1234" }] };
  assert.equal(nameProblems("CVE-2024-9999 Fix", { info }).some((p) => p.kind === "anchor"), true);
  assert.equal(nameProblems("CVE-2024-1234 Fix", { info }).some((p) => p.kind === "anchor"), false);
});

test("slug: allows normal names", () => {
  assert.equal(nameProblems("ACME-123 Login Fix", { info: baseInfo }).some((p) => p.kind === "slug"), false);
});

test("duplicate: fails when another tab has same words ignoring case/glyph/accents", () => {
  const problems = nameProblems("Login Fix", { info: { ...baseInfo, panes: [{ ...baseInfo.panes[0], laneNote: "x" }] }, others: ["◈ Login Fix"] });
  assert.equal(problems.some((p) => p.kind === "duplicate"), true);
});

test("duplicate: passes when names differ", () => {
  const info = { ...baseInfo, panes: [{ ...baseInfo.panes[0], laneNote: "x" }] };
  assert.equal(nameProblems("Login Fix", { info, others: ["Signup Fix"] }).some((p) => p.kind === "duplicate"), false);
});

test("duplicate: accents are ignored for comparison", () => {
  const info = { ...baseInfo, panes: [{ ...baseInfo.panes[0], laneNote: "x" }] };
  assert.equal(nameProblems("Optimización API", { info, others: ["Optimizacion API"] }).some((p) => p.kind === "duplicate"), true);
});

test("empty name is a problem", () => {
  assert.equal(nameProblems("", { info: baseInfo })[0]?.kind, "empty");
  assert.equal(nameProblems("◈ ", { info: baseInfo })[0]?.kind, "empty");
});

test("human-owned names are never checked", () => {
  assert.deepEqual(nameProblems("lane-bad-name ACME-999", { info: baseInfo, humanOwned: true, others: ["lane-bad-name ACME-999"] }), []);
});

test("anchorsOf PR_RE is not quadratic on long spaced input", () => {
  const t0 = Date.now();
  assert.deepEqual(anchorsOf("pr" + " ".repeat(200000) + "x"), []);
  assert.equal(Date.now() - t0 < 500, true);
});

test("anchorsOf required skips ordinary number words but keeps real tickets", () => {
  assert.deepEqual(anchorsOf("phase-2 billing cleanup", { required: true }), []);
  assert.deepEqual(anchorsOf("step-3 opus-4", { required: true }), []);
  assert.deepEqual(anchorsOf("ABC-12", { required: true }), ["ABC-12"]);
  assert.deepEqual(anchorsOf("sc-12345", { required: true }), ["SC-12345"]);
  assert.deepEqual(anchorsOf("phase-2 sc-12345", { required: true }), ["SC-12345"]);
  // default unchanged
  assert.deepEqual(anchorsOf("phase-2 billing cleanup"), ["PHASE-2"]);
});

test("missing-anchor ignores ordinary number words in lane note", () => {
  const info = { ...baseInfo, panes: [{ ...baseInfo.panes[0], laneNote: "phase-2 billing cleanup", session: "Billing cleanup", laneName: null }] };
  assert.equal(nameProblems("Billing Cleanup", { info }).some((p) => p.kind === "missing-anchor"), false);
});

test("missing-anchor still requires real ticket anchors in lane note", () => {
  const info = { ...baseInfo, panes: [{ ...baseInfo.panes[0], laneNote: "sc-12345 billing", session: "Billing cleanup", laneName: null }] };
  assert.equal(nameProblems("Billing Cleanup", { info }).some((p) => p.kind === "missing-anchor"), true);
  assert.equal(nameProblems("SC-12345 Billing Cleanup", { info }).some((p) => p.kind === "missing-anchor"), false);
});

test("anchor check accepts loose ticket separators in evidence for tickets only", () => {
  const info = { ...baseInfo, panes: [{ ...baseInfo.panes[0], laneNote: "phase 2 billing cleanup", session: "Billing cleanup", branch: "phase_2", laneName: null }] };
  assert.equal(nameProblems("PHASE-2 Billing Cleanup", { info }).some((p) => p.kind === "anchor"), false);
  const other = { ...info, panes: [{ ...info.panes[0], laneNote: "PR_77 and CVE 2026 1234", branch: "main" }] };
  assert.equal(nameProblems("PR#77 Billing", { info: other }).some((p) => p.kind === "anchor"), true);
  assert.equal(nameProblems("CVE-2026-1234 Billing", { info: other }).some((p) => p.kind === "anchor"), true);
});

test("anchorsOf does not match PR inside GHSA id", () => {
  assert.deepEqual(anchorsOf("GHSA-cfgh-pr23-jmpx"), ["GHSA-CFGH-PR23-JMPX"]);
});

test("laneOf is evidence for anchor check", () => {
  const info = { ...baseInfo, panes: [{ ...baseInfo.panes[0], laneNote: "work", session: "Migration", laneName: null, laneOf: "ACME-123 Migration" }] };
  assert.equal(nameProblems("ACME-123 Migration", { info }).some((p) => p.kind === "anchor"), false);
});

test("lane note Upgrade to NODE-22 does not demand an anchor", () => {
  const info = { ...baseInfo, panes: [{ ...baseInfo.panes[0], laneNote: "Upgrade to NODE-22", session: "Upgrade runtime", laneName: null }] };
  assert.equal(nameProblems("Runtime Upgrade", { info }).some((p) => p.kind === "missing-anchor"), false);
});

test("ruleName uses anchorsOf for PR-29 lane note", () => {
  const name = ruleName({
    role: "driver",
    panes: [{ program: "Claude", shell: false, session: "docs review", laneNote: "Fix #29", folderName: "app" }],
  });
  assert.match(name, /^↳ PR#29/);
});

test("a loose ticket is not read out of a CVE or GHSA id, nor across two fields", () => {
  const has = (name, space, session) => nameProblems(name, {
    info: { ...baseInfo, space, panes: [{ ...baseInfo.panes[0], laneNote: null, session }] },
  }).some((p) => p.kind === "anchor");
  assert.equal(has("CVE-2026 Fix", "work", "Fix CVE-2026-1234"), true);
  assert.equal(has("ABCD-1234 Fix", "work", "Fix GHSA-abcd-1234-5678"), true);
  assert.equal(has("ACME-123 Fix", "acme", "123 fix"), true);
  assert.equal(has("ACME-123 Fix", "work", "acme 123 fix"), false);
});
