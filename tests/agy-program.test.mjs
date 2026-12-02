import test from "node:test";
import assert from "node:assert/strict";

import { isAgyProgram, isClaudeProgram } from "../mods/agent-names/namer.js";

test("agy is recognised by name or key", () => {
  assert.equal(isAgyProgram({ name: "agy" }), true);
  assert.equal(isAgyProgram({ key: "antigravity" }), true);
  assert.equal(isAgyProgram({ key: "agy" }), true);
});

test("claude is recognised by name or key", () => {
  assert.equal(isClaudeProgram({ name: "Claude Code" }), true);
  assert.equal(isClaudeProgram({ key: "claude" }), true);
});

test("a codex program is neither agy nor claude", () => {
  const codex = { key: "codex", name: "Codex" };
  assert.equal(isAgyProgram(codex), false);
  assert.equal(isClaudeProgram(codex), false);
});

test("agy is not claude and claude is not agy", () => {
  assert.equal(isClaudeProgram({ name: "agy" }), false);
  assert.equal(isAgyProgram({ name: "Claude Code" }), false);
});
