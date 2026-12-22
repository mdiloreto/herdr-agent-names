// Drives the real mod (main.js) against a fake Herdr host: only the "herdr" and
// "gpui-kit" modules, which exist inside the app, are replaced.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { mock } from "node:test";

const HOST = `
const h = () => globalThis.fakeHerdr;
export const panes = () => h().panes;
export const spaces = () => h().spaces;
export const terminals = () => h().terminals;
export const shared = (key) => h().shared[key];
export const setShared = (key, value) => {
  const f = h();
  const v = JSON.parse(JSON.stringify(value));
  if (f.buffer) { f.pendingShared[key] = v; return; }
  f.shared[key] = v;
};
export const run = (name, args) => { h().runs.push({ command: name, ...args }); };
export const home = () => "/home/me";
export const appHome = () => "/home/me/.config/herdr-app";
export const focused = () => null;
export const checking = () => false;
export const exec = async () => ({ code: 1, stdout: "", stderr: "" });
export const hc = async () => ({ code: 0, stdout: JSON.stringify({ text: "screen text" }) });
export const readTextFile = async () => null;
export const writeTextFile = async () => null;
`;
const KIT = `
export class View {}
export const div = () => { const el = { id: () => el, size: () => el }; return el; };
`;
const stubs = { herdr: HOST, "gpui-kit": KIT };
registerHooks({
  resolve: (specifier, context, next) => Object.hasOwn(stubs, specifier)
    ? { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true }
    : next(specifier, context),
});
const { default: AgentNames } = await import("../mods/agent-names/main.js");

const MINUTE = 60 * 1000;
const TYPED = "agent-names.typed";
const OWNED = "agent-names.tabs";
const NAMED = "agent-names.named";
const settle = () => new Promise((resolve) => setImmediate(resolve));

// One space with one tab running one Claude session.
function host(t) {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2030-01-01T00:00:00Z") });
  t.after(() => mock.timers.reset());
  const tab = { id: "t1", name: "1", named: false };
  const term = { address: "term-1", turn: 1, status: "working", labels: { "agent.title": "Fix login redirect" } };
  const pane = {
    pane: "p1", tab: "t1", terminal: "term-1", title: "", status: "working", cwd: "/home/me/app",
    program: { key: "claude", name: "Claude Code", agent: true },
  };
  const fake = {
    tab, term, pane, panes: [pane], terminals: [term], shared: {}, runs: [], prompts: [], reply: "Login Redirect",
    spaces: [{ id: "s1", name: "app", machine: null, tabs: [tab] }],
    buffer: false, pendingShared: {},
  };
  globalThis.fakeHerdr = fake;
  // What Herdr does with a tab.rename, some time after it was asked.
  fake.land = (name) => Object.assign(tab, { name, named: true });
  fake.flushShared = () => { Object.assign(fake.shared, fake.pendingShared); fake.pendingShared = {}; };
  return fake;
}

async function mount(fake) {
  const cx = { notify() {}, sleep: async () => {}, timer: { every() {} }, spawn: (fn) => fn(cx) };
  const view = new AgentNames();
  view.init({}, cx);
  view.settings.cleanup.enabled = false;
  view.inferName = async (prompt) => {
    fake.prompts.push(prompt);
    return { name: fake.reply, by: "fake" };
  };
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(view.loaded, true);
  return {
    view,
    render: () => view.render(cx),
    async cycle() {
      view.render(cx);
      view.drainQueue(cx);
      for (let i = 0; i < 5; i++) await settle();
    },
  };
}

test("a tab is not named again when only its status, step or lane state changed", async (t) => {
  const fake = host(t);
  const mod = await mount(fake);
  await mod.cycle();
  fake.land("Login Redirect");
  await mod.cycle();
  assert.equal(fake.prompts.length, 1);

  for (const [status, msg] of [["idle", "Waiting"], ["working", "Running tests"], ["blocked", "Needs an answer"]]) {
    mock.timers.tick(11 * MINUTE);
    fake.pane.status = fake.term.status = status;
    fake.term.report = { msg };
    fake.term.labels.lane_state = status;
    await mod.cycle();
  }
  assert.equal(fake.prompts.length, 1);
});

test("our own rename is not taken for a typed name when the mod reloads before it lands", async (t) => {
  const fake = host(t);
  fake.land("Old Name");
  fake.shared[OWNED] = { t1: "Old Name" };
  const before = await mount(fake);
  await before.cycle();
  assert.deepEqual(fake.runs, [{ command: "tab.rename", id: "t1", name: "Login Redirect" }]);

  const after = await mount(fake);
  fake.land("Login Redirect");
  after.render();
  assert.deepEqual(fake.shared[TYPED] ?? {}, {});
  assert.equal(fake.shared[OWNED].t1, "Login Redirect");
});

test("our own rename is not taken for a typed name when a second one is sent before it lands", async (t) => {
  const fake = host(t);
  fake.land("Old Name");
  fake.shared[OWNED] = { t1: "Old Name" };
  const mod = await mount(fake);
  await mod.cycle();
  mock.timers.tick(11 * MINUTE);
  fake.term.labels["agent.title"] = "Add signup form";
  fake.reply = "Signup Form";
  await mod.cycle();
  assert.deepEqual(fake.runs.map((r) => r.name), ["Login Redirect", "Signup Form"]);

  fake.land("Login Redirect");
  mod.render();
  fake.land("Signup Form");
  mod.render();
  assert.deepEqual(fake.shared[TYPED] ?? {}, {});
  assert.equal(fake.shared[OWNED].t1, "Signup Form");
});

test("a changed session title after the window names the tab again and the prompt has `Current name: Login Redirect`", async (t) => {
  const fake = host(t);
  const mod = await mount(fake);
  await mod.cycle();
  fake.land("Login Redirect");
  await mod.cycle();
  assert.equal(fake.prompts.length, 1);

  mock.timers.tick(11 * MINUTE);
  fake.term.labels["agent.title"] = "Fix login redirect loop";
  fake.reply = "Login Redirect Loop";
  await mod.cycle();
  assert.equal(fake.prompts.length, 2);
  assert.match(fake.prompts[1], /Current name: Login Redirect/);
});

