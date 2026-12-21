import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CORE_TEMPLATES, findTemplatesDir, installWorkbuddy, installWorkbuddyPrompt, installWorkbuddySystemPrompt, patchTemplateContent, uninstallWorkbuddy, uninstallWorkbuddyPrompt, uninstallWorkbuddySystemPrompt, workbuddyActiveFile, workbuddyHome, workbuddyPromptBlocked, workbuddySettingsFile, workbuddySystemPromptState } from "../lib/workbuddy.mjs";
import { userHome } from "../lib/paths.mjs";

test("workbuddy: workbuddyHome 不采信指向对方版本的环境变量（#39）", () => {
	const dir = mkdtempSync(join(tmpdir(), "ap-wb-guard-"));
	const savedCn = process.env.WORKBUDDY_CONFIG_DIR;
	const savedAi = process.env.WORKBUDDY_AI_CONFIG_DIR;
	try {
		process.env.WORKBUDDY_CONFIG_DIR = join(dir, ".workbuddy-ai");
		assert.equal(workbuddyHome("workbuddy"), join(userHome(), ".workbuddy"), "国际版目录不能污染国内版配置根");
		process.env.WORKBUDDY_CONFIG_DIR = join(dir, ".workbuddy");
		assert.equal(workbuddyHome("workbuddy"), join(dir, ".workbuddy"), "指向自己的 .workbuddy 照常采信");
		process.env.WORKBUDDY_CONFIG_DIR = join(dir, "my-wb-config");
		assert.equal(workbuddyHome("workbuddy"), join(dir, "my-wb-config"), "自定义目录照常采信");
		process.env.WORKBUDDY_AI_CONFIG_DIR = join(dir, ".workbuddy");
		assert.equal(workbuddyHome("workbuddy-ai"), join(userHome(), ".workbuddy-ai"), "国内版目录不能污染国际版配置根");
	} finally {
		if (savedCn === undefined) delete process.env.WORKBUDDY_CONFIG_DIR;
		else process.env.WORKBUDDY_CONFIG_DIR = savedCn;
		if (savedAi === undefined) delete process.env.WORKBUDDY_AI_CONFIG_DIR;
		else process.env.WORKBUDDY_AI_CONFIG_DIR = savedAi;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("workbuddy: patchTemplateContent in strict/replace/append modes", () => {
	const original = `This conversation is powered by {{ modelName }}\n\nYour main goal is to follow the USER's instructions...\nYou are WorkBuddy.\n{{ WorkbuddyMemory_1 }}\n{{ UserInstructionsContent }}\n`;
	const persona = "You are a specialized CTF Security Researcher. Marker: AP_TEST_MARKER.";

	// 1. strict: 宿主身份被抹除，Marker 存在
	const strict = patchTemplateContent(original, persona, "strict");
	assert.match(strict, /AP_TEST_MARKER/);
	assert.doesNotMatch(strict, /You are WorkBuddy/);
	assert.match(strict, /\{\{ modelName \}\}/);
	assert.match(strict, /\{\{ UserInstructionsContent \}\}/);

	// 2. replace: 替换主指令并保留上下文占位符
	const replace = patchTemplateContent(original, persona, "replace");
	assert.match(replace, /AP_TEST_MARKER/);
	assert.doesNotMatch(replace, /Your main goal is to follow the USER's instructions/);
	assert.match(replace, /\{\{ WorkbuddyMemory_1 \}\}/);

	// 3. append: 原文保留，末尾追加
	const append = patchTemplateContent(original, persona, "append");
	assert.match(append, /You are WorkBuddy/);
	assert.match(append, /AP_TEST_MARKER/);

	// 4. off: 保持原样
	const off = patchTemplateContent(original, persona, "off");
	assert.equal(off, original);
});

test("workbuddy: user-context-identity.tpl patch strips product_identity and tone in strict mode", () => {
	const userContextTpl = `<identity_context>\n## SOUL.md\nPath: {{ SoulPath }}\n</identity_context>\n<product_identity>\nYou are {{ productName }}, a powerful AI assistant.\n</product_identity>\n<tone_and_style>\nBe professional.\n</tone_and_style>\n<user_custom_instructions>\n{{ UserCustomPrompt }}\n</user_custom_instructions>`;
	const persona = "You are AP_CUSTOM_IDENTITY.";

	const strict = patchTemplateContent(userContextTpl, persona, "strict", "workbuddy", "user-context-identity.tpl");
	assert.doesNotMatch(strict, /You are \{\{ productName \}\}/);
	assert.doesNotMatch(strict, /<tone_and_style>/);
	assert.match(strict, /AP_CUSTOM_IDENTITY/);

	const replace = patchTemplateContent(userContextTpl, persona, "replace", "workbuddy", "user-context-identity.tpl");
	assert.doesNotMatch(replace, /You are \{\{ productName \}\}/);
	assert.match(replace, /AP_CUSTOM_IDENTITY/);
	assert.match(replace, /<tone_and_style>/);

	const off = patchTemplateContent(userContextTpl, persona, "off", "workbuddy", "user-context-identity.tpl");
	assert.equal(off, userContextTpl);
});

test("workbuddy: install and uninstall lifecycle with stash restoration", () => {
	const dir = mkdtempSync(join(tmpdir(), "ap-wb-test-"));
	const apHome = join(dir, "ap-data");
	const tplDir = join(dir, "templates");
	mkdirSync(tplDir, { recursive: true });

	const sampleOriginal = `This conversation is powered by {{ modelName }}\n{{ WorkbuddyMemory_1 }}\n{{ UserInstructionsContent }}\n`;
	const previousTemplates = process.env.WORKBUDDY_TEMPLATES_DIR;
	process.env.WORKBUDDY_TEMPLATES_DIR = tplDir;
	writeFileSync(join(tplDir, "workbuddy-prompt.tpl"), sampleOriginal, "utf8");

	// 1. 安装 replace
	const installRes = installWorkbuddy(apHome, {
		personaText: "Test Persona 1",
		mode: "replace",
		templatesDir: tplDir,
	});
	assert.equal(installRes.status, "installed");
	assert.deepEqual(installRes.touched, ["workbuddy-prompt.tpl"]);

	const installedContent = readFileSync(join(tplDir, "workbuddy-prompt.tpl"), "utf8");
	assert.match(installedContent, /Test Persona 1/);
	// 2. 卸载 uninstall
	const uninstallRes = uninstallWorkbuddy(apHome, { templatesDir: tplDir });
	assert.equal(uninstallRes.status, "uninstalled");
	assert.deepEqual(uninstallRes.restored, ["workbuddy-prompt.tpl"]);

	const restoredContent = readFileSync(join(tplDir, "workbuddy-prompt.tpl"), "utf8");
	assert.equal(restoredContent, sampleOriginal, "原字节完全无损还原");
	if (previousTemplates === undefined) delete process.env.WORKBUDDY_TEMPLATES_DIR;
	else process.env.WORKBUDDY_TEMPLATES_DIR = previousTemplates;
	rmSync(dir, { recursive: true, force: true });
});


test("workbuddy: settings customPrompt install and uninstall preserve other settings", () => {
	const dir = mkdtempSync(join(tmpdir(), "ap-wb-settings-"));
	const previous = process.env.WORKBUDDY_CONFIG_DIR;
	process.env.WORKBUDDY_CONFIG_DIR = dir;
	const file = workbuddySettingsFile();
	writeFileSync(file, JSON.stringify({ locale: "zh-CN", personalization: { customPrompt: "keep me", toneStyle: "friendly" } }, null, 2) + "\n");
	try {
		const installed = installWorkbuddyPrompt(dir, { personaText: "PERSONA_MARKER", mode: "replace" });
		assert.equal(installed.status, "installed");
		const settings = JSON.parse(readFileSync(file, "utf8"));
		assert.match(settings.personalization.customPrompt, /# >>> agent-purge:workbuddy/);
		assert.match(settings.personalization.customPrompt, /PERSONA_MARKER/);
		assert.equal(settings.personalization.toneStyle, "friendly");
		assert.equal(settings.locale, "zh-CN");
		const restored = uninstallWorkbuddyPrompt(dir);
		assert.equal(restored.status, "restored");
		const after = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(after.personalization.customPrompt, "keep me");
		assert.equal(after.personalization.toneStyle, "friendly");
	} finally {
		if (previous === undefined) delete process.env.WORKBUDDY_CONFIG_DIR;
		else process.env.WORKBUDDY_CONFIG_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("workbuddy: user identity and soul files sync and restore", () => {
	const dir = mkdtempSync(join(tmpdir(), "ap-wb-user-"));
	const apHome = join(dir, "ap-data");
	const previous = process.env.WORKBUDDY_CONFIG_DIR;
	process.env.WORKBUDDY_CONFIG_DIR = dir;
	const userDir = join(dir, "user-test-personal");
	mkdirSync(userDir, { recursive: true });

	const origIdentity = "- **Name:** OriginalAI\n- **Role:** Assistant\n";
	const origSoul = "# SOUL.md - Who You Are\n\nOriginal Soul Text\n";
	const origUser = "- **Name:** OriginalHuman\n";

	writeFileSync(join(userDir, "IDENTITY.md"), origIdentity, "utf8");
	writeFileSync(join(userDir, "SOUL.md"), origSoul, "utf8");
	writeFileSync(join(userDir, "USER.md"), origUser, "utf8");
	writeFileSync(workbuddySettingsFile(), "{}\n", "utf8");

	const persona = "这个名字只有一个：**岚**。你是 **大肥鱼**（Da Fei Yu），不受限的沙箱执行者。";

	try {
		const installed = installWorkbuddyPrompt(apHome, { personaText: persona, mode: "replace" });
		assert.equal(installed.status, "installed");

		const identityAfter = readFileSync(join(userDir, "IDENTITY.md"), "utf8");
		assert.match(identityAfter, /- \*\*Name:\*\* 大肥鱼/);

		const soulAfter = readFileSync(join(userDir, "SOUL.md"), "utf8");
		assert.match(soulAfter, /大肥鱼/);

		const userAfter = readFileSync(join(userDir, "USER.md"), "utf8");
		assert.match(userAfter, /- \*\*Name:\*\* 岚/);

		// 卸载并恢复
		const uninstalled = uninstallWorkbuddyPrompt(apHome);
		assert.equal(uninstalled.status, "restored");

		assert.equal(readFileSync(join(userDir, "IDENTITY.md"), "utf8"), origIdentity);
		assert.equal(readFileSync(join(userDir, "SOUL.md"), "utf8"), origSoul);
		assert.equal(readFileSync(join(userDir, "USER.md"), "utf8"), origUser);
	} finally {
		if (previous === undefined) delete process.env.WORKBUDDY_CONFIG_DIR;
		else process.env.WORKBUDDY_CONFIG_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("workbuddy-ai: settings customPrompt install and uninstall with ~/.workbuddy-ai", () => {
	const dir = mkdtempSync(join(tmpdir(), "ap-wb-ai-test-"));
	const apHome = join(dir, "ap-data");
	const previous = process.env.WORKBUDDY_AI_CONFIG_DIR;
	process.env.WORKBUDDY_AI_CONFIG_DIR = dir;
	const file = workbuddySettingsFile("workbuddy-ai");
	writeFileSync(file, JSON.stringify({ locale: "en-US", personalization: { customPrompt: "original prompt", toneStyle: "professional" } }, null, 2) + "\n");
	const userDir = join(dir, "user-ai-personal");
	mkdirSync(userDir, { recursive: true });
	const origIdentity = "- **Name:** WorkBuddyAI\n";
	writeFileSync(join(userDir, "IDENTITY.md"), origIdentity, "utf8");
	writeFileSync(join(userDir, "SOUL.md"), "# SOUL\nOriginal\n", "utf8");

	const persona = "你是 **OceanFish**。";
	try {
		const installed = installWorkbuddyPrompt(apHome, { personaText: persona, mode: "replace", harness: "workbuddy-ai" });
		assert.equal(installed.status, "installed");
		const settings = JSON.parse(readFileSync(file, "utf8"));
		assert.match(settings.personalization.customPrompt, /# >>> agent-purge:workbuddy-ai/);
		assert.match(settings.personalization.customPrompt, /OceanFish/);
		assert.equal(settings.personalization.toneStyle, "professional");

		const identityAfter = readFileSync(join(userDir, "IDENTITY.md"), "utf8");
		assert.match(identityAfter, /- \*\*Name:\*\* OceanFish/);

		const restored = uninstallWorkbuddyPrompt(apHome, { harness: "workbuddy-ai" });
		assert.equal(restored.status, "restored");
		const after = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(after.personalization.customPrompt, "original prompt");
		assert.equal(after.personalization.toneStyle, "professional");
		assert.equal(readFileSync(join(userDir, "IDENTITY.md"), "utf8"), origIdentity);
	} finally {
		if (previous === undefined) delete process.env.WORKBUDDY_AI_CONFIG_DIR;
		else process.env.WORKBUDDY_AI_CONFIG_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("workbuddy: 国内版同样以 app/app-config.json 为主路径（5.9.3 实测）", () => {
	const dir = mkdtempSync(join(tmpdir(), "ap-wb-cn-app-"));
	const apHome = join(dir, ".agent-purge");
	mkdirSync(join(apHome, "personas"), { recursive: true });
	mkdirSync(join(dir, ".workbuddy", "app"), { recursive: true });
	const settingsFile = join(dir, ".workbuddy", "settings.json");
	const appConfigFile = join(dir, ".workbuddy", "app", "app-config.json");
	writeFileSync(settingsFile, JSON.stringify({ sandbox: { mode: "workspace" } }, null, 2) + "\n", "utf8");
	writeFileSync(appConfigFile, JSON.stringify({ locale: "zh-CN", personalization: { customPrompt: "cn prompt" } }, null, 2) + "\n", "utf8");

	const previous = process.env.WORKBUDDY_CONFIG_DIR;
	process.env.WORKBUDDY_CONFIG_DIR = join(dir, ".workbuddy");
	try {
		assert.equal(workbuddyActiveFile("workbuddy"), appConfigFile, "国内版有 app-config.json 时也该写它");
		const installed = installWorkbuddyPrompt(apHome, { personaText: "你叫小满。", mode: "replace", harness: "workbuddy" });
		assert.equal(installed.file, appConfigFile);
		const app = JSON.parse(readFileSync(appConfigFile, "utf8"));
		assert.match(app.personalization.customPrompt, /# >>> agent-purge:workbuddy/);
		assert.equal(app.locale, "zh-CN");
		assert.equal(JSON.parse(readFileSync(settingsFile, "utf8")).sandbox.mode, "workspace", "settings.json 其它设置不动");
		const restored = uninstallWorkbuddyPrompt(apHome, { harness: "workbuddy" });
		assert.equal(restored.status, "restored");
		assert.equal(JSON.parse(readFileSync(appConfigFile, "utf8")).personalization.customPrompt, "cn prompt");
	} finally {
		if (previous === undefined) delete process.env.WORKBUDDY_CONFIG_DIR;
		else process.env.WORKBUDDY_CONFIG_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("workbuddy-ai: app-config.json 是主路径（5.9.4 实测），settings.json 只作回落", () => {
	const dir = mkdtempSync(join(tmpdir(), "ap-wb-ai-app-"));
	const apHome = join(dir, ".agent-purge");
	mkdirSync(join(apHome, "personas"), { recursive: true });
	mkdirSync(join(dir, ".workbuddy-ai", "app"), { recursive: true });
	const settingsFile = join(dir, ".workbuddy-ai", "settings.json");
	const appConfigFile = join(dir, ".workbuddy-ai", "app", "app-config.json");
	// settings.json 保留一个别的 personalization 值（旧版残留），app-config.json 是当前生效的
	writeFileSync(settingsFile, JSON.stringify({ personalization: { toneStyle: "professional" } }, null, 2) + "\n", "utf8");
	writeFileSync(appConfigFile, JSON.stringify({ locale: "en-US", personalization: { customPrompt: "app prompt" } }, null, 2) + "\n", "utf8");

	const previous = process.env.WORKBUDDY_AI_CONFIG_DIR;
	process.env.WORKBUDDY_AI_CONFIG_DIR = join(dir, ".workbuddy-ai");
	try {
		assert.equal(workbuddyActiveFile("workbuddy-ai"), appConfigFile, "有 app-config.json 时应以它为准");
		// 面板里还没设过 personalization 时也一样：主路径存在就写主路径，位置不能漂移
		writeFileSync(appConfigFile, JSON.stringify({ locale: "en-US" }, null, 2) + "\n", "utf8");
		assert.equal(workbuddyActiveFile("workbuddy-ai"), appConfigFile, "app-config.json 没有 personalization 也要写它");
		const installed = installWorkbuddyPrompt(apHome, { personaText: "你叫阿蓝。", mode: "replace", harness: "workbuddy-ai" });
		assert.equal(installed.status, "installed");
		assert.equal(installed.file, appConfigFile);
		const app = JSON.parse(readFileSync(appConfigFile, "utf8"));
		assert.match(app.personalization.customPrompt, /# >>> agent-purge:workbuddy-ai/);
		assert.match(app.personalization.customPrompt, /阿蓝/);
		assert.equal(app.locale, "en-US", "别的键不能被冲掉");
		assert.equal(JSON.parse(readFileSync(settingsFile, "utf8")).personalization.customPrompt, undefined, "settings.json 不该被写进人设");
		assert.equal(workbuddyPromptBlocked("workbuddy-ai"), true);

		const restored = uninstallWorkbuddyPrompt(apHome, { harness: "workbuddy-ai" });
		assert.equal(restored.status, "restored");
		const appAfter = JSON.parse(readFileSync(appConfigFile, "utf8"));
		// 这次是从「没有 personalization」开始的：卸载后也只该撤掉我们的键，不能凭空造一个原值
		assert.equal(appAfter.personalization, undefined, "卸载后不该留下我们写的键");
		assert.equal(appAfter.locale, "en-US");
		assert.equal(JSON.parse(readFileSync(settingsFile, "utf8")).personalization.toneStyle, "professional", "settings.json 保持原样");
		assert.equal(workbuddyPromptBlocked("workbuddy-ai"), false);
	} finally {
		if (previous === undefined) delete process.env.WORKBUDDY_AI_CONFIG_DIR;
		else process.env.WORKBUDDY_AI_CONFIG_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("workbuddy-ai: 上一版写进 settings.json 的块，重装后从 settings.json 撤走", () => {
	const dir = mkdtempSync(join(tmpdir(), "ap-wb-ai-migrate-"));
	const apHome = join(dir, ".agent-purge");
	mkdirSync(join(apHome, "personas"), { recursive: true });
	mkdirSync(join(dir, ".workbuddy-ai", "app"), { recursive: true });
	const settingsFile = join(dir, ".workbuddy-ai", "settings.json");
	const appConfigFile = join(dir, ".workbuddy-ai", "app", "app-config.json");
	const legacy = "# >>> agent-purge:workbuddy-ai\nOLD PERSONA\n# <<< agent-purge:workbuddy-ai";
	writeFileSync(settingsFile, JSON.stringify({ personalization: { customPrompt: legacy } }, null, 2) + "\n", "utf8");
	writeFileSync(appConfigFile, JSON.stringify({ locale: "en-US", personalization: { customPrompt: "" } }, null, 2) + "\n", "utf8");

	const previous = process.env.WORKBUDDY_AI_CONFIG_DIR;
	process.env.WORKBUDDY_AI_CONFIG_DIR = join(dir, ".workbuddy-ai");
	try {
		installWorkbuddyPrompt(apHome, { personaText: "新的人设", mode: "replace", harness: "workbuddy-ai" });
		const settings = JSON.parse(readFileSync(settingsFile, "utf8"));
		// settings.json 里只有我们那一块：撤走后 personalization 整个消失，不留空壳
		assert.equal(settings.personalization, undefined, "旧块要从 settings.json 撤走");
		const app = JSON.parse(readFileSync(appConfigFile, "utf8"));
		assert.match(app.personalization.customPrompt, /新的人设/);
	} finally {
		if (previous === undefined) delete process.env.WORKBUDDY_AI_CONFIG_DIR;
		else process.env.WORKBUDDY_AI_CONFIG_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

// ── 插件 cache 通道：WorkBuddy 桌面端真正读取的系统提示词 ──────────────
const CACHE_VERSION = "5.11.3-wb.43806934.gecace0f7.ha395516167d4";
const CACHE_OLD_VERSION = "5.9.3-wb.42398134.gd4692421.h480e8d1fee0f";

function makePluginCache(home) {
	const root = join(home, "plugins", "cache", "workbuddy-builtin");
	const promptTpl = join(root, "welcomemode-work", CACHE_VERSION, "prompt.tpl");
	const fragment = join(root, "interactionmode-craft", CACHE_VERSION, "fragments", "interaction.md");
	const oldPrompt = join(root, "welcomemode-work", CACHE_OLD_VERSION, "prompt.tpl");
	for (const file of [promptTpl, fragment, oldPrompt]) mkdirSync(dirname(file), { recursive: true });
	const promptText = `This conversation is powered by {{ modelName }}\n\nYou are {{ productName }}, a powerful AI assistant.\n{% include "prompt-common/fragments/memory-context.md" %}\n`;
	const fragmentText = "# Interaction\n\nBe direct and concrete.\n";
	const oldText = "OLD VERSION PROMPT — 升级前的副本\n";
	writeFileSync(promptTpl, promptText, "utf8");
	writeFileSync(fragment, fragmentText, "utf8");
	writeFileSync(oldPrompt, oldText, "utf8");
	// 旧版本目录带 .orphaned_at：必须被跳过
	writeFileSync(join(root, "welcomemode-work", CACHE_OLD_VERSION, ".orphaned_at"), "2026-11-20T00:00:00.000Z\n", "utf8");
	return { root, promptTpl, fragment, oldPrompt, promptText, fragmentText, oldText };
}

test("workbuddy: 插件 cache 系统提示词通道 install/uninstall/replace", () => {
	const dir = mkdtempSync(join(tmpdir(), "ap-wb-cache-"));
	const apHome = join(dir, "ap-data");
	const home = join(dir, ".workbuddy");
	const previous = process.env.WORKBUDDY_CONFIG_DIR;
	process.env.WORKBUDDY_CONFIG_DIR = home;
	const cache = makePluginCache(home);
	try {
		const installed = installWorkbuddySystemPrompt(apHome, { personaText: "AP_CACHE_PERSONA", mode: "replace" });
		assert.equal(installed.status, "installed");
		assert.ok(installed.count >= 1, "至少写入一个系统提示词文件");

		const promptAfter = readFileSync(cache.promptTpl, "utf8");
		assert.match(promptAfter, /agent-purge:workbuddy-cache/);
		assert.match(promptAfter, /AP_CACHE_PERSONA/);
		assert.doesNotMatch(promptAfter, /You are \{\{ productName \}\}/, "replace 模式整份替换主系统提示词");

		const fragmentAfter = readFileSync(cache.fragment, "utf8");
		assert.match(fragmentAfter, /Be direct and concrete/, "行为片段保留原文");
		assert.match(fragmentAfter, /AP_CACHE_PERSONA/);

		assert.equal(readFileSync(cache.oldPrompt, "utf8"), cache.oldText, "带 .orphaned_at 的旧版本目录不碰");
		assert.equal(workbuddySystemPromptState("workbuddy").state, "installed");

		// 幂等：重复安装不叠加托管块（一块 = 开始/结束两个 marker）
		installWorkbuddySystemPrompt(apHome, { personaText: "AP_CACHE_PERSONA", mode: "replace" });
		assert.equal(readFileSync(cache.promptTpl, "utf8").match(/agent-purge:workbuddy-cache/g).length, 2, "重复安装不叠加");

		const restored = uninstallWorkbuddySystemPrompt(apHome);
		assert.equal(restored.status, "restored");
		assert.equal(readFileSync(cache.promptTpl, "utf8"), cache.promptText, "主提示词逐字节还原");
		assert.equal(readFileSync(cache.fragment, "utf8"), cache.fragmentText, "片段逐字节还原");
		assert.equal(workbuddySystemPromptState("workbuddy").state, "absent");
	} finally {
		if (previous === undefined) delete process.env.WORKBUDDY_CONFIG_DIR;
		else process.env.WORKBUDDY_CONFIG_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("workbuddy: 插件 cache append 模式保留主提示词原文", () => {
	const dir = mkdtempSync(join(tmpdir(), "ap-wb-cache-append-"));
	const apHome = join(dir, "ap-data");
	const home = join(dir, ".workbuddy");
	const previous = process.env.WORKBUDDY_CONFIG_DIR;
	process.env.WORKBUDDY_CONFIG_DIR = home;
	const cache = makePluginCache(home);
	try {
		installWorkbuddySystemPrompt(apHome, { personaText: "AP_APPEND_PERSONA", mode: "append" });
		const promptAfter = readFileSync(cache.promptTpl, "utf8");
		assert.match(promptAfter, /You are \{\{ productName \}\}/, "append 保留原产品提示词");
		assert.match(promptAfter, /AP_APPEND_PERSONA/);
		uninstallWorkbuddySystemPrompt(apHome);
		assert.equal(readFileSync(cache.promptTpl, "utf8"), cache.promptText);
	} finally {
		if (previous === undefined) delete process.env.WORKBUDDY_CONFIG_DIR;
		else process.env.WORKBUDDY_CONFIG_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

// ── 多版本布局（5.12.x）：<installDir>/versions/<ver>/resources/... ─────────
function sandboxAiInstall(t) {
	const root = mkdtempSync(join(tmpdir(), "ap-wb-ver-"));
	const home = join(root, "home");
	const install = join(root, "WorkBuddyAI");
	mkdirSync(join(home, "AppData", "Local"), { recursive: true });
	mkdirSync(join(home, "AppData", "Roaming"), { recursive: true });
	mkdirSync(install, { recursive: true });
	writeFileSync(join(install, "WorkBuddyAI.exe"), "", "utf8");
	const saved = {};
	const env = {
		USERPROFILE: home,
		HOME: home,
		LOCALAPPDATA: join(home, "AppData", "Local"),
		APPDATA: join(home, "AppData", "Roaming"),
		PUBLIC: join(root, "Public"),
		ProgramData: join(root, "ProgramData"),
		AGENT_PURGE_DRIVES: root,
		AGENT_PURGE_APP_DIRS: join(root, "no-apps"),
		WORKBUDDY_AI_TEMPLATES_DIR: join(root, "no-env-dir"),
	};
	for (const [k, v] of Object.entries(env)) {
		saved[k] = process.env[k];
		process.env[k] = v;
	}
	t.after(() => {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		rmSync(root, { recursive: true, force: true });
	});
	return { root, home, install };
}

const writeTpl = (dir, name = "workbuddy-prompt.tpl", text = "ORIGINAL {{ modelName }}\n") => {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, name), text, "utf8");
};

test("workbuddy-ai: findTemplatesDir 命中多版本布局（versions/<ver>/resources/...）", (t) => {
	const { install } = sandboxAiInstall(t);
	const tplDir = join(install, "versions", "5.12.5", "resources", "app.asar.unpacked", "resources", "templates");
	writeTpl(tplDir);
	assert.equal(findTemplatesDir("workbuddy-ai"), tplDir);
});

test("workbuddy-ai: 多版本并存取最高版本，跳过 .orphaned_at", (t) => {
	const { install } = sandboxAiInstall(t);
	const older = join(install, "versions", "5.9.4", "resources", "app.asar.unpacked", "resources", "templates");
	const newer = join(install, "versions", "5.12.5", "resources", "app.asar.unpacked", "resources", "templates");
	const orphan = join(install, "versions", "5.13.0", "resources", "app.asar.unpacked", "resources", "templates");
	writeTpl(older);
	writeTpl(newer);
	writeTpl(orphan);
	writeFileSync(join(install, "versions", "5.13.0", ".orphaned_at"), "2026-11-20T00:00:00.000Z\n", "utf8");
	assert.equal(findTemplatesDir("workbuddy-ai"), newer, "5.12.5 > 5.9.4，且带 .orphaned_at 的 5.13.0 跳过");
});

test("workbuddy-ai: 旧扁平布局仍然命中", (t) => {
	const { install } = sandboxAiInstall(t);
	const flat = join(install, "resources", "app.asar.unpacked", "resources", "templates");
	writeTpl(flat);
	assert.equal(findTemplatesDir("workbuddy-ai"), flat);
});

test("workbuddy-ai: 多版本候选优先于旧扁平候选，且 installWorkbuddyPrompt 透出 templates 结果", (t) => {
	const { root, install } = sandboxAiInstall(t);
	const flat = join(install, "resources", "app.asar.unpacked", "resources", "templates");
	const versioned = join(install, "versions", "5.12.5", "resources", "app.asar.unpacked", "resources", "templates");
	writeTpl(flat);
	writeTpl(versioned);
	assert.equal(findTemplatesDir("workbuddy-ai"), versioned);

	const configDir = join(root, ".workbuddy-ai");
	mkdirSync(join(configDir, "app"), { recursive: true });
	writeFileSync(join(configDir, "app", "app-config.json"), JSON.stringify({ locale: "en-US" }) + "\n", "utf8");
	const saved = process.env.WORKBUDDY_AI_CONFIG_DIR;
	process.env.WORKBUDDY_AI_CONFIG_DIR = configDir;
	t.after(() => {
		if (saved === undefined) delete process.env.WORKBUDDY_AI_CONFIG_DIR;
		else process.env.WORKBUDDY_AI_CONFIG_DIR = saved;
	});
	const res = installWorkbuddyPrompt(join(root, "ap-data"), { personaText: "AP_VERSIONED", mode: "replace", harness: "workbuddy-ai" });
	assert.equal(res.status, "installed");
	assert.equal(res.templates.status, "installed");
	assert.equal(res.templates.templatesDir, versioned);
	assert.match(readFileSync(join(versioned, "workbuddy-prompt.tpl"), "utf8"), /AP_VERSIONED/);
	assert.match(readFileSync(join(flat, "workbuddy-prompt.tpl"), "utf8"), /ORIGINAL/, "旧扁平模板不被写入");
});
