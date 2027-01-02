import "./isolate.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { isolatedEnv } from "../lib/environment.mjs";

test("npm upgrade route invokes npm-cli.js through node without a shell", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "ap-upgrade-route-"));
  const data = join(sandbox, "data");
  const fakeNpmCli = join(sandbox, "npm", "bin", "npm-cli.js");
  mkdirSync(join(data, "personas"), { recursive: true });
  mkdirSync(join(sandbox, "npm", "bin"), { recursive: true });
  writeFileSync(fakeNpmCli, "console.log(JSON.stringify(process.argv.slice(2)));");
  const env = { ...isolatedEnv(sandbox), AGENT_PURGE_HOME: data, AGENT_PURGE_SHIM_DIR: join(sandbox, "bin"), PATH: "", npm_execpath: fakeNpmCli };
  for (const key of ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "PI_HOME", "OMP_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "CODEBUDDY_HOME", "GROK_HOME", "DSH_HOME", "ZCODE_HOME", "HERMES_HOME", "XDG_CONFIG_HOME"]) env[key] = join(sandbox, key);
  for (const key of ["AGENT_PURGE_MODE", "AGENT_PURGE_FORCE", "AGENT_PURGE_PERSONA"]) delete env[key];
  const child = spawn(process.execPath, [resolve("web/server.mjs"), "--serve", "0"], { cwd: sandbox, env, stdio: ["ignore", "pipe", "pipe"] });
  let logs = "";
  child.stderr.on("data", (b) => { logs += b; });
  let url;
  const ready = new Promise((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error(`Web start timeout: ${logs}`)), 15000);
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Web exited ${code}: ${logs}`)); });
    child.stdout.on("data", (b) => {
      const match = String(b).match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) { url = match[0]; clearTimeout(timer); resolveReady(); }
    });
  });
  try {
    await ready;
    const response = await fetch(`${url}/api/update-upgrade`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "npm" }),
    });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    assert.equal(body.type, "npm");
    assert.deepEqual(JSON.parse(body.output), ["install", "-g", "agent-purge@latest"]);
    assert.match(body.message, /npm 全局安装已更新/);
  } finally {
    if (child.exitCode === null) {
      const closed = new Promise((resolveClose) => child.once("exit", resolveClose));
      child.kill();
      await closed;
    }
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