test("an old-format stored fp triggers one evaluation and is replaced with v3", async (t) => {
  const fake = host(t);
  fake.land("Login Redirect");
  fake.shared[OWNED] = { t1: "Login Redirect" };
  fake.shared[NAMED] = { t1: { fp: "Space: app\nPane 1: Claude Code, working, session \"Fix login redirect\", folder ~/app", at: Date.parse("2029-01-01T00:00:00Z") } };
  const mod = await mount(fake);
  await mod.cycle();
  assert.equal(fake.prompts.length, 1);
  assert.match(fake.prompts[0], /Current name: Login Redirect/);
  assert.match(fake.shared[NAMED].t1.fp, /^v3\n/);
});

test("an agent with a step but no session or title is named again once its turn count grows enough", async (t) => {
  const fake = host(t);
  fake.term.labels = {};
  fake.term.report = { msg: "Thinking" };
  fake.pane.title = "";
  fake.reply = "Agent Work";
  const mod = await mount(fake);
  await mod.cycle();
  fake.land("Agent Work");
  await mod.cycle();
  assert.equal(fake.prompts.length, 1);

  mock.timers.tick(11 * MINUTE);
  fake.term.turn = 8;
  fake.reply = "Agent Work Again";
  await mod.cycle();
  assert.equal(fake.prompts.length, 2);
});

test("a name a person types after ours landed is stored as typed, including when it is an older name of ours", async (t) => {
  const fake = host(t);
  fake.land("Old Name");
  fake.shared[OWNED] = { t1: "Old Name" };
  const mod = await mount(fake);
  await mod.cycle();
  fake.land("Login Redirect");
  await mod.cycle();

  fake.tab.name = "My Custom Name";
  fake.tab.named = true;
  mod.render();
  assert.equal(fake.shared[TYPED].t1, "My Custom Name");

  fake.tab.name = "Old Name";
  mod.render();
  assert.equal(fake.shared[TYPED].t1, "Old Name");
});

test("restores a typed name after restart even when sent list already holds it", async (t) => {
  const fake = host(t);
  fake.tab.name = "1";
  fake.tab.named = true;
  fake.pane = { pane: "p1", tab: "t1", terminal: "term-1", title: "zsh", status: null, cwd: "/home/me/app", program: { key: "zsh", name: "zsh", shell: true } };
  fake.panes = [fake.pane];
  fake.term = { address: "term-1", turn: 1, status: null, labels: {} };
  fake.terminals = [fake.term];
  fake.shared[OWNED] = { t1: "1" };
  fake.shared[TYPED] = { t1: "My Project" };
  fake.shared["agent-names.sent"] = { t1: ["My Project"] };
  const mod = await mount(fake);
  mod.render();
  assert.deepEqual(fake.runs, [{ command: "tab.rename", id: "t1", name: "My Project" }]);
  mod.render();
  assert.deepEqual(fake.runs, [{ command: "tab.rename", id: "t1", name: "My Project" }]);
});

test("renames sent back to back survive a host where shared() returns a new value only later", async (t) => {
  const fake = host(t);
  fake.buffer = true;
  const mod = await mount(fake);
  mod.view.rename("t1", "Name One");
  mod.view.rename("t2", "Name Two");
  fake.flushShared();
  assert.deepEqual(fake.shared["agent-names.sent"], { t1: ["Name One"], t2: ["Name Two"] });
});

test("old landed rename does not delay correction of a tool lane slug", async (t) => {
  const fake = host(t);
  fake.land("Old Name");
  fake.shared[OWNED] = { t1: "Old Name" };
  fake.shared[NAMED] = { t1: { fp: "v3\nold", at: Date.parse("2029-12-31T00:00:00Z"), by: "fake" } };
  fake.shared["agent-names.sent"] = { t1: ["Old Name"] };
  const mod = await mount(fake);
  // tool renames tab to a lane slug
  fake.tab.name = "lane-auth-fix";
  fake.tab.named = true;
  fake.term.labels.lane_name = "auth-fix";
  fake.term.labels.lane_mode = "driver";
  fake.term.labels.lane_of = "coord-1";
  const replies = ["PR 77 Fix", "Login Fix"]; // PR 77 is nowhere in the evidence
  let calls = 0;
  mod.view.inferName = async (prompt) => {
    calls++;
    fake.prompts.push(prompt);
    return { name: replies[Math.min(calls - 1, replies.length - 1)], by: "fake" };
  };
  await mod.cycle(); // bad current name -> correction, reply fails
  assert.equal(calls, 1);
  await mod.cycle(); // next correction starts at once
  assert.equal(calls, 2);
});

test("buffered shared writes do not lose a live human rename", async (t) => {
  const fake = host(t);
  fake.land("Old Name");
  fake.shared[OWNED] = { t1: "Old Name" };
  fake.shared[NAMED] = { t1: { fp: "v3\nold", at: Date.parse("2029-12-31T00:00:00Z"), by: "fake" } };
  const mod = await mount(fake);
  // person renames live
  fake.tab.name = "PR 77 Notes";
  fake.tab.named = true;
  fake.buffer = true;
  mod.render();
  mod.render();
  mod.view.drainQueue({ notify() {}, sleep: async () => {}, spawn: (fn) => fn({ sleep: async () => {}, notify() {} }) });
  for (let i = 0; i < 5; i++) await settle();
  fake.flushShared();
  assert.equal(fake.prompts.length, 0);
  assert.deepEqual(fake.runs, []);
  assert.equal(fake.shared[TYPED].t1, "PR 77 Notes");
});

