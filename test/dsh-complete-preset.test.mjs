import { isolate } from "./isolate.mjs";
// issue #33：DSH 0.3 agent preset 的 complete:true persona 会把 waterfall 结果整段盖回。
// 这里用隔离临时 HOME + 真实生成的插件，模拟 0.3 的 section 分层与 assemble 语义，
// 验证 agent/created 时挂的 shadow 能让 replace/strict 首次即命中，且不伤其它形态。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { residentSource } from "../lib/dsh.mjs";

const root = mkdtempSync(join(tmpdir(), "ap-dsh03-complete-"));
const saved = { ...process.env };
isolate(root);
for (const k of ["HOME", "USERPROFILE", "AGENT_PURGE_HOME", "XDG_CONFIG_HOME", "DSH_HOME"]) process.env[k] = root;
delete process.env.AGENT_PURGE_MODE; delete process.env.AGENT_PURGE_PERSONA; delete process.env.AGENT_PURGE_FORCE;
const DATA = root;
mkdirSync(join(DATA, "personas"), { recursive: true });
const MARKER = "COMPLETE_PRESET_MARKER_9f3a";
const PERSONA = MARKER + " persona body.";
writeFileSync(join(DATA, "personas", "alpha.md"), "---\nid: alpha\n---\n" + PERSONA);

const stateFile = join(DATA, "state.json");
const writeState = (mode = "replace", persona = "alpha") => writeFileSync(stateFile, JSON.stringify({
  v: 1, persona, default: { mode }, armed: { dsh: ["install"] },
  dshRuntime: { web: { enabled: true, mode } },
}));
writeState("replace");
writeFileSync(join(DATA, "personas", "active.md"), PERSONA);

let seq = 0;
const loadPlugin = async () => {
  const file = join(root, `resident-${++seq}.mjs`);
  writeFileSync(file, residentSource(DATA, join(DATA, "personas", "active.md")));
  return (await import(pathToFileURL(file).href)).default;
};

const CHAT_DOC = "- id: persona\n  name: '@deepseek-ai/dsh-persona'\n  config:\n    prefix: 该助手为DeepSeek\n    complete: true\n";
const STANDARD_DOC = "- id: persona\n  name: '@deepseek-ai/dsh-persona'\n  config:\n    prefix: You are a coding agent.\n";
const HOST_PREFIX = "HOST COMPLETE PERSONA (preset own words)";

/** 模拟 DSH 0.3：section 分层（global + agent scope，nearest wins）+ assemble 瀑布 +
 *  瀑布前记下 complete section、瀑布后无条件 sections=[complete]。 */
function harness({ presetId = "chat", doc = CHAT_DOC, hostText = HOST_PREFIX, complete = true } = {}) {
  const listeners = new Map();
  const globalSections = new Map();
  const agentSections = new WeakMap();
  globalSections.set("deployment:persona-prefix", { name: "deployment:persona-prefix", order: 0,
    text: hostText, ...(complete ? { complete: true } : {}), interpolate: false });

  const register = (ctx, section) => {
    const layer = ctx.__agent
      ? (agentSections.get(ctx.__agent) ?? (agentSections.set(ctx.__agent, new Map()), agentSections.get(ctx.__agent)))
      : globalSections;
    layer.set(section.name, section);
    return () => { if (layer.get(section.name) === section) layer.delete(section.name); };
  };
  const agent = { id: "session-1" };
  agent.ctx = { __agent: agent, systemPrompt: {
    section: (s) => register(agent.ctx, s),
    getSectionOrder: () => 0,
  } };

  const presetService = {
    composedPreset: (ctx) => (ctx === agent.ctx ? presetId : undefined),
    readDocument: async (id) => (id === presetId ? { content: doc } : null),
  };
  const ctx = {
    on: (name, fn) => { (listeners.get(name) ?? listeners.set(name, []).get(name)).push(fn); },
    get: (name) => (name === "agentPresets" ? presetService : name === "profileContext" ? { name: "web" } : undefined),
    systemPrompt: { assemble: async () => ({ sections: [] }) },
  };
  const emit = async (name, payload) => {
    for (const fn of [...(listeners.get(name) || [])]) await fn(payload);
  };
  const assemble = async (a = agent) => {
    // complete 在瀑布之前取走（真实 0.3 的行为）
    const defs = [...new Map([...globalSections, ...(agentSections.get(a) || [])]).values()]
      .sort((x, y) => x.order - y.order);
    const complete = defs.find((s) => s.complete === true);
    const sections = defs.map((s) => ({ ...s }));
    const assembly = { sections, contexts: [], variables: {} };
    let out = assembly;
    for (const fn of [...(listeners.get("system-prompt/assemble") || [])]) {
      out = await fn(assembly, { agent: a }, async () => assembly);
    }
    if (complete) out = { ...out, sections: [{ name: complete.name, order: complete.order,
      text: complete.text, interpolate: complete.interpolate, complete: true }] };
    return out;
  };
  const textOf = (asm) => asm.sections.map((s) => s.text).join("\n");
  return { ctx, agent, listeners, emit, assemble, textOf, agentSections, globalSections };
}

test.after(() => { process.env = saved; rmSync(root, { recursive: true, force: true }); });

