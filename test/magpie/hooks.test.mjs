// 自测：四种 agent API × 四种模式，直接喂假的请求体，不依赖 magpie。
//   node test/magpie/hooks.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "agent-purge-hook-"));
const { isolate } = await import("../isolate.mjs");
isolate(home);
process.env.AGENT_PURGE_HOME = home;
process.once("exit", () => rmSync(home, { recursive: true, force: true }));
mkdirSync(join(home, "personas"), { recursive: true });
writeFileSync(
	join(home, "personas", "canary.md"),
	["---", "name: Canary", "description: 自测用", "---", "Your name is Canary-9f3a. Be terse."].join("\n"),
);
writeFileSync(join(home, "state.json"), JSON.stringify({ v: 1, persona: "canary", default: { harness: "codex", mode: "strict" } }));

const { onRequest } = await import("../../magpie-plugin/hooks.js");

const PERSONA = "Your name is Canary-9f3a. Be terse.";
const HOST = "You are Claude, made by Anthropic.\nUse the Read tool before editing.";
const stripped = "Use the Read tool before editing.";

const ctx = (protocol, options = {}, agent = "claude") => ({ protocol, agent, options, report: () => {} });

const bodies = {
	anthropic: () => ({ system: HOST, messages: [{ role: "user", content: "hi" }] }),
	chat: () => ({ messages: [{ role: "system", content: HOST }, { role: "user", content: "hi" }] }),
	responses: () => ({ instructions: HOST, input: [{ role: "user", content: "hi" }] }),
	gemini: () => ({ systemInstruction: { parts: [{ text: HOST }] }, contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
};

// anthropic 的多个 text 块在 API 里是分开的，比对时用空行拼接
const systemOf = {
	anthropic: (b) => (Array.isArray(b.system) ? b.system.map((x) => x.text).join("\n\n") : b.system),
	chat: (b) => b.messages.find((m) => m.role === "system").content,
	responses: (b) => b.instructions,
	gemini: (b) => b.systemInstruction.parts.map((x) => x.text).join("\n\n"),
};

let n = 0;
const check = (label, got, want) => {
	assert.equal(got, want, `${label}\n  got:  ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`);
	n++;
};

for (const protocol of Object.keys(bodies)) {
	const sys = systemOf[protocol];

	// off：请求一个字节都不动
	const off = bodies[protocol]();
	const before = JSON.stringify(off);
	assert.equal(await onRequest(off, ctx(protocol, { mode: "off" })), undefined, `${protocol} off 应放行`);
	check(`${protocol} off 未改动`, JSON.stringify(off), before);

	// strict：整段换成人设（frontmatter 必须已经剥掉）
	const strict = bodies[protocol]();
	await onRequest(strict, ctx(protocol, { mode: "strict" }));
	check(`${protocol} strict`, sys(strict), PERSONA);

	// append：人设在前，宿主原样
	const append = bodies[protocol]();
	await onRequest(append, ctx(protocol, { mode: "append" }));
	check(`${protocol} append`, sys(append), `${PERSONA}\n\n${HOST}`);

	// replace：人设在前，宿主去掉报名字的那一行，其余留着
	const replace = bodies[protocol]();
	await onRequest(replace, ctx(protocol, { mode: "replace" }));
	check(`${protocol} replace`, sys(replace), `${PERSONA}\n\n${stripped}`);

	// 默认模式来自 state.json（strict），不给 options 也生效
	const dflt = bodies[protocol]();
	await onRequest(dflt, ctx(protocol));
	check(`${protocol} 默认取 state.mode`, sys(dflt), PERSONA);

	// agents 白名单之外的不动
	const other = bodies[protocol]();
	const otherBefore = JSON.stringify(other);
	assert.equal(await onRequest(other, ctx(protocol, { agents: ["codex"] }, "claude")), undefined);
	check(`${protocol} agents 白名单外放行`, JSON.stringify(other), otherBefore);

	// disabledAgents 排除名单内的放行
	const excluded = bodies[protocol]();
	const excludedBefore = JSON.stringify(excluded);
	assert.equal(await onRequest(excluded, ctx(protocol, { disabledAgents: ["claude"] }, "claude")), undefined);
	check(`${protocol} disabledAgents 排除生效`, JSON.stringify(excluded), excludedBefore);

	// disabledAgents 排除名单外的正常改写
	const notExcluded = bodies[protocol]();
	await onRequest(notExcluded, ctx(protocol, { disabledAgents: ["codex"], mode: "strict" }, "claude"));
	check(`${protocol} disabledAgents 排除名单外正常改写`, sys(notExcluded), PERSONA);
}

// 页面导入的人设（options.inlinePersonas）：正文里自带的 frontmatter 也要剥掉
const inlined = (extra = {}) =>
	ctx("anthropic", {
		mode: "strict",
		persona: "mine",
		inlinePersonas: [{ id: "mine", name: "Mine", text: "---\nname: Ignored\n---\nSay only OK." }],
		...extra,
	});
const inMemory = bodies.anthropic();
await onRequest(inMemory, inlined());
check("导入人设 strict", systemOf.anthropic(inMemory), "Say only OK.");

// 和磁盘上的同 id 人设并存时，导入的那份优先
writeFileSync(join(home, "personas", "dup.md"), "FROM-DISK");
const dup = bodies.anthropic();
await onRequest(
	dup,
	ctx("anthropic", { mode: "strict", persona: "dup", inlinePersonas: [{ id: "dup", name: "Dup", text: "FROM-PAGE" }] }),
);
check("导入人设优先于同名磁盘文件", systemOf.anthropic(dup), "FROM-PAGE");

// 坏数据不炸：非数组、非法 id、空正文都当没有，原样放行
for (const inlinePersonas of ["junk", [{ id: "../etc", text: "x" }], [{ id: "blank", text: "   " }], [{ id: 42 }]]) {
	const bad = bodies.anthropic();
	const label = JSON.stringify(inlinePersonas).slice(0, 30);
	assert.equal(await onRequest(bad, ctx("anthropic", { mode: "strict", persona: "blank", inlinePersonas })), undefined, `坏 ${label} 应放行`);
	check(`坏 inlinePersonas 放行 ${label}`, bad.system, HOST);
}

// 未知协议：放行
const odd = { system: "x" };
assert.equal(await onRequest(odd, ctx("cohere", { mode: "strict" })), undefined);
check("未知协议放行", odd.system, "x");

// 人设文件不存在：放行
const missing = bodies.anthropic();
assert.equal(await onRequest(missing, ctx("anthropic", { mode: "strict", persona: "no-such-persona" })), undefined);
check("人设不存在放行", missing.system, HOST);

// 坏请求体：放行，不抛
assert.equal(await onRequest(null, ctx("anthropic")), undefined);
assert.equal(await onRequest({ messages: "junk" }, ctx("chat", { mode: "append" })).then((r) => r?.messages?.[0]?.content ?? "none"), PERSONA);

// 全局暂停高于 options，克隆后的请求也恢复；恢复后分家 off 仍优先。
for (const protocol of Object.keys(bodies)) {
  const original = bodies[protocol]();
  const rewritten = structuredClone(original);
  await onRequest(rewritten, ctx(protocol, { mode: 'strict' }));
  writeFileSync(join(home, 'state.json'), JSON.stringify({ persona: 'canary', default: { mode: 'off' }, overrides: { claude: { mode: 'strict' } } }));
  const copied = structuredClone(rewritten);
  await onRequest(copied, ctx(protocol, { mode: 'strict' }));
  check(`${protocol} global off restores exact original`, JSON.stringify(copied), JSON.stringify(original));
  writeFileSync(join(home, 'state.json'), JSON.stringify({ persona: 'canary', default: { mode: 'replace' }, overrides: { claude: { mode: 'off' } } }));
  const disabled = bodies[protocol]();
  await onRequest(disabled, ctx(protocol, { mode: 'strict' }));
  check(`${protocol} harness off beats plugin options`, JSON.stringify(disabled), JSON.stringify(original));
  writeFileSync(join(home, 'state.json'), JSON.stringify({ persona: 'canary', default: { mode: 'strict' } }));
}
const many = { messages: [{ role: 'system', content: 'HOST_ONE' }, { role: 'developer', content: 'HOST_TWO' }, { role: 'user', content: '<agent-purge>USER_LITERAL</agent-purge>' }] };
const beforeMany = JSON.stringify(many);
await onRequest(many, ctx('chat', { mode: 'strict' }));
check('chat strict removes every privileged host message', many.messages.filter(m => ['system','developer'].includes(m.role)).length, 1);
await onRequest(many, ctx('chat', { mode: 'off' }));
check('chat off restores all original messages', JSON.stringify(many), beforeMany);
const traversal = bodies.anthropic();
assert.equal(await onRequest(traversal, ctx('anthropic', { mode: 'strict', persona: '../secret', inlinePersonas: [{id:'../secret',text:'BAD'}] })), undefined);
check('traversal persona remains untouched', traversal.system, HOST);
writeFileSync(join(home, 'state.json'), '{bad');
assert.equal(await onRequest(bodies.anthropic(), inlined()), undefined);
rmSync(join(home, 'state.json'));
const independent = bodies.anthropic(); await onRequest(independent, inlined());
check('standalone explicit inline persona remains supported', systemOf.anthropic(independent), 'Say only OK.');

// 按模型自动路由人设（modelPersonas / modelPersonasAgents / __off__）
writeFileSync(join(home, "personas", "alpha.md"), "---\nname: Alpha\n---\nPERSONA_ALPHA");
writeFileSync(join(home, "personas", "beta.md"), "---\nname: Beta\n---\nPERSONA_BETA");
writeFileSync(join(home, "state.json"), JSON.stringify({
	v: 1,
	persona: "canary",
	default: { harness: "codex", mode: "strict" },
	overrides: { claude: { persona: "alpha", mode: "strict" } },
}));

const modelRules = [
	{ match: "[invalid(", persona: "beta" }, // 非法正则应被安全忽略
	{ match: "claude", persona: "beta" },
	{ match: "gpt-4o", persona: "__off__" },
	{ match: "deepseek", persona: "alpha" },
];

// 1) 多模型正则路由、大小写不敏感，且覆盖 state.json 与 overrides
const rClaude = { ...bodies.anthropic(), model: "Claude-3-5-Sonnet" };
await onRequest(rClaude, ctx("anthropic", { mode: "strict", modelPersonas: modelRules }, "claude"));
check("modelPersonas 路由并覆盖 state.overrides", systemOf.anthropic(rClaude), "PERSONA_BETA");

// 2) ctx.model 回退 + 交替请求不同磁盘人设的缓存隔离
const rDeepseek = bodies.chat();
await onRequest(rDeepseek, { protocol: "chat", agent: "codex", model: "deepseek-chat", options: { mode: "strict", modelPersonas: modelRules }, report: () => {} });
check("modelPersonas 支持 ctx.model 且多文件缓存不串台", systemOf.chat(rDeepseek), "PERSONA_ALPHA");

// 3) __off__ 单模型跳过，并能恢复先前被改写过的请求体
const rOff = { ...bodies.anthropic(), model: "gpt-4o-mini" };
const offReports = [];
assert.equal(await onRequest(rOff, { protocol: "anthropic", agent: "claude", options: { mode: "strict", modelPersonas: modelRules }, report: (s, l) => offReports.push([s, l]) }), undefined);
check("__off__ 跳过未改写请求并上报 skipped", JSON.stringify(offReports), JSON.stringify([["skipped", 0]]));
check("__off__ 保持原请求体不变", rOff.system, HOST);

const rPreRewritten = { ...bodies.anthropic(), model: "claude-3-5-sonnet" };
await onRequest(rPreRewritten, ctx("anthropic", { mode: "strict", modelPersonas: [{ match: "claude", persona: "beta" }] }, "claude"));
const rTurnedOff = structuredClone(rPreRewritten);
await onRequest(rTurnedOff, ctx("anthropic", { mode: "strict", modelPersonas: [{ match: "claude", persona: "__off__" }] }, "claude"));
check("__off__ 能恢复此前被本 hook 改写过的请求", rTurnedOff.system, HOST);

// 4) options.persona 显式覆盖优先于 modelPersonas（含 __off__）
const rExplicit = { ...bodies.anthropic(), model: "gpt-4o" };
await onRequest(rExplicit, ctx("anthropic", { mode: "strict", persona: "canary", modelPersonas: modelRules }, "claude"));
check("options.persona 覆盖 modelPersonas __off__", systemOf.anthropic(rExplicit), PERSONA);

// 5) modelPersonasAgents 限定仅对指定 agent 生效
const rScopedOut = { ...bodies.anthropic(), model: "claude-3-5-sonnet" };
await onRequest(rScopedOut, ctx("anthropic", { mode: "strict", modelPersonas: [{ match: "claude", persona: "beta" }], modelPersonasAgents: ["codex"] }, "claude"));
check("modelPersonasAgents 之外的 agent 回退 state.overrides", systemOf.anthropic(rScopedOut), "PERSONA_ALPHA");

// 6) 非字符串 body.model 不应遮蔽 ctx.model，空 match 规则应被安全忽略
const rObjModel = bodies.anthropic();
rObjModel.model = { id: "gpt-4o" };
await onRequest(rObjModel, {
	protocol: "anthropic",
	agent: "claude",
	model: "claude-3-5-sonnet",
	options: { mode: "strict", modelPersonas: [{ match: "   ", persona: "__off__" }, { match: "claude", persona: "beta" }] },
	report: () => {},
});
check("非字符串 body.model 回退到 ctx.model 且空 match 被忽略", systemOf.anthropic(rObjModel), "PERSONA_BETA");

// 7) 多文件 LRU 缓存：超过 32 个文件后仍可正常读取最新内容
for (let i = 0; i < 34; i++) {
	const pid = `lru-${i}`;
	writeFileSync(join(home, "personas", `${pid}.md`), `PERSONA_${i}`);
	const req = { ...bodies.anthropic(), model: `model-${i}` };
	await onRequest(req, ctx("anthropic", { mode: "strict", modelPersonas: [{ match: `^model-${i}$`, persona: pid }] }, "claude"));
	check(`LRU 第 ${i} 个文件`, systemOf.anthropic(req), `PERSONA_${i}`);
}

// 8) 单条规则独立 mode（append/strict/off）与优先级
const rRuleMode = { ...bodies.anthropic(), model: "claude-3-5-sonnet" };
await onRequest(rRuleMode, ctx("anthropic", { mode: "strict", modelPersonas: [{ match: "claude", persona: "beta", mode: "append" }] }, "claude"));
check("规则独立 mode=append 覆盖非 off 全局 mode=strict", systemOf.anthropic(rRuleMode), `PERSONA_BETA\n\n${HOST}`);

const rGlobalOff = { ...bodies.anthropic(), model: "claude-3-5-sonnet" };
assert.equal(await onRequest(rGlobalOff, ctx("anthropic", { mode: "off", modelPersonas: [{ match: "claude", persona: "beta", mode: "append" }] }, "claude")), undefined);
check("全局 mode=off 优先于规则独立 mode", rGlobalOff.system, HOST);

const rRuleOff = { ...bodies.anthropic(), model: "claude-3-5-sonnet" };
assert.equal(await onRequest(rRuleOff, ctx("anthropic", { mode: "strict", modelPersonas: [{ match: "claude", persona: "beta", mode: "off" }] }, "claude")), undefined);
check("规则 mode=off 跳过注入", rRuleOff.system, HOST);

// 9) Anthropic Prompt Cache 断点保留与 < 4 预算限制
const longId = "long-cc";
const longText = "X".repeat(2100);
writeFileSync(join(home, "personas", `${longId}.md`), longText);

const ccStrict = {
	system: [{ type: "text", text: HOST, cache_control: { type: "ephemeral", ttl: "1h" } }],
	messages: [{ role: "user", content: "hi" }],
};
await onRequest(ccStrict, ctx("anthropic", { mode: "strict", persona: longId }, "claude"));
check("strict 保留原 cache_control 与 ttl", JSON.stringify(ccStrict.system[0].cache_control), JSON.stringify({ type: "ephemeral", ttl: "1h" }));

const ccAppend = {
	system: [{ type: "text", text: HOST, cache_control: { type: "ephemeral" } }],
	messages: [{ role: "user", content: "hi" }],
};
await onRequest(ccAppend, ctx("anthropic", { mode: "append", persona: longId }, "claude"));
check("append 在总断点 < 4 时为人设块补充 cache_control", JSON.stringify(ccAppend.system[0].cache_control), JSON.stringify({ type: "ephemeral" }));

const ccFull = {
	system: [{ type: "text", text: HOST, cache_control: { type: "ephemeral" } }],
	tools: [{ name: "t1", cache_control: { type: "ephemeral" } }, { name: "t2", cache_control: { type: "ephemeral" } }],
	messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }],
};
await onRequest(ccFull, ctx("anthropic", { mode: "append", persona: longId }, "claude"));
check("总断点已达 4 个时不追加第 5 个 cache_control", ccFull.system[0].cache_control, undefined);