for (const fp of ["v3\nold", "old-v2"]) {
  test(`a live human rename to a name with a role glyph is kept while shared() is behind (${fp.slice(-3)})`, async (t) => {
    const fake = host(t);
    fake.land("Old Name");
    fake.shared[OWNED] = { t1: "Old Name" };
    fake.shared[NAMED] = { t1: { fp, at: Date.now(), by: "fake" } };
    const mod = await mount(fake);
    mod.render(); // the mod has seen "Old Name", so the next name is a live rename
    fake.tab.name = "◈ PR 77 Notes";
    fake.buffer = true;
    for (let i = 0; i < 3; i++) await mod.cycle();
    fake.flushShared();
    await mod.cycle();
    assert.equal(fake.prompts.length, 0);
    assert.deepEqual(fake.runs, []);
    fake.flushShared();
    assert.equal(fake.shared[TYPED].t1, "◈ PR 77 Notes");
  });
}

test("our own rename that landed is not taken for a typed name while shared() is still behind", async (t) => {
  const fake = host(t);
  const mod = await mount(fake);
  await mod.cycle();
  fake.buffer = true;
  fake.land("Login Redirect");
  mod.render();
  mod.render();
  fake.flushShared();
  assert.deepEqual(fake.shared[TYPED] ?? {}, {});
  assert.equal(fake.shared[OWNED].t1, "Login Redirect");
});

test("a tab whose own landed name is in shared sent and owned, with a different typed name, on an idle shell: three renders send exactly one tab.rename", async (t) => {
  const fake = host(t);
  fake.tab.name = "My Project";
  fake.tab.named = true;
  fake.pane = { pane: "p1", tab: "t1", terminal: "term-1", title: "zsh", status: null, cwd: "/home/me/app", program: { key: "zsh", name: "zsh", shell: true } };
  fake.panes = [fake.pane];
  fake.term = { address: "term-1", turn: 1, status: null, labels: {} };
  fake.terminals = [fake.term];
  fake.shared[OWNED] = { t1: "My Project" };
  fake.shared[TYPED] = { t1: "Preferred Name" };
  fake.shared["agent-names.sent"] = { t1: ["My Project"] };
  const mod = await mount(fake);
  mod.render();
  mod.render();
  mod.render();
  assert.deepEqual(fake.runs, [{ command: "tab.rename", id: "t1", name: "Preferred Name" }]);
});

test("a bad reply is rejected and corrected with reason, limited to 3 calls", async (t) => {
  const fake = host(t);
  const names = ["lane-auth-fix", "lane-auth-fix", "Login Fix"];
  fake.reply = names[0];
  const mod = await mount(fake);
  mod.view.inferName = async (prompt) => {
    fake.prompts.push(prompt);
    return { name: names[Math.min(fake.prompts.length - 1, names.length - 1)], by: "fake" };
  };
  await mod.cycle(); // call 1, bad
  assert.equal(fake.prompts.length, 1);
  assert.deepEqual(fake.runs, []);
  assert.equal(fake.shared[NAMED].t1.rejected.name, "Lane-Auth-Fix");

  await mod.cycle(); // call 2 (1st correction, immediate), bad
  assert.equal(fake.prompts.length, 2);
  assert.match(fake.prompts[1], /Rejected name: Lane-Auth-Fix/);
  assert.match(fake.prompts[1], /slug/);

  mock.timers.tick(11 * MINUTE);
  await mod.cycle(); // call 3 (2nd correction, waits for window), good
  assert.equal(fake.prompts.length, 3);
  assert.deepEqual(fake.runs, [{ command: "tab.rename", id: "t1", name: "Login Fix" }]);
});

test("fixes never reset on same fp when a passing reply never lands", async (t) => {
  const fake = host(t);
  fake.land("lane-bad-name");
  fake.shared[OWNED] = { t1: "lane-bad-name" };
  fake.shared[NAMED] = { t1: { fp: "v3\nold", at: Date.parse("2029-12-31T00:00:00Z"), by: "fake" } };
  fake.term.labels["agent.title"] = "Fix login";
  fake.reply = "Login Fix";
  const mod = await mount(fake);
  for (let i = 0; i < 6; i++) {
    await mod.cycle();
    mock.timers.tick(11 * MINUTE);
  }
  assert.equal(fake.prompts.length <= 3, true);
  assert.equal(fake.prompts.length, 3);
});

test("duplicate after a passing landed name uses 3 calls total and waits for the second correction", async (t) => {
  const fake = host(t);
  const tab2 = { id: "t2", name: "2", named: false }; // no pane, so only t1 is ever named
  fake.spaces = [{ id: "s1", name: "app", machine: null, tabs: [fake.tab, tab2] }];
  let calls = 0;
  const replies = ["Login Fix", "PR 77 Fix"]; // PR 77 is nowhere in the evidence
  const mod = await mount(fake);
  mod.view.inferName = async (prompt) => {
    calls++;
    fake.prompts.push(prompt);
    return { name: replies[Math.min(calls - 1, replies.length - 1)], by: "fake" };
  };
  await mod.cycle(); // call 1: passes
  fake.land("Login Fix");
  // t2 becomes a human-typed name that collides with t1
  tab2.name = "Login Fix";
  tab2.named = true;
  fake.shared[TYPED] = { ...(fake.shared[TYPED] ?? {}), t2: "Login Fix" };
  await mod.cycle(); // call 2: first correction, immediate
  assert.equal(calls, 2);
  await mod.cycle();
  assert.equal(calls, 2); // second correction waits for window
  mock.timers.tick(11 * MINUTE);
  await mod.cycle(); // call 3
  assert.equal(calls, 3);
  mock.timers.tick(11 * MINUTE);
  await mod.cycle();
  assert.equal(calls, 3);
});

test("correction stops after 3 calls total", async (t) => {
  const fake = host(t);
  fake.reply = "lane-bad-name";
  const mod = await mount(fake);
  await mod.cycle(); // 1
  await mod.cycle(); // 2
  mock.timers.tick(11 * MINUTE);
  await mod.cycle(); // 3
  assert.equal(fake.prompts.length, 3);
  mock.timers.tick(11 * MINUTE);
  await mod.cycle();
  assert.equal(fake.prompts.length, 3);
  // The slug is never applied; the rule-made name is, once.
  assert.deepEqual(fake.runs.map((r) => r.name), ["Fix Login Redirect"]);
});

