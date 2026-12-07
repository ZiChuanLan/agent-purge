import { isolate } from "./isolate.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
const dir = mkdtempSync(join(tmpdir(), "ap-control-"));
isolate(dir);
const root = process.env.AGENT_PURGE_HOME;
const { createStore } = await import("../lib/personas.mjs");
const { patchState, loadState } = await import("../lib/state.mjs");
const { installSlash, uninstallSlash } = await import("../lib/slashes.mjs");
const { install, uninstall, targets } = await import("../lib/persist.mjs");
const store = createStore(root); store.save("a", { body: "PERSONA_A" }); store.save("b", { body: "PERSONA_B" }); store.setActive("a");
const cli = (...args) => spawnSync(process.execPath, [resolve("bin/agent-purge.mjs"), ...args], { env: process.env, encoding: "utf8" });
test.after(() => rmSync(dir, { recursive: true, force: true }));

test("repeat install/uninstall never restores a previous managed extension", () => {
 for (const [id, file] of [["pi", join(process.env.PI_CODING_AGENT_DIR, "extensions", "agent-purge.ts")], ["omp", join(process.env.OMP_HOME, "agent", "extensions", "agent-purge.ts")]]) {
  mkdirSync(join(file, ".."), { recursive: true }); const original = "// my extension\r\n"; writeFileSync(file, original);
  installSlash(id, root, { personaId: "a", personaBody: "PERSONA_A" }); installSlash(id, root, { personaId: "a", personaBody: "PERSONA_A" }); uninstallSlash(id, root);
  assert.equal(readFileSync(file, "utf8"), original);
 }
 const file = targets.opencode2.file(); mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, "// ORIGINAL\n");
 install("opencode2", { root, active: store.refreshActive() }); install("opencode2", { root, active: store.refreshActive() }); uninstall("opencode2", { root });
 assert.equal(readFileSync(file, "utf8"), "// ORIGINAL\n");
});

test("CLI launch resolves per-harness persona and ignores inherited mode/persona", () => {
 patchState(root, { default: { harness: "codex", mode: "append" }, overrides: { codex: { persona: "b", mode: "strict" } } });
 process.env.AGENT_PURGE_PERSONA = "a"; process.env.AGENT_PURGE_MODE = "append"; process.env.AGENT_PURGE_FORCE = "1";
 const r = cli("codex", "--dry-run");
 delete process.env.AGENT_PURGE_PERSONA; delete process.env.AGENT_PURGE_MODE; delete process.env.AGENT_PURGE_FORCE;
 assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /\.build[\\/]b\.md/);
});

test("off launch does not require persona or materialize files", () => {
 patchState(root, { persona: null, default: { harness: "pi", mode: "off" }, overrides: {} });
 rmSync(join(root, "personas"), { recursive: true });
 const r = cli("pi", "--mode", "off", "--dry-run");
 assert.equal(r.status, 0, r.stderr); assert.doesNotMatch(r.stderr, /没有|找不到.*人设/);
 assert.equal(existsSync(join(root, "personas", "active.md")), false);
 assert.equal(loadState(root).state.default.mode, "off");
});
test("CLI delimiter preserves host flags without interpreting them as agent-purge flags", () => {
 const r = cli("codex", "--mode", "off", "--dry-run", "--", "--help", "--mode", "host-only", "--ask", "host question");
 assert.equal(r.status, 0, r.stderr);
 assert.match(r.stdout, /\[cmd\].*--help.*--mode host-only.*--ask/);
 assert.doesNotMatch(r.stdout, /① 选/);
});

// shim 接管 PATH 后，宿主（如 T3 Code）自己构造 `pi --mode rpc`，插不进 `--` 分隔符。
// 这类宿主模式必须透传，不能当本层 flag 拒掉，否则宿主只看到子进程 exit 2。
const extFile = join(root, "runtime", "extension-pi.mjs");
const linesOf = (text) => text.trimEnd().split("\n");
test("host --mode values pass through to the harness without the delimiter", () => {
 patchState(root, { default: { harness: "pi", mode: "append" }, overrides: {} });
 for (const value of ["rpc", "json", "text"]) {
  const r = cli("pi", "--mode", value, "--dry-run");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(linesOf(r.stdout), [`[cmd] pi -e ${extFile} --mode ${value}`, `[ext] ${extFile}`]);
 }
 const inline = cli("pi", "--mode=rpc", "--dry-run");
 assert.equal(inline.status, 0, inline.stderr);
 // 等号写法单独钉死：以前 /--mode[= ]rpc/ 连「被当成本层 flag 吃掉」这种退化也能通过
 assert.deepEqual(linesOf(inline.stdout), [`[cmd] pi -e ${extFile} --mode=rpc`, `[ext] ${extFile}`]);
});

