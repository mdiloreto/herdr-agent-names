import test from "node:test";
import assert from "node:assert/strict";
import { mergeSettings, parseDuration, dirFromImportMeta } from "../mods/agent-names/settings.js";

test("settings parsing validates durations, merges overrides and reports problems", () => {
  assert.equal(parseDuration("10m", 1), 600000);
  assert.equal(parseDuration("24h", 1), 86400000);
  assert.equal(parseDuration("bad", 42), 42);
  assert.equal(dirFromImportMeta("file:///tmp/mods/herdr-agent-names/main.js"), "/tmp/mods/herdr-agent-names");

  const { settings, problems } = mergeSettings({
    tabs: { namers: [], remote: false, read_screen: false, unknown_key: 1 },
    cleanup: { enabled: false },
  });
  assert.deepEqual(settings.tabs.namers, []);
  assert.equal(settings.tabs.remote, false);
  assert.equal(settings.tabs.read_screen, false);
  assert.equal(settings.cleanup.enabled, false);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /unknown_key/);

  const defaults = mergeSettings({});
  assert.deepEqual(defaults.settings.tabs.namers, ["agy", "opencode", "claude"]);
  assert.equal(defaults.settings.tabs.opencode_free_models_file, ".local/state/hierarchical-implementation/free-models.json");
  assert.equal(defaults.settings.tabs.read_screen, true);
  assert.equal(defaults.settings.cleanup.enabled, true);
});