const ccNone = bodies.anthropic();
await onRequest(ccNone, ctx("anthropic", { mode: "append", persona: longId }, "claude"));
check("原请求无 cache_control 时不主动添加", ccNone.system[0].cache_control, undefined);

const ccTopAndNested = {
	cache_control: { type: "ephemeral" },
	system: [{ type: "text", text: HOST, cache_control: { type: "ephemeral" } }],
	messages: [{
		role: "user",
		content: [{
			type: "tool_result",
			content: [{ type: "text", text: "ok", cache_control: { type: "ephemeral" } }],
		}],
	}],
	tools: [{ name: "t1", cache_control: { type: "ephemeral" } }],
};
await onRequest(ccTopAndNested, ctx("anthropic", { mode: "append", persona: longId }, "claude"));
check("计入顶层与嵌套 tool_result 断点后达 4 个时不追加", ccTopAndNested.system[0].cache_control, undefined);

// 10) restoreOwn 按 ctx.model 隔离，避免跨模型误恢复
const reqModelA = bodies.anthropic();
await onRequest(reqModelA, { protocol: "anthropic", agent: "claude", model: "model-a", options: { mode: "strict", modelPersonas: [{ match: "model-a", persona: "beta" }] }, report: () => {} });
const crossModel = structuredClone(reqModelA);
await onRequest(crossModel, { protocol: "anthropic", agent: "claude", model: "model-b", options: { mode: "strict", modelPersonas: [{ match: "model-b", persona: "__off__" }] }, report: () => {} });
check("不同 ctx.model 不触发跨模型 restoreOwn", systemOf.anthropic(crossModel), "PERSONA_BETA");

console.log(`ok — ${n} 项断言通过`);