// 重定向真的活着才算修好：这些断言全都不带 --dry-run，重定向一旦被 !dryRun 关掉就会红。
// PATH 指到空目录 → 宿主解析不到 pi，进程在 [cmd]/[ext] 之后 die，不会真的拉起宿主，
// 观察到的就是纯本层输出；stdout 必须一个字节都没有。
const noBin = mkdtempSync(join(tmpdir(), "ap-nobin-"));
const quietCli = (args) => {
 const env = { ...process.env };
 delete env.PATH; delete env.Path;
 env.PATH = noBin;
 return spawnSync(process.execPath, [resolve("bin/agent-purge.mjs"), ...args], { env, encoding: "utf8" });
};
test("host-protocol launches keep stdout empty and [cmd]/[ext] on stderr", () => {
 patchState(root, { default: { harness: "pi", mode: "append" }, overrides: {} });
 for (const args of [["pi", "--mode", "rpc"], ["pi", "--", "--mode", "rpc"]]) {
  const r = quietCli(args);
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stdout, "");
  assert.deepEqual(linesOf(r.stderr).slice(0, 2), [`[cmd] pi -e ${extFile} --mode rpc`, `[ext] ${extFile}`]);
 }
});

test("global off writes [off] to stderr too in host mode", () => {
 patchState(root, { default: { harness: "pi", mode: "off" }, overrides: {} });
 const r = quietCli(["pi", "--mode", "rpc"]);
 assert.equal(r.status, 2, r.stderr);
 assert.equal(r.stdout, "");
 const lines = linesOf(r.stderr);
 assert.ok(lines[0].startsWith("[off] "), lines[0]);
 assert.equal(lines[1], "[cmd] pi --mode rpc");
});

// [restore] 是模块顶层的输出，最容易漏在 stdout 上：塞一条已死进程的 journal 让它真跑一次回滚。
test("crash recovery notices also go to stderr in host mode", () => {
 patchState(root, { default: { harness: "pi", mode: "append" }, overrides: {} });
 const victim = join(dir, "victim.txt");
 writeFileSync(victim, "AFTER");
 const hash = (text) => createHash("sha256").update(text).digest("hex");
 const journal = join(process.env.AGENT_PURGE_JOURNAL_DIR, "recovery-probe.json");
 writeFileSync(journal, JSON.stringify({ version: 2, file: victim, pid: 9999999, operation: "probe", at: new Date().toISOString(),
  backup: Buffer.from("BEFORE").toString("base64"), beforeHash: hash("BEFORE"), afterHash: hash("AFTER"), mode: 0o644 }));
 try {
  const r = quietCli(["pi", "--mode", "rpc"]);
  assert.equal(r.stdout, "");
  assert.match(linesOf(r.stderr)[0], /^\[restore\] /);
  assert.equal(readFileSync(victim, "utf8"), "BEFORE");
 } finally { rmSync(journal, { force: true }); }
});

test("a bare --mode with no harness name is not fed to the host as a positional", () => {
 patchState(root, { default: { harness: "pi", mode: "append" }, overrides: {} });
 const r = quietCli(["--mode", "rpc"]);
 assert.equal(r.status, 2, r.stderr);
 assert.equal(r.stdout, "");
 const lines = linesOf(r.stderr);
 assert.ok(lines[0].startsWith("[default] pi"), lines[0]);
 assert.deepEqual(lines.slice(1, 3), [`[cmd] pi -e ${extFile} --mode rpc`, `[ext] ${extFile}`]);
});

test("host-only --mode values belong to pi: codex still rejects them", () => {
 patchState(root, { default: { harness: "codex", mode: "append" }, overrides: {} });
 const named = cli("codex", "--mode", "json", "--dry-run");
 assert.equal(named.status, 2, named.stderr);
 assert.equal(named.stdout, "");
 assert.match(named.stderr, /--mode 只能是/);
 // 不点名时也不许把 rpc 当位置参数喂给宿主：照旧按本层手误报错，连 [cmd] 都不打印
 const bare = quietCli(["--mode", "rpc"]);
 assert.equal(bare.status, 2, bare.stderr);
 assert.doesNotMatch(bare.stdout, /\[cmd\]/);
 assert.match(bare.stderr, /--mode 只能是/);
});

test("a mistyped --mode still fails loudly instead of leaking to the harness", () => {
 patchState(root, { default: { harness: "pi", mode: "append" }, overrides: {} });
 const r = cli("pi", "--mode", "apend", "--dry-run");
 assert.notEqual(r.status, 0);
 assert.match(r.stderr, /--mode 只能是/);
});
