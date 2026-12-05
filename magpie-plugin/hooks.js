// agent-purge × magpie —— 网关层人设注入。
//
// 这是 magpie 的异步 gateway request hook（Bun，每请求一次）。挂上之后，凡是经过 magpie
// 网关的 agent 请求（Claude Code、Codex、OpenCode、pi…），system 段都按 agent-purge 的
// 当前人设与模式改写。人设与模式直接读 agent-purge 的数据目录：在 agent-purge 里换人设，
// 下一个请求就换，不用重装插件（不用重启 magpie）。
//
// 模式与 agent-purge 一致：
//   off      不动请求
//   strict   整段 system 换成人设（最干净；工具说明也一起没了，harness 可能变笨）
//   append   人设挂在最前，宿主 system 原样保留
//   replace  人设挂在最前 + 宿主 system 里报名字的句子删掉（近似；网关手里只有文本，
//            没有各家启动参数，比不上 agent-purge 那套 per-harness 处理，想要干净就用 strict）
//
// 选项（magpie plugin options agent-purge '{"mode":"append"}'）：
//   mode     覆盖启用状态下的模式；总暂停/分家停用始终优先
//   persona  用哪个人设 id（默认 state.json 的当前人设）
//   agents   只对这些 magpie agent 生效，如 ["claude","codex"]；不给 = 全部
//   disabledAgents 排除这些 magpie agent，如 ["claude"]；优先级高于 agents
//   inlinePersonas  页面导入的人设 [{id,name,text}]；和 personas/<id>.md 同名时以它为准
//   modelPersonas   按模型正则自动路由人设 [{match,persona,mode?}]；persona 为 "__off__" 时跳过注入，mode 可覆盖单条规则模式
//   modelPersonasAgents 仅对这些 magpie agent 启用 modelPersonas；不给或空 = 对所有已启用 agent 生效
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve as abs } from "node:path";

const MODES = ["strict", "replace", "append", "off"];
const SEP = "\n\n";

function dataHome() {
	const env = process.env.AGENT_PURGE_HOME?.trim();
	if (!env) return join(homedir(), ".agent-purge");
	return isAbsolute(env) ? env : abs(env);
}

/** frontmatter 绝不能进 prompt（agent-purge 落盘时也是这么剥的） */
const stripFront = (raw) => String(raw).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();

// 每个请求只有 1 秒预算，所以只在 state.json / 人设文件的 mtime 变了才读盘；按文件路径缓存最多 32 份。
const cache = new Map();

function resolveModelRule(opt, agent, modelName) {
	if (Array.isArray(opt.modelPersonasAgents) && opt.modelPersonasAgents.length > 0 && !opt.modelPersonasAgents.includes(agent)) {
		return null;
	}
	if (!modelName || !Array.isArray(opt.modelPersonas)) return null;
	for (const rule of opt.modelPersonas) {
		if (!rule || typeof rule.match !== "string" || !rule.match.trim() || typeof rule.persona !== "string" || !rule.persona.trim()) continue;
		try {
			if (new RegExp(rule.match, "i").test(modelName)) {
				return {
					persona: rule.persona.trim(),
					mode: MODES.includes(rule.mode) ? rule.mode : null,
				};
			}
		} catch {
			/* ignore invalid regex rule */
		}
	}
	return null;
}

const pickModel = (body, ctx) => {
	for (const candidate of [body?.model, ctx?.model]) {
		if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
	}
	return "";
};