test("an unnamed tab with a ticket in lane note is not checked as a bad name", async (t) => {
  const fake = host(t);
  fake.tab.name = "1";
  fake.tab.named = false;
  fake.term.labels = { lane_note: "Fix ACME-123" };
  fake.reply = "ACME-123 Login Fix";
  const mod = await mount(fake);
  await mod.cycle();
  assert.equal(fake.prompts.length, 1);
  assert.doesNotMatch(fake.prompts[0], /Rejected name:/);
});

test("a current bad name queues correction with Rejected line at once", async (t) => {
  const fake = host(t);
  fake.land("lane-auth-fix");
  fake.shared[OWNED] = { t1: "lane-auth-fix" };
  fake.shared[NAMED] = { t1: { fp: "v3\nold", at: Date.parse("2029-12-31T00:00:00Z"), by: "fake" } };
  fake.term.labels["agent.title"] = "Fix login";
  fake.reply = "Login Fix";
  const mod = await mount(fake);
  await mod.cycle();
  assert.equal(fake.prompts.length, 1);
  assert.match(fake.prompts[0], /Rejected name: lane-auth-fix/);
  assert.doesNotMatch(fake.prompts[0], /Current name:/);
  assert.deepEqual(fake.runs, [{ command: "tab.rename", id: "t1", name: "Login Fix" }]);
});

test("no second job while one runs and evidence change is named later", async (t) => {
  const fake = host(t);
  let resolveName;
  let calls = 0;
  const mod = await mount(fake);
  mod.view.inferName = async (prompt) => {
    fake.prompts.push(prompt);
    calls++;
    if (calls === 1) return await new Promise((r) => { resolveName = r; });
    return { name: "Signup Form", by: "fake" };
  };
  mod.render();
  mod.view.drainQueue({ notify() {}, sleep: async () => {}, spawn: (fn) => fn({ sleep: async () => {}, notify() {} }) });
  await settle();
  assert.equal(calls, 1);
  // evidence changes while job runs
  fake.term.labels["agent.title"] = "Add signup form";
  mod.render();
  mod.view.drainQueue({ notify() {}, sleep: async () => {}, spawn: (fn) => fn({ sleep: async () => {}, notify() {} }) });
  await settle();
  assert.equal(calls, 1); // no second job
  resolveName({ name: "Login Redirect", by: "fake" });
  for (let i = 0; i < 5; i++) await settle();
  // land the rename; changed evidence waits for the rename window
  fake.land("Login Redirect");
  mock.timers.tick(11 * MINUTE);
  await mod.cycle();
  assert.equal(calls, 2);
  assert.deepEqual(fake.runs.map((r) => r.name), ["Login Redirect", "Signup Form"]);
});

test("changed evidence waits for the rename window (no justApplied fast path)", async (t) => {
  const fake = host(t);
  const mod = await mount(fake);
  await mod.cycle();
  fake.land("Login Redirect");
  await mod.cycle();
  assert.equal(fake.prompts.length, 1);

  mock.timers.tick(1 * MINUTE);
  fake.term.labels["agent.title"] = "Fix login redirect loop";
  await mod.cycle();
  assert.equal(fake.prompts.length, 1);

  mock.timers.tick(10 * MINUTE);
  await mod.cycle();
  assert.equal(fake.prompts.length, 2);
});

test("human-owned name is never corrected by check", async (t) => {
  const fake = host(t);
  // typed name is a slug that would fail the check, but human-owned names are never corrected
  fake.tab.name = "lane-bad-slug";
  fake.tab.named = true;
  fake.shared[TYPED] = { t1: "lane-bad-slug" };
  fake.reply = "Login Redirect";
  const mod = await mount(fake);
  mod.render(); // computes real fp, no rename sent
  const fp = mod.view.queue.get("t1")?.fp;
  assert.match(fp, /^v3\n/);
  fake.shared[NAMED] = { t1: { fp, at: Date.now(), by: "fake" } };
  mod.view.queue.clear();
  fake.prompts.length = 0;
  fake.runs.length = 0;
  await mod.cycle();
  assert.equal(fake.prompts.length, 0);
  assert.deepEqual(fake.runs, []);
});

test("tool lane name at first sight does not create a typed-name cancel loop", async (t) => {
  const fake = host(t);
  fake.tab.name = "lane-auth-fix";
  fake.tab.named = true;
  fake.shared[NAMED] = { t1: { fp: "v3\nold", at: Date.parse("2029-12-31T00:00:00Z") } };
  // make pane expose a lane name matching the tool name
  fake.term.labels.lane_name = "auth-fix";
  fake.term.labels.lane_mode = "driver";
  fake.term.labels.lane_of = "coord-1";
  let resolveName;
  let calls = 0;
  const mod = await mount(fake);
  mod.view.inferName = async (prompt) => {
    calls++;
    fake.prompts.push(prompt);
    return await new Promise((r) => { resolveName = r; });
  };
  mod.render();
  mod.view.drainQueue({ notify() {}, sleep: async () => {}, spawn: (fn) => fn({ sleep: async () => {}, notify() {} }) });
  await settle();
  assert.equal(calls, 1);
  // second render while job is in flight must not cancel/restart it
  mod.render();
  mod.view.drainQueue({ notify() {}, sleep: async () => {}, spawn: (fn) => fn({ sleep: async () => {}, notify() {} }) });
  await settle();
  assert.equal(calls, 1);
  resolveName({ name: "Login Redirect", by: "fake" });
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(calls, 1);
  assert.deepEqual(fake.runs, [{ command: "tab.rename", id: "t1", name: "↳ Login Redirect" }]);
  assert.notEqual(fake.shared[TYPED]?.t1, "lane-auth-fix");
});