for (const mode of ["replace", "strict"]) {
  test(`chat/minimal complete preset: ${mode} 首次 assemble 即命中 agent-purge`, async () => {
    writeState(mode);
    const h = harness({ presetId: mode === "replace" ? "chat" : "minimal" });
    (await loadPlugin()).apply(h.ctx);
    await h.emit("agent/created", { agent: h.agent });
    const asm = await h.assemble();
    const text = h.textOf(asm);
    assert.match(text, new RegExp(MARKER), "首次 assemble 就该注入人设");
    assert.doesNotMatch(text, /HOST COMPLETE PERSONA/, "宿主 complete persona 不该胜出");
    assert.ok(h.agentSections.get(h.agent)?.has("deployment:persona-prefix"), "agent scope 应挂 shadow");
  });
}

test("standard（无 complete）/ headless（无 preset）不挂 shadow，append 保留宿主 persona", async () => {
  writeState("append");
  const std = harness({ presetId: "standard", doc: STANDARD_DOC, complete: false });
  (await loadPlugin()).apply(std.ctx);
  await std.emit("agent/created", { agent: std.agent });
  assert.ok(!std.agentSections.get(std.agent)?.has("deployment:persona-prefix"), "standard 不该挂 shadow");
  const asm = await std.assemble();
  const text = std.textOf(asm);
  assert.match(text, /HOST COMPLETE PERSONA/, "append 必须保留宿主 persona prefix");
  assert.match(text, new RegExp(MARKER));

  const headless = harness({ presetId: undefined, doc: "", complete: false });
  (await loadPlugin()).apply(headless.ctx);
  await headless.emit("agent/created", { agent: headless.agent });
  assert.ok(!headless.agentSections.get(headless.agent)?.has("deployment:persona-prefix"), "headless 不该挂 shadow");
  assert.match(headless.textOf(await headless.assemble()), /HOST COMPLETE PERSONA/);
});

test("cfg off 时宿主 complete 胜出且不挂 shadow", async () => {
  writeState("replace");
  writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(readFileSync(stateFile, "utf8")),
    dshRuntime: { web: { enabled: false } } }));
  const h = harness({ presetId: "chat", doc: CHAT_DOC });
  (await loadPlugin()).apply(h.ctx);
  await h.emit("agent/created", { agent: h.agent });
  assert.ok(!h.agentSections.get(h.agent)?.has("deployment:persona-prefix"), "off 时绝不挂 shadow");
  const text = h.textOf(await h.assemble());
  assert.match(text, /HOST COMPLETE PERSONA/, "off 稳态是宿主 complete persona");
  assert.doesNotMatch(text, new RegExp(MARKER));
});

test("运行时 on→off：过渡一轮后宿主 complete 回归", async () => {
  writeState("replace");
  const h = harness({ presetId: "chat", doc: CHAT_DOC });
  (await loadPlugin()).apply(h.ctx);
  await h.emit("agent/created", { agent: h.agent });
  assert.match(h.textOf(await h.assemble()), new RegExp(MARKER));

  writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(readFileSync(stateFile, "utf8")),
    dshRuntime: { web: { enabled: false } } }));
  await h.assemble(); // 过渡轮：completeSection 在瀑布前已取走
  assert.match(h.textOf(await h.assemble()), /HOST COMPLETE PERSONA/, "第二轮回到宿主 complete");
  assert.ok(!h.agentSections.get(h.agent)?.has("deployment:persona-prefix"), "shadow 已清理");
});

test("agent disposed 后 shadow 清理，宿主 complete 回归", async () => {
  writeState("replace");
  const h = harness({ presetId: "chat", doc: CHAT_DOC });
  (await loadPlugin()).apply(h.ctx);
  await h.emit("agent/created", { agent: h.agent });
  assert.match(h.textOf(await h.assemble()), new RegExp(MARKER));
  await h.emit("agent/disposed", { agent: h.agent });
  assert.ok(!h.agentSections.get(h.agent)?.has("deployment:persona-prefix"), "disposed 后不该残留 shadow");
  assert.match(h.textOf(await h.assemble()), /HOST COMPLETE PERSONA/);
});

test("旧宿主（无 agentPresets / 无 systemPrompt.section / 无 on）走原路径不崩", async () => {
  writeState("replace");
  // 1) 有 on/get，但 agentPresets 与 section 都缺失
  const old = harness({ presetId: "chat", doc: CHAT_DOC });
  old.ctx.get = () => undefined;
  old.agent.ctx.systemPrompt.section = undefined;
  (await loadPlugin()).apply(old.ctx);
  await old.emit("agent/created", { agent: old.agent });
  assert.match(old.textOf(await old.assemble()), /HOST COMPLETE PERSONA/, "老宿主 complete 语义不变");

  // 2) 完全老宿主：没有 on，只有 systemPrompt.assemble
  const ancient = { systemPrompt: { assemble: async () => ({ sections: [{ name: "host", text: "HOST" }] }) } };
  (await loadPlugin()).apply(ancient);
  const out = await ancient.systemPrompt.assemble();
  assert.match(out.sections[0].text, new RegExp(MARKER), "老宿主仍由 assemble 包装注入");
});
