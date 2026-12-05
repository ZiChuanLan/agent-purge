// 人设页：只负责把人设 id 和模式写进这个插件的 options，真正改写请求的是 hooks.js。
// 沙箱页是 classic script（不是 module），所以整段包在 async IIFE 里。
// 页面里没有 fetch、读不到磁盘，因此内置清单来自 gen-personas.mjs 生成的 personas.js；
// 导入的人设用原生 file input + File.text() 读用户选的文件，正文存在 options.inlinePersonas 里。
(async () => {
	await magpie.ready;

	const MODES = [
		["", "跟随 agent-purge（state.json）"],
		["strict", "strict — 只发人设，宿主 system 全丢"],
		["replace", "replace — 人设 + 宿主去掉身份句"],
		["append", "append — 人设在前，宿主原样"],
		["off", "off — 不注入"],
	];
	// magpie.options.set 每秒只收一次；两次调用之间必须留够间隔
	const RATE_MS = 1000;

	const $ = (id) => document.getElementById(id);

	const cloneOpts = (o) => JSON.parse(JSON.stringify(o ?? {}));
	let confirmed = {}; // 服务端已确认的完整 options 快照，用于失败回滚与并发合并
	let base = {}; // 当前页面草稿（含未落地的规则/范围修改）
	let picked = { persona: "", mode: "" }; // 页面上的选择，可能还没落地

	const DEFAULT_PERSONAS = [
		{ id: "neutral", name: "中性助手", description: "最小身份，技术细节该给就给，不编造" },
		{ id: "terse", name: "极简", description: "只回答，不解释" },
	];
	// 内置人设来自 gen-personas.mjs 生成的 personas.js；未生成时提供默认起步人设；导入的来自本插件 options
	const fixed = () => (Array.isArray(window.PERSONAS) && window.PERSONAS.length ? window.PERSONAS : (window.PERSONAS === undefined ? DEFAULT_PERSONAS : []));
	const inline = () => (Array.isArray(base.inlinePersonas) ? base.inlinePersonas : []);
	const rows = () => [...inline().map((p) => ({ ...p, name: p.name || p.id, imported: true })), ...fixed()];
	const nameOf = (id) => rows().find((p) => p.id === id)?.name || id;
	// inlinePersonas、agents、disabledAgents、modelPersonas 与 modelPersonasAgents 也进 key：改变后即使 persona 没变也要落地
	const pickKey = () => JSON.stringify([picked.persona, picked.mode, inline(), base.agents, base.disabledAgents, base.modelPersonas, base.modelPersonasAgents]);
	// 跟随态写空串：hooks.js 只认 MODES 里的值，其余回退 state.json
	const modeText = (m) => m || "跟随 state.json";
	let sent = ""; // 最后一次成功落地的选择
	let sending = false;
	let lastAt = 0;
	let failed = "";

	const KNOWN_AGENTS = [
		{ id: "claude", name: "Claude Code" },
		{ id: "codex", name: "Codex" },
		{ id: "opencode", name: "OpenCode" },
		{ id: "pi", name: "Pi" },
		{ id: "dsh", name: "DeepSeek Harness" },
		{ id: "antigravity", name: "Antigravity (agy)" },
		{ id: "hermes", name: "Hermes" },
		{ id: "cursor", name: "Cursor" },
		{ id: "gemini", name: "Gemini" },
	];
	let extraAgents = [];

	const allAgentIds = () => {
		const set = new Set(KNOWN_AGENTS.map((a) => a.id));
		const extras = [];
		const listOf = (v) => (Array.isArray(v) ? v : []);
		for (const id of [...listOf(base.agents), ...listOf(base.disabledAgents), ...modelAgents(), ...extraAgents]) {
			if (id && typeof id === "string" && !set.has(id)) {
				set.add(id);
				extras.push({ id, name: id });
			}
		}
		return [...KNOWN_AGENTS, ...extras];
	};

	let scopeMode = null;
	const currentScope = () => {
		if (scopeMode) return scopeMode;
		if (Array.isArray(base.agents) && base.agents.length > 0) return "include";
		if (Array.isArray(base.disabledAgents) && base.disabledAgents.length > 0) return "exclude";
		return "all";
	};

	function paintStatus() {
		const st = $("status");
		const only = Array.isArray(base.agents) && base.agents.length
			? `（只对 ${base.agents.join(" / ")} 生效）`
			: Array.isArray(base.disabledAgents) && base.disabledAgents.length
				? `（已排除 ${base.disabledAgents.join(" / ")}）`
				: "";
		st.hidden = false;
		st.dataset.state = failed ? "error" : sending ? "busy" : "ok";
		st.textContent = failed
			? failed
			: sending
				? "正在保存…"
				: `${picked.persona ? nameOf(picked.persona) : "跟随 state.json"} · ${modeText(picked.mode)}${only}`;
	}

	function renderAgentChips(container, activeIds, onToggle) {
		if (!container) return;
		container.textContent = "";
		for (const agent of allAgentIds()) {
			const on = activeIds.includes(agent.id);
			const label = document.createElement("label");
			label.className = on ? "agent-chip checked" : "agent-chip";
			label.dataset.agent = agent.id;

			const cb = document.createElement("input");
			cb.type = "checkbox";
			cb.checked = on;
			cb.onchange = () => onToggle(agent.id, cb.checked);

			const name = document.createElement("span");
			name.textContent = agent.name;

			label.append(cb, name);
			if (agent.id !== agent.name) {
				const code = document.createElement("code");
				code.textContent = agent.id;
				label.append(code);
			}
			container.append(label);
		}
	}

	function paintAgents() {
		const scope = currentScope();
		const sAll = $("scope-all");
		const sInc = $("scope-include");
		const sExc = $("scope-exclude");
		const panel = $("agents-panel");
		const list = $("agents-list");
		if (sAll) sAll.checked = scope === "all";
		if (sInc) sInc.checked = scope === "include";
		if (sExc) sExc.checked = scope === "exclude";
		if (panel) panel.hidden = scope === "all";
		const activeList = scope === "include" ? (base.agents ?? []) : scope === "exclude" ? (base.disabledAgents ?? []) : [];
		renderAgentChips(list, activeList, toggleAgent);
	}

	function toggleAgent(id, checked) {
		const scope = currentScope();
		if (scope === "include") {
			const set = new Set(base.agents ?? []);
			if (checked) set.add(id);
			else set.delete(id);
			base = { ...base, agents: [...set], disabledAgents: [] };
			save({});
		} else if (scope === "exclude") {
			const set = new Set(base.disabledAgents ?? []);
			if (checked) set.add(id);
			else set.delete(id);
			base = { ...base, disabledAgents: [...set], agents: [] };
			save({});
		}
	}

	function changeScope(newScope) {
		scopeMode = newScope;
		if (newScope === "all") {
			base = { ...base, agents: [], disabledAgents: [] };
		} else if (newScope === "include") {
			base = { ...base, disabledAgents: [] };
		} else if (newScope === "exclude") {
			base = { ...base, agents: [] };
		}
		save({});
	}

	// —— 按模型指定人设 ——
	const RULE_MODES = [
		["", "跟随全局"],
		["replace", "replace"],
		["append", "append"],
		["strict", "strict"],
	];
	let activeCat = "";
	const categoryOf = (p) => {
		const cat = typeof p?.category === "string" ? p.category.trim() : "";
		if (cat) return cat;
		return p?.imported ? "已导入" : "";
	};
	const fillModeSelect = (selectEl, selectedMode) => {
		if (!selectEl) return;
		selectEl.textContent = "";
		for (const [val, label] of RULE_MODES) selectEl.append(new Option(label, val));
		selectEl.value = RULE_MODES.some(([v]) => v === selectedMode) ? selectedMode : "";
	};
	const modelRules = () => (Array.isArray(base.modelPersonas) ? base.modelPersonas : []);
	const modelAgents = () => (Array.isArray(base.modelPersonasAgents) ? base.modelPersonasAgents : []);
	const evaluateModelTest = () => {
		const inputEl = $("test-model-input");
		const resEl = $("test-model-result");
		const rulesList = $("model-rules-list");
		if (!inputEl || !resEl) return;
		const modelName = inputEl.value.trim();
		const rowsEls = rulesList ? [...rulesList.children] : [];
		for (const el of rowsEls) el.className = "model-rule-row";
		if (!modelName) {
			resEl.textContent = "输入模型名可实时高亮命中的规则";
			return;
		}
		const rules = modelRules();
		let hitIdx = -1;
		for (let i = 0; i < rules.length; i++) {
			const r = rules[i];
			if (!r || typeof r.match !== "string" || !r.match.trim() || typeof r.persona !== "string" || !r.persona.trim()) continue;
			try {
				if (new RegExp(r.match, "i").test(modelName)) {
					hitIdx = i;
					break;
				}
			} catch {
				/* ignore */
			}
		}
		if (hitIdx < 0) {
			resEl.textContent = "未命中规则 → 走默认兜底（state.json）";
			return;
		}
		if (rowsEls[hitIdx]) {
			for (const el of rowsEls) el.className = Number(el.dataset?.index) === hitIdx ? "model-rule-row matched" : "model-rule-row";
		}
		const hit = rules[hitIdx];
		const scopeNote = modelAgents().length ? `（仅对 ${modelAgents().join(" / ")} 生效）` : "";
		if (picked.persona) {
			resEl.textContent = `命中第 ${hitIdx + 1} 条，但当前被全局卡片「${nameOf(picked.persona)} · ${modeText(picked.mode)}」覆盖${scopeNote}`;
			return;
		}
		const pName = hit.persona.trim() === "__off__" ? "不注入（跳过）" : nameOf(hit.persona.trim());
		const mLabel = picked.mode === "off" ? "off（全局关闭）" : (hit.mode || modeText(picked.mode));
		resEl.textContent = `命中第 ${hitIdx + 1} 条 → ${pName} · ${mLabel}${scopeNote}`;
	};
	const isValidRegex = (pattern) => {
		if (typeof pattern !== "string" || !pattern.trim()) return false;
		try {
			new RegExp(pattern, "i");
			return true;
		} catch {
			return false;
		}
	};
	const modelError = (msg) => {
		const el = $("model-err");
		if (!el) return;
		el.hidden = !msg;
		el.dataset.state = msg ? "error" : "";
		el.textContent = msg || "";
	};
	const fillPersonaSelect = (selectEl, selectedId) => {
		if (!selectEl) return;
		selectEl.textContent = "";
		selectEl.append(new Option("不注入（关闭此模型）", "__off__"));
		const all = rows();
		for (const p of all) {
			const label = p.name && p.name !== p.id ? `${p.name} (${p.id})` : p.id;
			selectEl.append(new Option(label, p.id));
		}
		if (selectedId && selectedId !== "__off__" && !all.some((p) => p.id === selectedId)) {
			selectEl.append(new Option(`${selectedId}（未在列表）`, selectedId));
		}
		selectEl.value = selectedId || all[0]?.id || "__off__";
	};
	const toggleModelAgent = (id, checked) => {
		const set = new Set(modelAgents());
		if (checked) set.add(id);
		else set.delete(id);
		base = { ...base, modelPersonasAgents: [...set] };
		save({});
	};
	function paintModelRouting() {
		const rules = modelRules();
		const countEl = $("model-rules-count");
		if (countEl) countEl.textContent = rules.length ? `${rules.length} 条规则` : "未设置";

		const hasOverride = Boolean(picked.persona);
		const clearBtn = $("clear-persona-btn");
		const warnEl = $("model-override-warn");
		if (clearBtn) clearBtn.hidden = !hasOverride;
		if (warnEl) warnEl.hidden = !(hasOverride && rules.length > 0);

		renderAgentChips($("model-agents-list"), modelAgents(), toggleModelAgent);

		const rulesList = $("model-rules-list");
		if (rulesList) {
			rulesList.textContent = "";
			rules.forEach((rule, idx) => {
				const row = document.createElement("div");
				row.className = "model-rule-row";
				row.dataset.index = String(idx);

				const matchInput = document.createElement("input");
				matchInput.type = "text";
				matchInput.value = rule?.match ?? "";
				matchInput.placeholder = "模型关键词正则";
				matchInput.setAttribute("aria-label", `规则 ${idx + 1} 模型正则`);
				matchInput.spellcheck = false;
				matchInput.onchange = () => {
					const val = matchInput.value.trim();
					if (!isValidRegex(val)) {
						modelError(`规则「${val || "空"}」不是有效正则表达式`);
						matchInput.value = rule?.match ?? "";
						return;
					}
					modelError("");
					const next = rules.map((r, i) => (i === idx ? { ...r, match: val } : r));
					base = { ...base, modelPersonas: next };
					save({});
				};

				const sel = document.createElement("select");
				sel.setAttribute("aria-label", `规则 ${idx + 1} 人设`);
				fillPersonaSelect(sel, rule?.persona);
				sel.onchange = () => {
					modelError("");
					const next = rules.map((r, i) => (i === idx ? { ...r, persona: sel.value } : r));
					base = { ...base, modelPersonas: next };
					save({});
				};

				const modeSel = document.createElement("select");
				modeSel.setAttribute("aria-label", `规则 ${idx + 1} 注入模式`);
				fillModeSelect(modeSel, rule?.mode ?? "");
				modeSel.title = "此模型单独的注入模式";
				modeSel.onchange = () => {
					modelError("");
					const next = rules.map((r, i) => {
						if (i !== idx) return r;
						const copy = { ...r };
						if (modeSel.value) copy.mode = modeSel.value;
						else delete copy.mode;
						return copy;
					});
					base = { ...base, modelPersonas: next };
					save({});
				};

				const actions = document.createElement("div");
				actions.className = "model-rule-actions";

				const upBtn = document.createElement("button");
				upBtn.type = "button";
				upBtn.textContent = "↑";
				upBtn.title = "上移（提高优先级）";
				upBtn.disabled = idx === 0;
				upBtn.onclick = () => {
					if (idx <= 0) return;
					const next = [...rules];
					[next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
					base = { ...base, modelPersonas: next };
					save({});
				};

				const downBtn = document.createElement("button");
				downBtn.type = "button";
				downBtn.textContent = "↓";
				downBtn.title = "下移（降低优先级）";
				downBtn.disabled = idx >= rules.length - 1;
				downBtn.onclick = () => {
					if (idx >= rules.length - 1) return;
					const next = [...rules];
					[next[idx + 1], next[idx]] = [next[idx], next[idx + 1]];
					base = { ...base, modelPersonas: next };
					save({});
				};

				const delBtn = document.createElement("button");
				delBtn.type = "button";
				delBtn.textContent = "删除";
				delBtn.onclick = () => {
					modelError("");
					const next = rules.filter((_, i) => i !== idx);
					base = { ...base, modelPersonas: next };
					save({});
				};

				actions.append(upBtn, downBtn, delBtn);
				row.append(matchInput, sel, modeSel, actions);
				rulesList.append(row);
			});
		}

		const newSel = $("new-model-persona");
		if (newSel) {
			const prev = newSel.value;
			fillPersonaSelect(newSel, prev);
		}
		const newModeSel = $("new-model-mode");
		if (newModeSel) {
			const prevMode = newModeSel.value;
			fillModeSelect(newModeSel, prevMode);
		}
		evaluateModelTest();
	}

	function paintList() {
		const allRows = rows();
		const cats = [...new Set(allRows.map(categoryOf).filter(Boolean))];
		const hasUncat = allRows.some((p) => !categoryOf(p));
		const showTabs = cats.length >= 2 || (cats.length === 1 && hasUncat);
		if (!showTabs || (activeCat && !cats.includes(activeCat))) activeCat = "";

		const tabsEl = $("cat-tabs");
		if (tabsEl) {
			tabsEl.textContent = "";
			tabsEl.hidden = !showTabs;
			if (showTabs) {
				const items = [["", "全部", allRows.length], ...cats.map((c) => [c, c, allRows.filter((p) => categoryOf(p) === c).length])];
				for (const [cid, cname, cnt] of items) {
					const btn = document.createElement("button");
					btn.type = "button";
					btn.className = activeCat === cid ? "cat-pill on" : "cat-pill";
					btn.setAttribute("role", "tab");
					btn.setAttribute("aria-selected", activeCat === cid ? "true" : "false");
					btn.textContent = `${cname} (${cnt})`;
					btn.onclick = () => {
						activeCat = cid;
						paintList();
					};
					tabsEl.append(btn);
				}
			}
		}

		const q = $("q").value.trim().toLowerCase();
		const hits = allRows.filter(
			(p) =>
				(!activeCat || categoryOf(p) === activeCat) &&
				(!q || [p.id, p.name, p.description].some((s) => (s ?? "").toLowerCase().includes(q))),
		);

		const list = $("list");
		// 重建会销毁按钮，键盘用户选完后焦点不能掉回 body
		const focused = document.activeElement?.dataset?.persona ?? "";
		let again = null;
		$("count").textContent = q || activeCat ? `匹配 ${hits.length} / ${allRows.length}` : `全部 ${allRows.length}`;
		list.textContent = "";
		if (!hits.length) {
			const empty = document.createElement("p");
			empty.className = "empty";
			empty.textContent = rows().length
				? "没有匹配的人设"
				: "人设清单还没生成：跑 node magpie-plugin/gen-personas.mjs";
			list.append(empty);
		}
		for (const p of hits) {
			const on = p.id === picked.persona;
			const b = document.createElement("button");
			b.type = "button";
			b.className = on ? "persona on" : "persona";
			b.dataset.persona = p.id;
			if (p.id === focused) again = b;
			b.setAttribute("aria-pressed", on ? "true" : "false");
			b.title = p.description || p.id;
			const name = document.createElement("strong");
			name.textContent = (on ? "✓ " : "") + (p.name || p.id);
			b.append(name);
			if (p.description) {
				const desc = document.createElement("span");
				desc.textContent = p.description;
				b.append(desc);
			}
			if (p.id !== (p.name || p.id)) {
				const id = document.createElement("code");
				id.textContent = p.id;
				b.append(id);
			}
			b.onclick = () => save({ persona: p.id });
			list.append(b);
		}
		if (again) again.focus();
	}

	function paint() {
		$("now-persona").textContent = picked.persona ? nameOf(picked.persona) : "跟随 state.json";
		$("now-mode").textContent = modeText(picked.mode);
		$("mode").value = picked.mode;
		paintList();
		paintStatus();
		paintAgents();
		paintModelRouting();
	}

	function save(patch) {
		failed = "";
		picked = { ...picked, ...patch };
		paint();
		void flush();
	}

	// 串行化 + 合并：点击期间不丢，最终以最后一次选择为准
	async function flush() {
		if (sending) return; // 正在跑的那一轮收尾时会自己再检查一次
		sending = true;
		try {
			while (sent !== pickKey()) {
				const wait = Math.max(0, RATE_MS + 50 - (Date.now() - lastAt));
				if (wait) await new Promise((r) => setTimeout(r, wait));
				const latestKey = pickKey();
				const body = { ...base, persona: picked.persona, mode: picked.mode };
				lastAt = Date.now();
				let saved = body;
				try {
					// set 返回保存后的完整 options，以它为准（magpie 可能补默认值）
					saved = (await magpie.options.set(body)) ?? body;
				} catch (e) {
					failed = `保存失败：${e?.message ?? e}`;
					if (pickKey() === latestKey) {
						base = cloneOpts(confirmed);
						picked = { persona: confirmed.persona ?? "", mode: confirmed.mode ?? "" };
						scopeMode = null;
						paint();
						paintImport();
						return;
					}
					// 失败期间已有新编辑：继续冲刷最新草稿，不丢用户后续操作
					sent = "";
					continue;
				}
				confirmed = typeof saved === "object" && saved ? cloneOpts({ ...body, ...saved }) : cloneOpts(body);
				if (pickKey() === latestKey) {
					base = cloneOpts(confirmed);
					sent = pickKey();
					paintStatus();
					paintImport();
				} else {
					// 等待期间有新修改：仅合入服务端新增键，保留最新草稿继续下一轮 flush
					for (const [k, v] of Object.entries(confirmed)) {
						if (!(k in body) && !(k in base)) base[k] = v;
					}
					sent = "";
				}
			}
		} finally {
			sending = false;
			paintStatus();
		}
	}

	for (const [value, text] of MODES) $("mode").append(new Option(text, value));

	// 先拿到完整 options 再开放交互：否则这期间的点击会用空 base 组 body，把 agents 写没
	try {
		confirmed = cloneOpts((await magpie.options.get()) ?? {});
		base = cloneOpts(confirmed);
	} catch (e) {
		$("status").hidden = false;
		$("status").dataset.state = "error";
		$("status").textContent = `读不到当前 options：${e?.message ?? e}`;
		return;
	}
	picked = { persona: base.persona ?? "", mode: base.mode ?? "" };
	sent = pickKey();
	paint();
	$("mode").onchange = (e) => save({ mode: e.target.value });
	$("q").oninput = () => paintList();

	const sAll = $("scope-all");
	const sInc = $("scope-include");
	const sExc = $("scope-exclude");
	if (sAll) sAll.onchange = () => changeScope("all");
	if (sInc) sInc.onchange = () => changeScope("include");
	if (sExc) sExc.onchange = () => changeScope("exclude");

	const customInput = $("custom-agent");
	const addBtn = $("add-agent-btn");
	const handleAddAgent = () => {
		if (!customInput) return;
		const val = customInput.value.trim().toLowerCase();
		if (!val || !/^[a-zA-Z0-9._-]+$/.test(val)) return;
		if (!extraAgents.includes(val)) extraAgents.push(val);
		customInput.value = "";
		const scope = currentScope();
		if (scope === "all") {
			changeScope("include");
			toggleAgent(val, true);
		} else {
			toggleAgent(val, true);
		}
	};
	if (addBtn) addBtn.onclick = handleAddAgent;
	if (customInput) customInput.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); handleAddAgent(); } };

	const clearBtn = $("clear-persona-btn");
	const resumeBtn = $("resume-model-routing");
	if (clearBtn) clearBtn.onclick = () => save({ persona: "" });
	if (resumeBtn) resumeBtn.onclick = () => save({ persona: "" });

	const addModelRule = () => {
		const matchEl = $("new-model-match");
		const selEl = $("new-model-persona");
		const modeEl = $("new-model-mode");
		if (!matchEl || !selEl) return;
		const match = matchEl.value.trim();
		const persona = selEl.value;
		const mode = modeEl?.value || "";
		if (!isValidRegex(match)) {
			modelError("请输入有效的模型关键词（如 claude、deepseek）");
			return;
		}
		modelError("");
		const entry = mode ? { match, persona, mode } : { match, persona };
		const next = [...modelRules(), entry];
		matchEl.value = "";
		base = { ...base, modelPersonas: next };
		save({});
	};
	const addModelBtn = $("add-model-rule");
	const newMatchInput = $("new-model-match");
	const testModelInput = $("test-model-input");
	if (addModelBtn) addModelBtn.onclick = addModelRule;
	if (newMatchInput) newMatchInput.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); addModelRule(); } };
	if (testModelInput) testModelInput.oninput = () => evaluateModelTest();

	// —— 导入人设 md ——
	// 沙箱页没有 fs、没有 fetch：原生 file input + File.text() 是读用户主动选的文件的唯一通道，
	// 正文落在本插件的 options（plugins.json）里，不写磁盘。
	const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
	const MAX_TEXT = 64 * 1024; // options 是整份读写的 JSON，单个人设限 64KB
	const MAX_COUNT = 30;
	// frontmatter 只拿来填名字：hook 拿正文前会自己再剥一次
	const metaOf = (raw) => {
		const out = { name: "", description: "", category: "" };
		const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
		if (!m) return out;
		for (const line of m[1].split(/\r?\n/)) {
			const kv = /^\s*(name|title|description|category)\s*:\s*(.+)$/i.exec(line);
			if (!kv) continue;
			const k = kv[1].toLowerCase();
			const val = kv[2].trim().replace(/^["']|["']$/g, "");
			if (k === "description") out.description = val;
			else if (k === "category") out.category = val;
			else out.name = val;
		}
		return out;
	};
	const importError = (msg) => {
		const el = $("import-err");
		el.hidden = !msg;
		el.dataset.state = msg ? "error" : "";
		el.textContent = msg || "";
	};
	const resetForm = () => {
		importError("");
		$("body").value = "";
		$("pid").value = "";
		$("pname").value = "";
		$("file").value = "";
	};
	const paintImport = () => {
		const list = inline();
		$("import-count").textContent = list.length ? `已导入 ${list.length} 个` : "还没有导入";
		$("del-all").hidden = !list.length;
	};

	$("file").onchange = async (e) => {
		const f = e.target.files?.[0];
		if (!f) return;
		let raw = "";
		try {
			raw = await f.text();
		} catch (err) {
			importError(`读不了这个文件：${err?.message ?? err}`);
			return;
		}
		importError("");
		$("body").value = raw;
		const meta = metaOf(raw);
		if (meta.name) $("pname").value = meta.name;
		if (!$("pid").value.trim()) {
			const guess = String(f.name ?? "").replace(/\.(md|markdown|txt)$/i, "").replace(/[^A-Za-z0-9._-]+/g, "-");
			if (guess) $("pid").value = guess.replace(/^[^A-Za-z0-9]+/, "").slice(0, 64);
		}
	};

	$("import-save").onclick = () => {
		const text = $("body").value.trim();
		const id = $("pid").value.trim();
		if (!text) return importError("正文是空的：先选一个 .md 文件，或者把正文贴进来。");
		if (text.length > MAX_TEXT) return importError(`正文 ${text.length} 字，超过 ${MAX_TEXT / 1024}KB 上限，删掉一些再存。`);
		if (!ID_RE.test(id)) return importError("id 只能用字母、数字、点、下划线、连字符，并以字母或数字开头（例：my-persona）。");
		if (fixed().some((p) => p.id === id)) return importError(`id「${id}」和内置人设重名，换一个。`);
		if (inline().length >= MAX_COUNT && !inline().some((p) => p.id === id)) {
			return importError(`最多 ${MAX_COUNT} 个导入人设：先删掉一些再导入。`);
		}
		const meta = metaOf(text);
		const name = $("pname").value.trim() || meta.name || id;
		const entry = meta.category ? { id, name, text, category: meta.category } : { id, name, text };
		base = { ...base, inlinePersonas: [...inline().filter((p) => p.id !== id), entry] };
		resetForm();
		paintImport();
		save({ persona: id }); // 导入即选中，下一个请求就用它
	};

	$("import-reset").onclick = () => resetForm();

	// shortcut: 只能整组删，单个删除靠“同名 id 再导入覆盖”；要逐个删就在卡片上加按钮
	$("del-all").onclick = () => {
		const inlineIds = new Set(inline().map((p) => p.id));
		if (modelRules().some((r) => inlineIds.has(String(r?.persona ?? "").trim()))) {
			return importError("有按模型路由规则正在引用导入人设：请先在「按模型指定人设」中改选或删除对应规则。");
		}
		const selected = inlineIds.has(picked.persona);
		base = { ...base, inlinePersonas: [] };
		if (selected) picked = { ...picked, persona: "" }; // 选中的人设没了，回到跟随
		paintImport();
		save({});
	};

	paintImport();
})();