const validId = id => typeof id === 'string' && id.length <= 64 && /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(id) && !id.includes('..');
function current(personaId, inline = [], agent) {
	const home = dataHome();
	const stateFile = join(home, "state.json");
	let sst = null;
	try {
		sst = statSync(stateFile);
	} catch {
		/* 没装过 agent-purge：按 off 处理 */
	}

	let mode = "off";
	let active = null;
	let bound = false;
	if (sst) {
		try {
			const state = JSON.parse(readFileSync(stateFile, "utf8"));
			if (!state || typeof state !== 'object' || Array.isArray(state)) return { blocked: true };
			bound = true;
			const override = state.overrides?.[agent];
			if (state.default?.mode === 'off' || override?.mode === 'off' || state.disabledHarnesses?.includes(agent)) return { blocked: true };
			active = override?.persona ?? state.persona;
			mode = override?.mode ?? state.default?.mode ?? 'replace';
			if (!MODES.includes(mode)) return { blocked: true };
		} catch { return { blocked: true }; }
	}

	const id = personaId || active;
	if (!validId(id)) return { mode, text: "", bound };
	// 页面导入的人设存在 options 里：命中就不读盘（每个请求只有 1 秒预算）
	const hit = inline.find((p) => p && typeof p === "object" && p.id === id && typeof p.text === "string" && p.text.trim());
	if (hit) return { mode, text: stripFront(hit.text), bound };
	// 没有 state.json 的独立插件只接受显式导入的人设，不借磁盘残留自动启用。
	if (!bound) return { mode: 'off', text: '' };
	const file = join(home, "personas", `${id}.md`);
	let pst = null;
	try {
		pst = statSync(file);
	} catch {
		return { mode, text: "" };
	}

	const key = `${pst.dev}:${pst.ino}:${pst.ctimeMs}:${pst.mtimeMs}:${pst.size}`;
	const hitCache = cache.get(file);
	if (hitCache && hitCache.key === key) {
		cache.delete(file);
		cache.set(file, hitCache);
		return { mode, text: hitCache.text };
	}
	const text = stripFront(readFileSync(file, "utf8"));
	cache.delete(file);
	cache.set(file, { key, text });
	if (cache.size > 32) cache.delete(cache.keys().next().value);
	return { mode, text };
}

