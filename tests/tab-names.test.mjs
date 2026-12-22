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

test("an old-format stored fp does not cause a naming and is replaced", async (t) => {
  const fake = host(t);
  fake.land("Login Redirect");
  fake.shared[OWNED] = { t1: "Login Redirect" };
  fake.shared[NAMED] = { t1: { fp: "Space: app\nPane 1: Claude Code, working, session \"Fix login redirect\", folder ~/app", at: Date.parse("2029-01-01T00:00:00Z") } };
  const mod = await mount(fake);
  await mod.cycle();
  assert.equal(fake.prompts.length, 0);
  assert.match(fake.shared[NAMED].t1.fp, /^v2\n/);
  assert.equal(fake.shared[NAMED].t1.at, Date.parse("2029-01-01T00:00:00Z"));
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