test("duplicate pair: first stays, second is corrected", async (t) => {
  const fake = host(t);
  // two tabs in same space
  const tab2 = { id: "t2", name: "2", named: false };
  fake.tab2 = tab2;
  fake.spaces = [{ id: "s1", name: "app", machine: null, tabs: [fake.tab, tab2] }];
  const term2 = { address: "term-2", turn: 1, status: "working", labels: { "agent.title": "Fix login redirect" } };
  fake.terminals = [fake.term, term2];
  fake.panes = [
    fake.pane,
    { pane: "p2", tab: "t2", terminal: "term-2", title: "", status: "working", cwd: "/home/me/app", program: { key: "claude", name: "Claude Code", agent: true } },
  ];
  const replies = ["Login Fix", "Login Fix", "Login Fix 2"];
  const mod = await mount(fake);
  mod.view.inferName = async (prompt) => {
    fake.prompts.push(prompt);
    return { name: replies[Math.min(fake.prompts.length - 1, replies.length - 1)], by: "fake" };
  };
  await mod.cycle();
  // land first renames so the next render sees the duplicate
  for (const r of fake.runs) {
    if (r.id === "t1") fake.land(r.name);
    if (r.id === "t2") { tab2.name = r.name; tab2.named = true; }
  }
  await mod.cycle();
  const t1Renames = fake.runs.filter((r) => r.id === "t1");
  const t2Renames = fake.runs.filter((r) => r.id === "t2");
  assert.equal(t1Renames.length, 1);
  assert.equal(t1Renames[0].name, "Login Fix");
  assert.equal(t2Renames.length, 2);
  assert.equal(t2Renames[0].name, "Login Fix");
  assert.equal(t2Renames[1].name, "Login Fix 2");
  assert.equal(fake.prompts.length, 3);
  assert.match(fake.prompts[2], /Rejected name: Login Fix/);
  assert.match(fake.prompts[2], /Other tabs:.*Login Fix/);
});

test("a waiting job carries the latest rejection", async (t) => {
  const fake = host(t);
  const tab2 = { id: "t2", name: "2", named: false };
  fake.spaces = [{ id: "s1", name: "app", machine: null, tabs: [fake.tab, tab2] }];
  const term2 = { address: "term-2", turn: 1, status: "working", labels: { "agent.title": "Ship feature" } };
  fake.terminals = [fake.term, term2];
  fake.panes = [
    fake.pane,
    { pane: "p2", tab: "t2", terminal: "term-2", title: "", status: "working", cwd: "/home/me/app", program: { key: "claude", name: "Claude Code", agent: true } },
  ];
  let resolveFirst;
  const prompts = [];
  const mod = await mount(fake);
  mod.view.inferName = async (prompt, fallback, opts) => {
    prompts.push(prompt);
    if (prompts.length === 1) return await new Promise((r) => { resolveFirst = r; });
    return { name: "Ship Feature", by: "fake" };
  };
  mod.render();
  mod.view.drainQueue({ notify() {}, sleep: async () => {}, spawn: (fn) => fn({ sleep: async () => {}, notify() {} }) });
  await settle();
  assert.equal(prompts.length, 1); // first tab in flight, second waiting
  assert.equal(mod.view.inflight.has("t1"), true);
  assert.equal(mod.view.queue.has("t2"), true);
  // second tab becomes a bad mod-owned name with the same evidence
  tab2.name = "lane-bad-name";
  tab2.named = true;
  fake.shared[OWNED] = { ...(fake.shared[OWNED] ?? {}), t2: "lane-bad-name" };
  mod.render();
  resolveFirst({ name: "Login Redirect", by: "fake" });
  for (let i = 0; i < 8; i++) await settle();
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /Rejected name: lane-bad-name/);
});

test("typed current name PR is not evidence for a new name (apply uses typedCurrent false)", async (t) => {
  const fake = host(t);
  fake.tab.name = "PR 77 Notes";
  fake.tab.named = true;
  fake.shared[TYPED] = { t1: "PR 77 Notes" };
  fake.reply = "PR#77 Login Fix";
  const mod = await mount(fake);
  for (let i = 0; i < 6; i++) {
    await mod.cycle();
    mock.timers.tick(11 * MINUTE);
  }
  assert.equal(fake.prompts.length, 3);
  assert.deepEqual(fake.runs, []);
  assert.equal(fake.tab.name, "PR 77 Notes");
});

test("rule fallback hourly wait wins even when current name fails the check", async (t) => {
  const fake = host(t);
  fake.land("lane-bad-name");
  fake.shared[OWNED] = { t1: "lane-bad-name" };
  fake.shared[NAMED] = { t1: { fp: "v3\nold", at: Date.parse("2029-12-31T00:00:00Z"), by: "fake" } };
  fake.term.labels["agent.title"] = "Fix login";
  const mod = await mount(fake);
  let calls = 0;
  mod.view.inferName = async (prompt) => {
    calls++;
    fake.prompts.push(prompt);
    return { name: "lane-still-bad", by: "rule" };
  };
  await mod.cycle();
  assert.equal(calls, 1);
  assert.deepEqual(fake.runs, []);
  await mod.cycle();
  await mod.cycle();
  assert.equal(calls, 1);
  mock.timers.tick(61 * MINUTE);
  await mod.cycle();
  assert.equal(calls, 2);
  assert.deepEqual(fake.runs, []);
});

test("rule fallback is retried once an hour and does not spend fixes", async (t) => {
  const fake = host(t);
  fake.reply = "Login Redirect";
  const mod = await mount(fake);
  let calls = 0;
  mod.view.inferName = async (prompt) => {
    calls++;
    fake.prompts.push(prompt);
    return { name: "Login Redirect", by: "rule" };
  };
  await mod.cycle();
  assert.equal(calls, 1);
  assert.deepEqual(fake.runs, [{ command: "tab.rename", id: "t1", name: "Login Redirect" }]);
  assert.equal(fake.shared[NAMED].t1.by, "rule");
  assert.equal(fake.shared[NAMED].t1.fixes, undefined);

  fake.land("Login Redirect");
  await mod.cycle(); // before an hour
  assert.equal(calls, 1);

  mock.timers.tick(61 * MINUTE);
  await mod.cycle(); // after an hour
  assert.equal(calls, 2);
  assert.equal(fake.shared[NAMED].t1.fixes, undefined);
});

