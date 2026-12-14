// 短时同步本地事务；同进程内部调用复用持有的锁，不重复获取。
import * as controlFs from "node:fs";
import { resolve as resolveControlRoot } from "node:path";
import { randomUUID as controlUUID } from "node:crypto";
const controlHeld = new Set();

// 抢锁失败后的有界等待：AGENT_PURGE_LOCK_WAIT_MS 可覆盖时限，默认 3s（测试用短时限）。
// 本函数会被 toString() 内联进生成的 dsh/extension 插件，故只引用 controlRuntime 自带符号与 JS 全局。
export function withControlLock(root, work) {
	const key = resolveControlRoot(root);
	if (controlHeld.has(key)) return work();
	controlFs.mkdirSync(key, { recursive: true });
	const file = key + "/.apply.lock";
	const rawWait = process.env.AGENT_PURGE_LOCK_WAIT_MS;
	const configured = rawWait === undefined || rawWait === "" ? NaN : Number(rawWait);
	const limit = Number.isFinite(configured) && configured >= 0 ? configured : 3000;
	const deadline = Date.now() + limit;
	let delay = 5;
	let fd;
	for (;;) {
		try { fd = controlFs.openSync(file, "wx", 0o600); break; }
		catch (error) {
			if (error.code !== "EEXIST") throw error;
			let bytes = null, owner = null;
			try { bytes = controlFs.readFileSync(file, "utf8"); owner = JSON.parse(bytes); } catch {}
			const pidValid = Number.isSafeInteger(owner?.pid) && owner.pid > 0;
			let dead = false;
			if (pidValid) {
				try { process.kill(owner.pid, 0); } catch (e) { dead = e.code === "ESRCH"; }
			}
			let stable = false;
			try { stable = controlFs.readFileSync(file, "utf8") === bytes; } catch {}
			const expired = Date.now() >= deadline;
			// 持有者已退出 → 立即回收；空/半截锁（无法判定 PID）只在到期后按“写入者已崩”回收。
			if (stable && (dead || (!pidValid && expired))) {
				try { controlFs.unlinkSync(file); continue; } catch {}
			}
			if (expired) throw new Error(`另一个配置操作尚未结束（PID ${owner?.pid ?? "unknown"}）：${file}`);
			// 同步睡眠，避免自旋烧 CPU；Atomics.wait 在主线程可用。
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
			delay = Math.min(delay * 2, 50);
		}
	}
	if (fd === undefined) throw new Error(`配置锁获取失败：${file}`);
	const token = controlUUID();
	try {
		controlFs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }));
		controlFs.fsyncSync(fd);
		// Windows 的打开句柄会阻止数据目录改名；锁的所有权由 wx 文件与 token 保持。
		controlFs.closeSync(fd);
		fd = undefined;
		controlHeld.add(key);
		const result = work();
		if (result && typeof result.then === "function") throw new Error("配置事务必须是同步的本地文件操作");
		return result;
	} finally {
		controlHeld.delete(key);
		if (fd !== undefined) controlFs.closeSync(fd);
		try { if (JSON.parse(controlFs.readFileSync(file, "utf8")).token === token) controlFs.unlinkSync(file); } catch {}
	}
}

export function atomicControlJSON(file, value) {
	const tmp = file + ".tmp-" + controlUUID();
	try {
		controlFs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
		controlFs.renameSync(tmp, file);
	} finally { controlFs.rmSync(tmp, { force: true }); }
}

export const controlRuntime = `import * as controlFs from "node:fs";
import { resolve as resolveControlRoot } from "node:path";
import { randomUUID as controlUUID } from "node:crypto";
const controlHeld = new Set();
${withControlLock.toString()}
${atomicControlJSON.toString()}
`;
