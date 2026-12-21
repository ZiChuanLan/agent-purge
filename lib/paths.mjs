// 配置落点只在这里解释。XDG_CONFIG_HOME 是配置根，PI_CODING_AGENT_DIR 是 agent 目录。
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function userHome() {
	return process.env.USERPROFILE || process.env.HOME || homedir();
}
export function configHome(id) {
	const home = userHome();
	const env = process.env;
	const roots = {
		pi: env.PI_CODING_AGENT_DIR || env.PI_HOME || join(home, ".pi", "agent"),
		omp: env.OMP_HOME || join(home, ".omp"),
		codex: env.CODEX_HOME || join(home, ".codex"),
		claude: env.CLAUDE_CONFIG_DIR || join(home, ".claude"),
		codebuddy: env.CODEBUDDY_HOME || join(home, ".codebuddy"),
		grok: env.GROK_HOME || join(home, ".grok"),
		dsh: env.DSH_HOME || join(home, ".dsh"),
		zcode: env.ZCODE_HOME || join(home, ".zcode"),
		hermes: env.HERMES_HOME || (process.platform === "win32" ? join(home, "AppData", "Local", "hermes") : join(home, ".hermes")),
		opencode: join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode"),
		kilo: env.KILO_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(home, ".config"), "kilo"),
		qwen: env.QWEN_HOME || join(home, ".qwen"),
		crush: env.CRUSH_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(home, ".config"), "crush"),

		continue: env.CONTINUE_GLOBAL_DIR || join(home, ".continue"),
		qoder: env.QODER_HOME || join(home, ".qoder"),
		kimi: env.KIMI_HOME || join(home, ".kimi-code"),
		auggie: env.AUGGIE_HOME || join(home, ".augment"),
		goose: env.GOOSE_HOME || join(env.XDG_CONFIG_HOME || join(home, ".config"), "goose"),
		kiro: env.KIRO_HOME || join(home, ".kiro"),
	};
	const root = roots[id === "opencode2" ? "opencode" : id];
	return root ? resolve(root) : null;
}

/**
 * 两家 WorkBuddy 共用一台机器：国际版 shell 设 WORKBUDDY_CONFIG_DIR，国内版 shell 设
 * WORKBUDDY_AI_CONFIG_DIR。环境变量指向对方产品的目录时不采信，回退自己的默认目录，
 * 否则国内版会在国际版 shell 里解析到 .workbuddy-ai，status 对账把合法记录误判成假记录删掉（#39）。
 */
export function workbuddyConfigDir(harness = "workbuddy") {
	const isAi = harness === "workbuddy-ai";
	const envKey = isAi ? "WORKBUDDY_AI_CONFIG_DIR" : "WORKBUDDY_CONFIG_DIR";
	const rel = isAi ? ".workbuddy-ai" : ".workbuddy";
	const raw = process.env[envKey]?.trim();
	if (raw) {
		// 按路径段匹配：目录名恰为对方产品时视为污染；其它自定义目录照常采信
		const foreign = isAi ? (seg) => seg === "workbuddy" : (seg) => /^workbuddy[-_ ]?ai$/.test(seg);
		const segs = raw.split(/[\\/]+/).map((s) => s.replace(/^\./, "").toLowerCase());
		if (!segs.some(foreign)) return raw;
	}
	return join(userHome(), rel);
}