test("v3 evaluation after update: human-owned adopted, mod-owned evaluated once", async (t) => {
  const fake = host(t);
  fake.land("Login Redirect");
  fake.shared[OWNED] = { t1: "Login Redirect" };
  fake.shared[TYPED] = { t1: "Login Redirect" };
  fake.shared[NAMED] = { t1: { fp: "old-v2", at: Date.parse("2029-01-01T00:00:00Z") } };

  // mod-owned tab with old fingerprint: evaluated once
  const tab2 = { id: "t2", name: "Old Name", named: true };
  fake.spaces = [{ id: "s1", name: "app", machine: null, tabs: [fake.tab, tab2] }];
  const term2 = { address: "term-2", turn: 1, status: "working", labels: { "agent.title": "Ship feature" } };
  fake.terminals = [fake.term, term2];
  fake.panes = [
    fake.pane,
    { pane: "p2", tab: "t2", terminal: "term-2", title: "", status: "working", cwd: "/home/me/app", program: { key: "claude", name: "Claude Code", agent: true } },
  ];
  fake.shared[OWNED].t2 = "Old Name";
  // Inside the rename window: only the one evaluation of an old record gets past it.
  fake.shared[NAMED].t2 = { fp: "old-v2", at: Date.now() };
  fake.reply = "Ship Feature";

  const mod = await mount(fake);
  await mod.cycle();
  assert.match(fake.shared[NAMED].t1.fp, /^v3\n/);
  assert.equal(fake.prompts.length, 1);
  assert.match(fake.prompts[0], /Current name: Old Name/);
  // t2 takes the sent rename; recent at means the rename window (not landing) is what skips.
  const t2Rename = fake.runs.find((r) => r.id === "t2")?.name;
  assert.equal(t2Rename, "Ship Feature");
  tab2.name = t2Rename;
  tab2.named = true;
  fake.shared[NAMED].t2.at = Date.now();
  await mod.cycle();
  assert.equal(fake.prompts.length, 1);
});

test("cx.notify runs after inflight is cleared, including gen-changed job", async (t) => {
  const fake = host(t);
  const inflightAtNotify = [];
  let notifyCount = 0;
  const cx = { notify() { notifyCount++; inflightAtNotify.push(view.inflight.has("t1")); }, sleep: async () => {}, timer: { every() {} }, spawn: (fn) => fn(cx) };
  const view = new AgentNames();
  view.init({}, cx);
  view.settings.cleanup.enabled = false;
  let calls = 0;
  view.inferName = async () => {
    calls++;
    if (calls === 1) view.gen.set("t1", (view.gen.get("t1") ?? 0) + 1); // gen changes while job runs
    return { name: "Login Redirect", by: "fake" };
  };
  for (let i = 0; i < 5; i++) await settle();
  view.render(cx); view.drainQueue(cx);
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(calls, 1);
  assert.equal(view.inflight.has("t1"), false);
  assert.equal(inflightAtNotify.at(-1), false);

  const before = notifyCount;
  view.render(cx); view.drainQueue(cx);
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(calls, 2);
  assert.equal(notifyCount > before, true);
  assert.equal(inflightAtNotify.at(-1), false);
});

test("a due retry with no render is triggered by timer notify once", async (t) => {
  const fake = host(t);
  fake.reply = "lane-bad-name";
  let notifyCount = 0;
  let timerCb = null;
  const cx = { notify() { notifyCount++; }, sleep: async () => {}, timer: { every(_ms, cb) { timerCb = cb; } }, spawn: (fn) => fn(cx) };
  const view = new AgentNames();
  view.init({}, cx);
  view.settings.cleanup.enabled = false;
  view.inferName = async (prompt) => {
    fake.prompts.push(prompt);
    return { name: "lane-bad-name", by: "fake" };
  };
  for (let i = 0; i < 5; i++) await settle();
  view.render(cx); view.drainQueue(cx);
  for (let i = 0; i < 5; i++) await settle();
  view.render(cx); view.drainQueue(cx);
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(fake.prompts.length, 2); // initial + immediate correction
  // render once more to schedule the waiting second correction
  view.render(cx);
  assert.equal(typeof view.nextCheckAt, "number");
  mock.timers.tick(11 * MINUTE);
  const before = notifyCount;
  timerCb(cx);
  assert.equal(notifyCount, before + 1);
  timerCb(cx);
  assert.equal(notifyCount, before + 1);
});

test("phase-2 lane note does not block naming; real ticket still required", async (t) => {
  const fake = host(t);
  fake.term.labels = { lane_mode: "driver", lane_name: "billing-cleanup", lane_note: "phase-2 billing cleanup" };
  fake.reply = "Billing Cleanup";
  const mod = await mount(fake);
  await mod.cycle();
  assert.equal(fake.prompts.length, 1);
  assert.deepEqual(fake.runs, [{ command: "tab.rename", id: "t1", name: "↳ Billing Cleanup" }]);
});

test("real ticket anchor in lane note is still required", async (t) => {
  const fake = host(t);
  fake.term.labels = { lane_mode: "driver", lane_name: "billing", lane_note: "sc-12345 billing" };
  fake.reply = "Billing Cleanup";
  const mod = await mount(fake);
  await mod.cycle();
  assert.equal(fake.runs.length, 0);
  assert.match(fake.shared[NAMED].t1.rejected.reason, /missing/);
});

test("changing evidence with same bad owned name waits for window (not 12 calls)", async (t) => {
  const fake = host(t);
  fake.land("PR#999 Login");
  fake.shared[OWNED] = { t1: "PR#999 Login" };
  fake.shared[NAMED] = { t1: { fp: "v3\nold", at: Date.parse("2029-12-31T00:00:00Z"), by: "fake" } };
  const mod = await mount(fake);
  let calls = 0;
  mod.view.inferName = async (prompt) => { calls++; fake.prompts.push(prompt); return { name: "PR#999 Login", by: "fake" }; };
  for (let i = 0; i < 12; i++) {
    fake.term.labels["agent.title"] = `Fix login redirect ${i}`;
    await mod.cycle();
  }
  assert.equal(calls, 1);
  mock.timers.tick(11 * MINUTE);
  await mod.cycle();
  assert.equal(calls, 2);
});

