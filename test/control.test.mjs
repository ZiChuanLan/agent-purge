import "./isolate.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withControlLock, controlRuntime } from "../lib/control.mjs";

// 测试用短时限，避免活跃持有者场景真的等满 3s。
const setWait = ms => { process.env.AGENT_PURGE_LOCK_WAIT_MS = String(ms); };
const clearWait = () => { delete process.env.AGENT_PURGE_LOCK_WAIT_MS; };
const lockOf = root => join(root, ".apply.lock");

test("B档：写入者崩在写 PID 前留下的空锁，到期后回收而非死局", () => {
 const root = mkdtempSync(join(tmpdir(), "ap-ctrl-empty-"));
 const file = lockOf(root);
 setWait(60);
 try {
  writeFileSync(file, ""); // openSync(wx) 成功但 PID 未落盘
  let ran = false;
  withControlLock(root, () => {
   ran = true;
   assert.match(readFileSync(file, "utf8"), /"token":/);
  });
  assert.equal(ran, true);
  assert.equal(existsSync(file), false); // finally 清掉自己的锁
 } finally {
  clearWait();
  rmSync(root, { recursive: true, force: true });
 }
});

test("B档：半截 JSON 当作“正在写”重试，到期后回收", () => {
 const root = mkdtempSync(join(tmpdir(), "ap-ctrl-half-"));
 const file = lockOf(root);
 setWait(60);
 try {
  writeFileSync(file, '{"pid":');
  let ran = false;
  withControlLock(root, () => { ran = true; });
  assert.equal(ran, true);
  assert.equal(existsSync(file), false);
 } finally {
  clearWait();
  rmSync(root, { recursive: true, force: true });
 }
});

test("B档：持有者已退出且内容稳定时立即回收，零等待预算也成功", () => {
 const root = mkdtempSync(join(tmpdir(), "ap-ctrl-dead-"));
 const file = lockOf(root);
 setWait(0);
 try {
  writeFileSync(file, JSON.stringify({ pid: 2147483647, token: "dead" }));
  let ran = false;
  withControlLock(root, () => { ran = true; });
  assert.equal(ran, true);
  assert.equal(existsSync(file), false);
 } finally {
  clearWait();
  rmSync(root, { recursive: true, force: true });
 }
});

test("B档：活跃持有者等到时限才抛错，且保留原锁不动", () => {
 const root = mkdtempSync(join(tmpdir(), "ap-ctrl-live-"));
 const file = lockOf(root);
 setWait(0);
 try {
  writeFileSync(file, JSON.stringify({ pid: process.pid, token: "live" }));
  assert.throws(() => withControlLock(root, () => { throw new Error("work must not run"); }), /另一个配置操作/);
  assert.equal(existsSync(file), true);
  assert.match(readFileSync(file, "utf8"), /"token":"live"/);
 } finally {
  clearWait();
  rmSync(root, { recursive: true, force: true });
 }
});

test("B档：持有者在时限前释放，等待方随后取得锁（并行启动主场景）", async () => {
 const root = mkdtempSync(join(tmpdir(), "ap-ctrl-wait-"));
 const file = lockOf(root);
 const child = spawn(process.execPath, ["-e", `
  const { writeFileSync, unlinkSync } = require("node:fs");
  const f = process.argv[1];
  writeFileSync(f, "");
  console.log("ready");
  setTimeout(() => { try { unlinkSync(f); } catch {} }, 150);
 `, file], { stdio: ["ignore", "pipe", "pipe"] });
 try {
  const [chunk] = await once(child.stdout, "data");
  assert.match(String(chunk), /ready/);
  setWait(1000);
  let ran = false;
  withControlLock(root, () => { ran = true; });
  assert.equal(ran, true);
  assert.equal(existsSync(file), false);
 } finally {
  clearWait();
  if (child.exitCode === null) { child.kill(); await once(child, "exit"); }
  rmSync(root, { recursive: true, force: true });
 }
});

test("B档：同进程嵌套复用锁；work 抛异常仍释放锁", () => {
 const root = mkdtempSync(join(tmpdir(), "ap-ctrl-nest-"));
 const file = lockOf(root);
 try {
  let depth = 0;
  withControlLock(root, () => {
   depth++;
   withControlLock(root, () => { depth++; }); // 复用，不触发 EEXIST
  });
  assert.equal(depth, 2);
  assert.equal(existsSync(file), false);
  assert.throws(() => withControlLock(root, () => { throw new Error("boom"); }), /boom/);
  assert.equal(existsSync(file), false);
 } finally {
  rmSync(root, { recursive: true, force: true });
 }
});

test("B档：内联进生成插件的 controlRuntime 自包含可用", async () => {
 const source = controlRuntime + "\nexport { withControlLock };";
 const url = "data:text/javascript;base64," + Buffer.from(source).toString("base64");
 const { withControlLock: generated } = await import(url);
 const root = mkdtempSync(join(tmpdir(), "ap-ctrl-inline-"));
 setWait(0);
 try {
  writeFileSync(lockOf(root), JSON.stringify({ pid: 2147483647, token: "dead" }));
  let ran = false;
  generated(root, () => { ran = true; });
  assert.equal(ran, true);
  assert.equal(existsSync(lockOf(root)), false);
 } finally {
  clearWait();
  rmSync(root, { recursive: true, force: true });
 }
});