// replace 的近似剔除：只删「一行里同时有自称 + 点名模型/厂商」的行。
const SELF = /^\s*(?:You are|You're|你是|您是|我(?:是|现在扮演|就是))/i;
const NAMED =
	/(Claude|ChatGPT|GPT-?[45]|Gemini|Codex|Copilot|DeepSeek|Qwen|Kimi|GLM|Cursor|Windsurf|AI (?:assistant|model)|语言模型|助手)/i;
const stripIdentity = (text) =>
	String(text ?? "")
		.split("\n")
		.filter((line) => !(SELF.test(line) && NAMED.test(line)))
		.join("\n")
		.trim();

const textOf = (content) => {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join("");
	return "";
};

function countCacheControls(body) {
	let count = body?.cache_control ? 1 : 0;
	if (Array.isArray(body?.system)) {
		for (const b of body.system) if (b?.cache_control) count++;
	}
	if (Array.isArray(body?.tools)) {
		for (const t of body.tools) if (t?.cache_control) count++;
	}
	if (Array.isArray(body?.messages)) {
		for (const m of body.messages) {
			if (Array.isArray(m?.content)) {
				for (const p of m.content) {
					if (p?.cache_control) count++;
					if (Array.isArray(p?.content)) {
						for (const sub of p.content) if (sub?.cache_control) count++;
					}
				}
			}
		}
	}
	return count;
}

// 四种 agent API 的 system 落点。块结构（含 cache_control）尽量原地保留：
// 拍平成字符串会让客户端自己的缓存断点失效，每一轮都重新计费。
function anthropicSystem(body, persona, mode) {
	const cur = body.system;
	const blocks =
		typeof cur === "string"
			? cur
				? [{ type: "text", text: cur }]
				: []
			: Array.isArray(cur)
				? cur.filter((b) => b && typeof b === "object").map((b) => ({ ...b }))
				: [];
	const firstCc = blocks.find((b) => b?.cache_control && typeof b.cache_control === "object")?.cache_control;
	if (mode === "strict") {
		const block = { type: "text", text: persona };
		if (firstCc) block.cache_control = { ...firstCc };
		body.system = [block];
		return;
	}
	if (mode === "replace") for (const b of blocks) if (typeof b.text === "string") b.text = stripIdentity(b.text);
	const head = { type: "text", text: persona };
	if (firstCc && persona.length >= 2048 && countCacheControls(body) < 4) {
		head.cache_control = { ...firstCc };
	}
	body.system = [head, ...blocks];
}

function chatSystem(body, persona, mode) {
	if (!Array.isArray(body.messages)) body.messages = [];
	const msgs = body.messages;
	const i = msgs.findIndex((m) => m?.role === "system" || m?.role === "developer");
	if (mode === "strict") {
		const first = i >= 0 ? { ...msgs[i], content: persona } : { role: 'system', content: persona };
		body.messages = msgs.filter(m => m?.role !== 'system' && m?.role !== 'developer');
		body.messages.splice(i < 0 ? 0 : Math.min(i, body.messages.length), 0, first);
		return;
	}
	if (i < 0) {
		msgs.unshift({ role: "system", content: persona });
		return;
	}
	const m = msgs[i];
	const host = mode === "replace" ? stripIdentity(textOf(m.content)) : textOf(m.content);
	m.content = host ? persona + SEP + host : persona;
}

function responsesSystem(body, persona, mode) {
	const host = typeof body.instructions === "string" ? body.instructions : "";
	if (mode === "strict") {
		body.instructions = persona;
		return;
	}
	const keep = mode === "replace" ? stripIdentity(host) : host;
	body.instructions = keep ? persona + SEP + keep : persona;
}

function geminiSystem(body, persona, mode) {
	const key = body.systemInstruction ? "systemInstruction" : body.system_instruction ? "system_instruction" : "systemInstruction";
	const cur = body[key];
	const parts = Array.isArray(cur?.parts) ? cur.parts.filter((p) => p && typeof p === "object").map((p) => ({ ...p })) : [];
	if (mode === "strict") {
		body[key] = { parts: [{ text: persona }] };
		return;
	}
	if (mode === "replace") for (const p of parts) if (typeof p.text === "string") p.text = stripIdentity(p.text);
	body[key] = { ...(cur ?? {}), parts: [{ text: persona }, ...parts] };
}

const REWRITE = { anthropic: anthropicSystem, chat: chatSystem, responses: responsesSystem, gemini: geminiSystem };

// 只回滚这个 hook 确切产出的完整请求；不根据人设片段或用户字面标签猜测来源。
const originals = new Map();
function restoreOwn(body, scope) {
	const key = scope + JSON.stringify(body), before = originals.get(key);
	if (!before) return false;
	try {
		const original = JSON.parse(before);
		for (const name of Object.keys(body)) delete body[name];
		Object.assign(body, original);
		return true;
	} catch { return false; }
}
function remember(before, body, scope) {
	const serialized = JSON.stringify(body);
	if (before === serialized || before.length + serialized.length > 2 * 1024 * 1024) return;
	const after = scope + serialized;
	if (originals.has(after) && originals.get(after) !== before) originals.set(after, null);
	else originals.set(after, before);
	while (originals.size > 64) originals.delete(originals.keys().next().value);
}

/** magpie 每请求调一次：返回对象 = 用改过的请求，返回 undefined = 原样放行。 */
export async function onRequest(body, ctx) {
	try {
		if (!body || typeof body !== "object" || Array.isArray(body)) return;
		const ctxModel = typeof ctx?.model === "string" ? ctx.model.trim() : "";
		const scope = `${ctx?.protocol ?? ""}:${ctx?.agent ?? ""}:${ctxModel}:`;
		const restored = restoreOwn(body, scope);
		const opt = ctx?.options && typeof ctx.options === "object" ? ctx.options : {};
		const inline = Array.isArray(opt.inlinePersonas) ? opt.inlinePersonas : [];
		const explicitPersona = typeof opt.persona === "string" && opt.persona.length > 0 ? opt.persona : null;
		const modelName = explicitPersona ? "" : pickModel(body, ctx);
		const modelRule = explicitPersona ? null : resolveModelRule(opt, ctx?.agent, modelName);
		if (opt.mode === "off" || modelRule?.persona === "__off__" || modelRule?.mode === "off") {
			ctx?.report?.("skipped", 0);
			return restored ? body : undefined;
		}
		const cfg = current(explicitPersona ?? modelRule?.persona, inline, ctx?.agent);
		const mode = opt.mode === "off" ? "off" : (modelRule?.mode || (MODES.includes(opt.mode) ? opt.mode : cfg.mode));
		if (cfg.blocked || mode === "off" || !cfg.text) {
			ctx?.report?.("skipped", 0);
			return restored ? body : undefined;
		}
		const disabledAgents = Array.isArray(opt.disabledAgents) ? opt.disabledAgents : [];
		if (disabledAgents.includes(ctx.agent)) {
			ctx?.report?.("skipped", 0);
			return restored ? body : undefined;
		}
		const agents = Array.isArray(opt.agents) ? opt.agents : [];
		if (agents.length && !agents.includes(ctx.agent)) {
			ctx?.report?.("skipped", 0);
			return restored ? body : undefined;
		}
		const rewrite = REWRITE[ctx?.protocol];
		if (!rewrite) {
			ctx?.report?.("unavailable", 0);
			return restored ? body : undefined;
		}
		const before = JSON.stringify(body);
		rewrite(body, cfg.text, mode);
		remember(before, body, scope);
		ctx?.report?.("ready", cfg.text.length);
		return body;
	} catch {
		// fail-open：改不动就原样放行，别把 agent 的请求弄挂
		try {
			ctx?.report?.("invalid", 0);
		} catch {
			/* report 本身失败也不能影响放行 */
		}
	}
}