test("buffered shared named record does not requeue rejected naming job", async (t) => {
  const fake = host(t);
  fake.buffer = true;
  fake.reply = "lane-bad-name";
  const mod = await mount(fake);
  for (let i = 0; i < 6; i++) await mod.cycle();
  assert.equal(fake.prompts.length, 2); // initial name + first immediate correction
  fake.flushShared();
  assert.equal(fake.shared[NAMED].t1.rejected.name, "Lane-Bad-Name");
  assert.equal(fake.shared[NAMED].t1.fixes, 1);
});

test("second prompt includes both current bad name and previous rejected reply", async (t) => {
  const fake = host(t);
  fake.land("lane-auth-fix");
  fake.shared[OWNED] = { t1: "lane-auth-fix" };
  fake.shared[NAMED] = { t1: { fp: "v3\nold", at: Date.parse("2029-12-31T00:00:00Z"), by: "fake" } };
  fake.reply = "PR#77 Fix";
  const mod = await mount(fake);
  await mod.cycle(); // call 1: model answers PR#77 Fix (not in evidence) -> rejected
  await mod.cycle(); // call 2: should include both rejections
  assert.equal(fake.prompts.length, 2);
  assert.match(fake.prompts[1], /Rejected name: lane-auth-fix/);
  assert.match(fake.prompts[1], /Rejected name: PR#77 Fix/);
  const lines = fake.prompts[1].split("\n").filter((l) => l.startsWith("Rejected name:"));
  assert.equal(lines.length, 2);
});

test("lane note Review PR-29 with tab PR#29 Review does not trigger a new call", async (t) => {
  const fake = host(t);
  fake.tab.name = "PR#29 Review";
  fake.tab.named = true;
  fake.shared[OWNED] = { t1: "PR#29 Review" };
  fake.term.labels = { lane_note: "Review PR-29" };
  fake.reply = "PR#29 Review";
  const mod = await mount(fake);
  mod.render();
  const fp = mod.view.queue.get("t1")?.fp;
  assert.match(fp, /^v3\n/);
  fake.shared[NAMED] = { t1: { fp, at: Date.now(), by: "fake" } };
  mod.view.queue.clear();
  fake.prompts.length = 0;
  fake.runs.length = 0;
  await mod.cycle();
  assert.equal(fake.prompts.length, 0);
  assert.deepEqual(fake.runs, []);
});

test("a wrong name of the mod gets the rule-made name once the corrections are spent", async (t) => {
  const fake = host(t);
  fake.land("PR#999 Login");
  fake.shared[OWNED] = { t1: "PR#999 Login" };
  fake.reply = "PR#998 Login";
  const mod = await mount(fake);
  for (let i = 0; i < 6; i++) { await mod.cycle(); mock.timers.tick(11 * MINUTE); }
  assert.deepEqual(fake.runs.map((r) => r.name), ["Fix Login Redirect"]);
  fake.land("Fix Login Redirect");
  const calls = fake.prompts.length;
  for (let i = 0; i < 4; i++) { await mod.cycle(); mock.timers.tick(61 * MINUTE); }
  assert.equal(calls, 3);
  assert.equal(fake.prompts.length, calls);
});

test("a good current name stays when every reply for new evidence is rejected", async (t) => {
  const fake = host(t);
  const mod = await mount(fake);
  await mod.cycle();
  fake.land("Login Redirect");
  await mod.cycle();
  mock.timers.tick(11 * MINUTE);
  fake.term.labels["agent.title"] = "Fix login redirect loop";
  fake.reply = "PR#998 Login";
  for (let i = 0; i < 6; i++) { await mod.cycle(); mock.timers.tick(11 * MINUTE); }
  assert.equal(fake.prompts.length, 4);
  assert.deepEqual(fake.runs.map((r) => r.name), ["Login Redirect"]);
});

test("changing evidence waits for the rename window after a rule-made name too", async (t) => {
  const fake = host(t);
  fake.land("lane-auth-fix");
  fake.shared[OWNED] = { t1: "lane-auth-fix" };
  fake.term.labels.lane_note = "Fix ACME-123";
  const mod = await mount(fake);
  let calls = 0;
  mod.view.inferName = async () => { calls++; return { name: "Login", by: "rule" }; };
  for (let i = 0; i < 12; i++) {
    fake.term.labels["agent.title"] = `Step ${i} of the login work`;
    await mod.cycle();
  }
  assert.equal(calls, 1);
  mock.timers.tick(11 * MINUTE);
  await mod.cycle();
  assert.equal(calls, 2);
});

test("the rule-made name is not applied when it fails the check too", async (t) => {
  const fake = host(t);
  fake.land("PR#999 Login");
  fake.shared[OWNED] = { t1: "PR#999 Login" };
  fake.term.labels["agent.title"] = "lane-auth-fix";
  fake.reply = "PR#998 Login";
  const mod = await mount(fake);
  for (let i = 0; i < 6; i++) { await mod.cycle(); mock.timers.tick(11 * MINUTE); }
  assert.equal(fake.prompts.length, 3);
  assert.deepEqual(fake.runs, []);
});

test("two records of the same instant are told apart while shared() lags", async (t) => {
  const fake = host(t);
  const mod = await mount(fake);
  let calls = 0;
  mod.view.inferName = async () => ({ name: "lane-bad-name", by: ++calls === 1 ? "fake" : "rule" });
  await mod.cycle();
  fake.buffer = true;
  for (let i = 0; i < 5; i++) await mod.cycle();
  assert.equal(calls, 2);
});

test("a tab named after its program gets the rule-made name once the corrections are spent", async (t) => {
  const fake = host(t);
  fake.land("Claude Code");
  fake.shared[OWNED] = { t1: "Claude Code" };
  fake.reply = "PR#998 Login";
  const mod = await mount(fake);
  for (let i = 0; i < 6; i++) { await mod.cycle(); mock.timers.tick(11 * MINUTE); }
  assert.equal(fake.prompts.length, 3);
  assert.deepEqual(fake.runs.map((r) => r.name), ["Fix Login Redirect"]);
});

test("the rule-made name does not replace a name typed since the last render", async (t) => {
  const fake = host(t);
  fake.land("PR#999 Login");
  fake.shared[OWNED] = { t1: "PR#999 Login" };
  const mod = await mount(fake);
  let calls = 0;
  mod.view.inferName = async () => {
    if (++calls === 3) fake.land("PR#555 Mine");
    return { name: "PR#998 Login", by: "fake" };
  };
  for (let i = 0; i < 6; i++) { await mod.cycle(); mock.timers.tick(11 * MINUTE); }
  assert.equal(calls >= 3, true);
  assert.deepEqual(fake.runs, []);
});

test("a technical word read as a ticket does not leave the tab without a name", async (t) => {
  const fake = host(t);
  fake.term.labels.lane_note = "ECDSA-256 signing";
  const mod = await mount(fake);
  for (let i = 0; i < 6; i++) { await mod.cycle(); mock.timers.tick(11 * MINUTE); }
  assert.equal(fake.prompts.length, 3);
  assert.deepEqual(fake.runs.map((r) => r.name), ["ECDSA-256 Fix Login Redirect"]);
});

test("changing evidence waits for the rename window while the tab has no name of its own", async (t) => {
  const ways = [
    { by: "rule", name: "Login", tab: null },
    { by: "fake", name: "PR#998 Login", tab: null },
    { by: "rule", name: "PR#998 Login", tab: "Claude Code" },
  ];
  for (const way of ways) {
    await t.test(`${way.by} ${way.tab ?? "unnamed"}`, async (t) => {
      const fake = host(t);
      if (way.tab) {
        fake.land(way.tab);
        fake.shared[OWNED] = { t1: way.tab };
      }
      fake.term.labels.lane_note = "Fix ACME-123";
      const mod = await mount(fake);
      let calls = 0;
      mod.view.inferName = async () => { calls++; return { name: way.name, by: way.by }; };
      for (let i = 0; i < 12; i++) {
        fake.term.labels["agent.title"] = `Step ${i} of the login work`;
        await mod.cycle();
      }
      assert.equal(calls, 1);
      mock.timers.tick(11 * MINUTE);
      await mod.cycle();
      assert.equal(calls, 2);
    });
  }
});

test("an unnamed tab whose number changed during the last call still gets the rule-made name", async (t) => {
  const fake = host(t);
  fake.tab.name = "2";
  const mod = await mount(fake);
  let calls = 0;
  mod.view.inferName = async () => {
    if (++calls === 3) fake.tab.name = "1";
    return { name: "PR#998 Login", by: "fake" };
  };
  for (let i = 0; i < 6; i++) { await mod.cycle(); mock.timers.tick(11 * MINUTE); }
  assert.equal(calls, 3);
  assert.deepEqual(fake.runs.map((r) => r.name), ["Fix Login Redirect"]);
});

test("a tab without a name takes the rule-made name even when another tab has it", async (t) => {
  for (const by of ["rule", "fake"]) {
    for (const start of ["1", "Claude Code"]) {
      await t.test(`${by}, ${start}`, async (t) => {
        const fake = host(t);
        const other = { id: "t0", name: "Fix Login Redirect", named: true };
        fake.spaces[0].tabs.unshift(other);
        fake.shared[TYPED] = { t0: other.name };
        if (start !== "1") {
          fake.land(start);
          fake.shared[OWNED] = { t1: start };
        }
        const mod = await mount(fake);
        let calls = 0;
        mod.view.inferName = async (_prompt, fallback) => { calls++; return { name: by === "rule" ? fallback : "PR#998 Login", by }; };
        for (let i = 0; i < 6; i++) {
          await mod.cycle();
          if (fake.runs.length) fake.land(fake.runs.at(-1).name);
          mock.timers.tick(11 * MINUTE);
        }
        assert.deepEqual(fake.runs.map((r) => r.name), ["Fix Login Redirect"]);
        assert.equal(calls, by === "rule" ? 1 : 3);
      });
    }
  }
});

test("a wrong name of the mod is not replaced by another tab's name", async (t) => {
  const fake = host(t);
  fake.spaces[0].tabs.unshift({ id: "t0", name: "Fix Login Redirect", named: true });
  fake.shared[TYPED] = { t0: "Fix Login Redirect" };
  fake.land("PR#999 Login");
  fake.shared[OWNED] = { t1: "PR#999 Login" };
  fake.reply = "PR#998 Login";
  const mod = await mount(fake);
  for (let i = 0; i < 6; i++) { await mod.cycle(); mock.timers.tick(11 * MINUTE); }
  assert.deepEqual(fake.runs, []);
});

test("a program's name that a person typed is not replaced by the rule-made name", async (t) => {
  const fake = host(t);
  fake.land("Claude Code");
  fake.shared[TYPED] = { t1: "Claude Code" };
  const mod = await mount(fake);
  mod.render();
  const job = mod.view.queue.get("t1");
  mod.view.apply("t1", { ...job, correction: true, fixes: 1 }, "PR#998 Login", "fake");
  assert.deepEqual(fake.runs, []);
});

test("another tab's name does not replace a program's name typed since the last render", async (t) => {
  const fake = host(t);
  fake.spaces[0].tabs.unshift({ id: "t0", name: "Fix Login Redirect", named: true });
  fake.shared[TYPED] = { t0: "Fix Login Redirect" };
  const mod = await mount(fake);
  mod.view.inferName = async (_prompt, fallback) => {
    fake.land("Claude Code");
    return { name: fallback, by: "rule" };
  };
  await mod.cycle();
  assert.deepEqual(fake.runs, []);
});
