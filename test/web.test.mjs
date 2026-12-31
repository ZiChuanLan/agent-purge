import "./isolate.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { configurationOf, changed, needsApply, sortedHarnesses, effectLabel, scopeSummary, installedOf, disabledOf } from '../web/model.mjs';
const sandbox = mkdtempSync(join(tmpdir(), 'ap-web-test-'));
const data = join(sandbox, 'data');
const { isolatedEnv } = await import("../lib/environment.mjs");
const env = { ...isolatedEnv(sandbox), AGENT_PURGE_HOME: data, AGENT_PURGE_SHIM_DIR: join(sandbox, 'bin'), PATH: '' };
for (const key of ['HOME','USERPROFILE','PI_CODING_AGENT_DIR','PI_HOME','OMP_HOME','CODEX_HOME','CLAUDE_CONFIG_DIR','CODEBUDDY_HOME','GROK_HOME','DSH_HOME','ZCODE_HOME','HERMES_HOME','XDG_CONFIG_HOME']) env[key] = join(sandbox, key);
for (const key of ['AGENT_PURGE_MODE','AGENT_PURGE_FORCE','AGENT_PURGE_PERSONA']) delete env[key];
mkdirSync(join(data, 'personas'), { recursive: true });
writeFileSync(join(data, 'personas', 'a.md'), '---\nid: a\nname: Alpha\n---\nPERSONA_A');
writeFileSync(join(data, 'personas', 'b.md'), '---\nid: b\nname: Beta\n---\nPERSONA_B');
const child = spawn(process.execPath, [resolve('web/server.mjs'), '--serve', '0'], { cwd: sandbox, env, stdio: ['ignore', 'pipe', 'pipe'] });
let logs = ''; child.stderr.on('data', b => logs += b);
let url;
const ready = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`Web start timeout: ${logs}`)), 15000);
  child.once('exit', code => { clearTimeout(timer); reject(new Error(`Web exited ${code}: ${logs}`)); });
  child.stdout.on('data', b => { const match = String(b).match(/http:\/\/127\.0\.0\.1:\d+/); if (match) { url = match[0]; clearTimeout(timer); resolve(); } });
});
async function api(path, payload, method = payload ? 'POST' : 'GET') {
  await ready;
  const response = await fetch(`${url}/api/${path}`, { method, headers: { 'content-type': 'application/json' }, body: payload ? JSON.stringify(payload) : undefined });
  const body = await response.json(); assert.equal(response.status, 200, JSON.stringify(body)); assert.equal(body.error, undefined); return body;
}
test.after(async () => {
  if (child.exitCode === null) { const closed = new Promise(resolve => child.once('exit', resolve)); child.kill(); await closed; }
  rmSync(sandbox, { recursive: true, force: true });
});
test('fresh install: static assets, CSP, no path traversal, power-off without default', async () => {
  await ready;
  const html = await fetch(url);
  const csp = html.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /img-src 'self' data:/);
  const asset = await fetch(`${url}/assets/sponsor-wnapi.png`);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-type'), /^image\/png/);
  const initial = await api('state');
  assert.equal(initial.defaultsSet, false);
  const initialConfig = configurationOf(initial);
  assert.equal(needsApply(initial, initialConfig, initialConfig), true, 'issue #6: 首次保留默认模式也能直接保存');
  const saved = await api('apply', { ...initialConfig, harness: initial.defaults.harness });
  assert.equal(saved.ok, true);
  assert.equal((await api('state')).defaultsSet, true);
  await api('defaults', { harness: null });
  const markup = await html.text();
  assert.match(markup, /<meta name="ap-server-gen" content="\d+">/, 'HTML 要带上本代编号，供页面卸载时对账');
  const idPattern = markup.match(/id="edit-id"[^>]*pattern="([^"]+)"/)[1];
  // HTML pattern uses Unicode sets (/v); an unescaped hyphen disables browser validation.
  const idRegex = new RegExp(`^(?:${idPattern})$`, 'v');
  assert.equal(idRegex.test('persona-a_2'), true);
  assert.equal(idRegex.test('eni-glm-5.3-flash'), true, 'issue #43: 允许带点号的人设标识');
  for (const invalid of ['../a', 'a b', '-a', 'a'.repeat(65)]) assert.equal(idRegex.test(invalid), false);
  for (const name of ['app.js','model.mjs','evidence.mjs','styles.css']) assert.equal((await fetch(`${url}/${name}`)).status, 200);
  assert.equal((await fetch(`${url}/package.json`)).status, 404);
  // 单例探针：只报身份，不跑 detect（issue #14 里重复启动靠它判断“是不是我们自己”）
  const instance = await api('instance');
  assert.equal(instance.app, 'agent-purge');
  assert.equal(instance.pid, child.pid);
  assert.equal(instance.port, Number(new URL(url).port));
  assert.equal((await api('power', { on: false })).mode, 'off');
  assert.equal((await api('state')).defaultsSet, false);
});
test('Web shared apply: select static while paused, resume, switch, edit, delete active', async () => {
  assert.equal((await api('arm', { harness: 'pi', channel: 'install', action: 'on' })).ok, true);
  await api('apply', { persona: 'a', mode: 'off', resumeMode: 'append' });
  const before = await api('state'); assert.equal(before.prevMode, 'append'); assert.equal(before.paused, true);
  await api('power', { on: true });
  const file = join(env.PI_CODING_AGENT_DIR, 'AGENTS.md'); assert.match(readFileSync(file, 'utf8'), /PERSONA_A/);
  await api('use', { id: 'b' }); assert.match(readFileSync(file, 'utf8'), /PERSONA_B/); assert.doesNotMatch(readFileSync(file, 'utf8'), /PERSONA_A/);
  await api('persona', { id: 'b', body: 'BODY_EDITED', meta: { name: '<img src=x onerror=alert(1)>' } }); assert.match(readFileSync(file, 'utf8'), /BODY_EDITED/);
  await api('persona?id=b', null, 'DELETE'); assert.match(readFileSync(file, 'utf8'), /PERSONA_A/); assert.doesNotMatch(readFileSync(file, 'utf8'), /BODY_EDITED/);
  const after = await api('state'); assert.equal(after.lastApply.runtimeConfirmed, false); assert.equal(after.lastApply.persona, 'a');
});
test('sync error stays partial, retry works, pause keeps selected scope', async () => {
  const file = join(env.PI_CODING_AGENT_DIR, 'AGENTS.md');
  rmSync(file); mkdirSync(file);
  const result = await api('sync', {}); assert.equal(result.ok, false); assert.equal(result.results[0].status, 'failed');
  rmSync(file, { recursive: true }); assert.equal((await api('sync', { onlyFailed: true })).ok, true);
  await api('power', { on: false }); const state = await api('state'); assert.deepEqual(state.armed.pi, ['install']);
});
test('verification: missing and malformed reports and same-origin guard', async () => {
  assert.equal((await api('verification')).report, null);
  mkdirSync(join(data, 'verification')); writeFileSync(join(data, 'verification', 'latest.json'), '{bad');
  assert.equal((await fetch(`${url}/api/verification`)).status, 500);
  const denied = await fetch(`${url}/api/power`, { method: 'POST', headers: { origin: 'https://foreign.invalid', 'content-type': 'application/json' }, body: '{"on":true}' });
  assert.equal(denied.status, 403);
});
test('settings API: 桌面端偏好 + WebDAV 账号，密码只报 hasPassword', async () => {
  const initial = await api('settings');
  assert.equal(initial.settings.desktop.exitOnClose, true);
  assert.equal(initial.settings.desktop.confirmOnClose, true);
  assert.equal(initial.settings.theme, 'auto');

  const dark = await api('settings', { theme: 'dark' });
  assert.equal(dark.settings.theme, 'dark');
  const darkHtml = await (await fetch(url)).text();
  assert.match(darkHtml, /<html[^>]*data-theme="dark"/);
  assert.match(darkHtml, /<meta name="color-scheme" content="dark">/);
  assert.match(darkHtml, /<meta name="ap-theme" content="dark">/);
  assert.match(darkHtml, /<meta name="theme-color" content="#0B0F14">/);
  assert.match(darkHtml, /id="theme-toggle"/);
  assert.match(darkHtml, /id="theme-select"/);

  const light = await api('settings', { theme: 'light' });
  assert.equal(light.settings.theme, 'light');
  const lightHtml = await (await fetch(url)).text();
  assert.match(lightHtml, /<html[^>]*data-theme="light"/);
  assert.match(lightHtml, /<meta name="color-scheme" content="light">/);
  assert.match(lightHtml, /<meta name="theme-color" content="#F7F8FA">/);

  await api('settings', { theme: 'auto' });
  const autoHtml = await (await fetch(url)).text();
  assert.match(autoHtml, /<html[^>]*data-theme="auto"/);
  assert.match(autoHtml, /<meta name="color-scheme" content="light dark">/);

  const saved = await api('settings', {
    desktop: { exitOnClose: false, confirmOnClose: false },
    webdav: { url: 'https://dav.example.com/dav/', username: 'admin', password: 's3cret', dir: 'backup' },
  });
  assert.equal(saved.settings.desktop.exitOnClose, false);
  assert.equal(saved.settings.webdav.hasPassword, true);
  assert.equal(JSON.stringify(saved).includes('s3cret'), false, '密码不能出现在设置响应里');

  const state = await api('state');
  assert.equal(state.settings.webdav.hasPassword, true);
  assert.equal(state.settings.webdav.dir, 'backup');
  assert.equal(JSON.stringify(state).includes('s3cret'), false, '密码不能出现在状态响应里');
  assert.equal(typeof state.desktop.autoExit, 'boolean');

  // 备份动作：没有远端配置时明确报错，而不是静默成功
  await api('settings', { webdav: { url: '', password: '' } });
  const noUrl = await fetch(`${url}/api/webdav`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"action":"backup"}' });
  assert.equal(noUrl.status, 400);
  const badAction = await fetch(`${url}/api/webdav`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"action":"nuke"}' });
  assert.equal(badAction.status, 400);
  const restoreNeedsConfirm = await fetch(`${url}/api/webdav`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"action":"restore"}' });
  assert.equal(restoreNeedsConfirm.status, 400);
  // 恢复一圈：/api/webdav restore 之后 /api/state 绝不能因 store 为空炸成 500，active.md 也要同步
  const { createServer } = await import('node:http');
  const davFiles = new Map();
  const davCols = new Set(['/dav/']);
  const dav = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const dir = u.pathname.endsWith('/') ? u.pathname : `${u.pathname}/`;
    const parent = `${u.pathname.replace(/\/+$/, '').replace(/\/[^/]+$/, '')}/`;
    if (req.method === 'MKCOL') { if (davCols.has(dir)) res.writeHead(405).end(); else if (!davCols.has(parent)) res.writeHead(409).end(); else { davCols.add(dir); res.writeHead(201).end(); } return; }
    if (req.method === 'PUT') { if (!davCols.has(parent)) { res.writeHead(409).end(); return; } const c = []; req.on('data', d => c.push(d)); req.on('end', () => { davFiles.set(u.pathname, Buffer.concat(c)); res.writeHead(201).end(); }); return; }
    if (req.method === 'GET') { const b = davFiles.get(u.pathname); if (!b) { res.writeHead(404).end(); return; } res.writeHead(200).end(b); return; }
    res.writeHead(207).end();
  });
  await new Promise(r => dav.listen(0, '127.0.0.1', r));
  try {
    const prevActive = (await api('state')).active;
    await api('settings', { webdav: { url: `http://127.0.0.1:${dav.address().port}/dav/`, username: 'u', password: 'p', dir: 'ap' } });
    await api('persona', { id: 'cloud', body: 'FROM_CLOUD', meta: { name: 'Cloud' } });
    await api('use', { id: 'cloud' });
    assert.equal((await api('webdav', { action: 'backup' })).ok, true);
    await api('persona', { id: 'cloud', body: 'LOCAL_DIRTY' });
    await api('use', { id: prevActive });
    const restored = await api('webdav', { action: 'restore', confirm: true });
    assert.equal(restored.ok, true);
    const afterRes = await fetch(`${url}/api/state`);
    assert.equal(afterRes.status, 200, 'restore 后紧接着拉 /api/state 必须 200');
    const afterState = await afterRes.json();
    assert.equal(afterState.active, 'cloud');
    assert.equal(readFileSync(join(data, 'personas', 'active.md'), 'utf8').trim(), 'FROM_CLOUD');
    await api('use', { id: prevActive });
    await api(`persona?id=cloud`, null, 'DELETE');
    await api('settings', { webdav: { url: '', password: '' } });
  } finally {
    await new Promise(r => dav.close(r));
  }
});
test('UI model: paused resume draft, selection sorting, conservative effect labels', () => {
  assert.deepEqual(configurationOf({ active: 'a', paused: true, prevMode: 'strict', defaults: { mode: 'off' } }), { persona: 'a', mode: 'strict' });
  assert.equal(changed({ a: 1 }, { a: 2 }), true);
  const harnesses = [{ id: 'z', armed: [], found: false }, { id: 'a', armed: [], found: true }, { id: 'b', armed: ['install'] }];
  assert.deepEqual(sortedHarnesses({ harnesses }).map(h => h.id), ['b', 'a']);
  assert.equal(effectLabel(harnesses[2]), 'Config written: new b sessions will read it; active sessions unconfirmed');
  assert.match(effectLabel(harnesses[2], true), /pause/i);
  assert.equal(effectLabel({ id: 'c', armed: [], found: false }), 'Not installed locally; install first to enable');
  assert.equal(effectLabel(harnesses[2], false, null, 'zh-CN'), '配置已写入：新开 b 读取；现有会话还没确认');
  assert.match(effectLabel(harnesses[2], true, null, 'zh-CN'), /暂停/);
  assert.equal(effectLabel({ id: 'c', armed: [], found: false }, false, null, 'zh-CN'), '本机没装，装好后再回来开');
  // dsh 的 /purge off 是 profile 级：UI 要能看出哪个形态被暂停了
  assert.match(effectLabel({ id: 'dsh', armed: ['install', 'slash'] }, false, { desktop: { enabled: false } }, 'zh-CN'), /未列出的形态尚未确认/);
  assert.match(effectLabel({ id: 'dsh', profiles: ['desktop', 'web'], armed: ['install', 'slash'] }, false, { desktop: { enabled: false }, web: { enabled: false } }, 'zh-CN'), /已选形态均被/);
  assert.equal(effectLabel({ id: 'dsh', armed: ['install', 'slash'] }, false, {}, 'zh-CN'), '配置已写入：新开 dsh 读取；现有会话还没确认');
  assert.match(effectLabel({ id: 'pi', armed: ['slash'], auto: false, caps: { hot: { ok: true, needs: 'slash' } } }), /purge on/);
  assert.match(effectLabel({ id: 'pi', armed: ['install'], mode: 'off' }), /Disabled for this tool/);
  assert.match(scopeSummary({ armed: { a: ['install'], b: [] } }), /1 target\(s\) selected/);
  assert.match(scopeSummary({ armed: {}, paused: true }), /Paused/);
  assert.match(scopeSummary({ armed: { a: ['install'], b: [] } }, 'zh-CN'), /已选择 1 个/);
  assert.match(scopeSummary({ armed: {}, paused: true }, 'zh-CN'), /已暂停/);
});
test('UI model: 没装的家不算可接管，被单独关掉的家单独一档', () => {
  // 真装了：有命令、有安装目录（含 macOS .app），或配置根在且不是只剩残留
  assert.equal(installedOf({ bin: '/usr/local/bin/codex' }), true);
  assert.equal(installedOf({ install: '/Applications/Antigravity.app' }), true);
  assert.equal(installedOf({ found: true, homeExists: true, bin: null, install: null }), true);
  // CLI 卸了只剩 ~/.grok/config.toml：found 还是 true，但不能再画成可接管
  assert.equal(installedOf({ found: true, homeExists: true, residueOnly: true }), false);
  // 配置目录都不存在、只有 install 通道可写：也不是装上
  assert.equal(installedOf({ found: false, homeExists: false }), false);
  assert.equal(disabledOf({ activation: { blockedBy: 'harness-disabled' } }), true);
  assert.equal(disabledOf({ activation: { blockedBy: 'harness-off' } }), true);
  // 全局暂停不是「这家被关掉」
  assert.equal(disabledOf({ activation: { blockedBy: 'global-pause' } }), false);
});
test('one switch per harness: auto picks a working channel, off clears every channel', async () => {
  const armedOf = async id => (await api('state')).harnesses.find(h => h.id === id).armed;
  assert.equal((await api('arm', { harness: 'pi', channel: 'auto', action: 'off' })).ok, true);
  assert.deepEqual(await armedOf('pi'), []);
  const on = await api('arm', { harness: 'pi', channel: 'auto', action: 'on' });
  assert.equal(on.ok, true); assert.ok(on.channel, 'auto 应报出它选了哪条通道');
  assert.deepEqual(await armedOf('pi'), [on.channel]);
  // 再点一次开关不会多挂一条通道
  const again = await api('arm', { harness: 'pi', channel: 'auto', action: 'on' });
  assert.equal(again.ok, true); assert.equal(again.channel, on.channel);
  assert.deepEqual(await armedOf('pi'), [on.channel]);
  // 手动多开一条后，auto 关要把整个执行器撤干净
  await api('arm', { harness: 'pi', channel: 'slash', action: 'on' });
  await api('arm', { harness: 'pi', channel: 'auto', action: 'off' });
  assert.deepEqual(await armedOf('pi'), []);
});
test('project selection: explicit off stays local while paused, auto off removes all registered projects', async () => {
  await api('arm', { harness: 'pi', channel: 'auto', action: 'off' });
  await api('power', { on: true });
  await api('arm', { harness: 'pi', channel: 'project', action: 'on' });
  const local = join(sandbox, 'AGENTS.md');
  const other = join(sandbox, 'other-project'); mkdirSync(other);
  const cli = spawnSync(process.execPath, [resolve('bin/agent-purge.mjs'), 'project', 'on', 'pi', '--dir', other], { cwd: sandbox, env, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  await api('use', { id: 'a' });
  for (const file of [local, join(other, 'AGENTS.md')]) assert.match(readFileSync(file, 'utf8'), /PERSONA_A/);
  await api('power', { on: false });
  const view = async () => (await api('state')).harnesses.find(h => h.id === 'pi');
  assert.equal((await view()).projectOn, false, '暂停后块已撤下，不能冒充已写入');
  assert.equal((await view()).projectSelected, true, '暂停仍保留本项目选择');
  await api('arm', { harness: 'pi', channel: 'project', action: 'off' });
  assert.equal((await view()).projectOn, false);
  assert.deepEqual((await view()).armed, ['project'], '别的项目仍被选择');
  await api('power', { on: true });
  assert.equal(existsSync(local), false, '已撤选的本项目不能重新写入');
  assert.match(readFileSync(join(other, 'AGENTS.md'), 'utf8'), /PERSONA_A/);
  await api('arm', { harness: 'pi', channel: 'auto', action: 'off' });
  assert.deepEqual((await view()).armed, []);
  assert.equal(existsSync(join(other, 'AGENTS.md')), false);
  assert.deepEqual(JSON.parse(readFileSync(join(data, 'state.json'), 'utf8')).projectDirs, {});
});
test('per-harness persona/mode: 单独指定只动这一家，follow 回去跟随全局', async () => {
  await api('persona', { id: 'b', body: 'PERSONA_B', meta: { name: 'Beta' } });
  const view = async id => (await api('state')).harnesses.find(h => h.id === id);
  const first = async () => (await api('state')).harnesses.find(h => h.personaFrom === 'global' && h.modeFrom === 'global');
  const target = await first();
  assert.ok(target, '至少一家初始跟随全局');
  const id = target.id;

  const one = await api('harness', { harness: id, persona: 'b' });
  assert.equal(one.effective.persona, 'b'); assert.equal(one.effective.personaFrom, 'override');
  assert.equal(one.effective.modeFrom, 'global', '只改人设时模式仍跟随');
  assert.equal((await view(id)).persona, 'b', 'state 回读要能看到这家的人设');

  // 全局换人设不能让被例外的那家跟着变
  await api('use', { id: 'a' });
  assert.equal((await view(id)).persona, 'b');
  const other = await first();
  if (other) assert.equal(other.persona, 'a', '没被指定的那家跟着全局');

  const mode = await api('harness', { harness: id, mode: 'append' });
  assert.equal(mode.effective.mode, 'append'); assert.equal(mode.effective.persona, 'b', '改模式不动已指定的人设');

  const back = await api('harness', { harness: id, persona: 'follow' });
  assert.equal(back.effective.personaFrom, 'global'); assert.equal(back.effective.mode, 'append', 'follow 只还人设');
  assert.equal((await api('state')).overrides[id]?.persona, undefined);

  const bad = await fetch(`${url}/api/harness`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ harness: 'no-such-harness', mode: 'append' }) });
  assert.match((await bad.json()).error, /未知执行器/);
});
test('invalid API payloads preserve configuration and foreign Host is blocked', async () => {
  const before = readFileSync(join(data, 'state.json'), 'utf8');
  const invalid = [
    ['power', '{bad'], ['power', 'null'], ['power', '[]'], ['power', '{}'], ['power', '{"on":"false"}'],
    ['power', ''], ['arm', '{"harness":"pi","action":"typo"}'], ['arm', '{"harness":"pi","channel":"typo","action":"on"}'],
    ['harness', '{"harness":"pi","mode":"typo"}'], ['harness', '{"harness":"pi"}'],
    ['apply', '{"mode":"typo"}'], ['apply', '{"harness":"../pi"}'], ['persona', '{"id":"../x","body":"x"}'],
    ['settings', '{"theme":"neon"}'], ['settings', '{"theme":123}'],
  ];
  for (const [path, raw] of invalid) {
    const response = await fetch(`${url}/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });
    assert.equal(response.status, 400, `${path}: ${raw}`);
    assert.ok((await response.json()).error);
    assert.equal(readFileSync(join(data, 'state.json'), 'utf8'), before);
  }
  assert.equal((await fetch(`${url}/api/power`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"on":true}' })).status, 415);
  assert.equal((await fetch(`${url}/api/power`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: 'x'.repeat(2 * 1024 * 1024) }) })).status, 413);
  const { request } = await import('node:http');
  const status = await new Promise((resolve, reject) => {
    const req = request(`${url}/api/state`, { headers: { host: `foreign.invalid:${new URL(url).port}` } }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject); req.end();
  });
  assert.equal(status, 403);
  assert.equal(readFileSync(join(data, 'state.json'), 'utf8'), before);
});
test('issue #1: metadata roundtrip and referenced non-active persona update', async () => {
  writeFileSync(join(data, 'personas', 'meta.md'), '---\nid: meta\nname: Before\ndescription: Original\norder: 7\nharness: ["pi"]\nmodel: ["a/*", "b/*"]\n---\nMETA_OLD');
  const saved = await api('persona', { id: 'meta', body: 'META_NEW', meta: { name: 'After', desc: 'Description', model: 'a/*, b/*' } });
  assert.equal(saved.persona.meta.order, 7);
  assert.deepEqual(saved.persona.meta.harness, ['pi']);
  assert.deepEqual(saved.persona.meta.model, ['a/*', 'b/*']);
  const disk = readFileSync(join(data, 'personas', 'meta.md'), 'utf8');
  assert.match(disk, /description:/); assert.doesNotMatch(disk, /^desc:/m);
  await api('harness', { harness: 'pi', persona: 'meta', mode: 'append' });
  await api('power', { on: true });
  await api('arm', { harness: 'pi', channel: 'install', action: 'on' });
  await api('persona', { id: 'meta', body: 'META_UPDATED', meta: {} });
  assert.match(readFileSync(join(env.PI_CODING_AGENT_DIR, 'AGENTS.md'), 'utf8'), /META_UPDATED/);
  const response = await fetch(`${url}/api/persona?id=meta`, { method: 'DELETE' });
  assert.equal(response.status, 409);
  assert.equal(existsSync(join(data, 'personas', 'meta.md')), true);
  await api('harness', { harness: 'pi', persona: 'follow', mode: 'follow' });
});

test('POST /api/persona/import 端点导入本地目录并支持保存/校验镜像地址', async () => {
  const html = await (await fetch(url)).text();
  assert.match(html, /id="import-mirror"/);

  const importSrc = mkdtempSync(join(sandbox, 'import-src-'));
  writeFileSync(join(importSrc, 'gamma.md'), '---\nid: gamma\nname: Gamma\n---\nPERSONA_GAMMA');
  const res = await api('persona/import', { source: importSrc, mirror: 'gh-proxy.com/', overwrite: true });
  assert.equal(res.ok, true);
  assert.equal(res.result.total, 1);
  assert.equal(res.result.imported[0].id, 'gamma');
  assert.equal(res.settings.githubMirror, 'https://gh-proxy.com');
  assert.equal((await api('state')).settings.githubMirror, 'https://gh-proxy.com');
  assert.ok(res.personas.some(p => p.id === 'gamma'));
  assert.equal(existsSync(join(data, 'personas', 'gamma.md')), true);

  const badMirror = await fetch(`${url}/api/persona/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: importSrc, mirror: 'ftp://invalid.mirror' }),
  });
  assert.equal(badMirror.status, 400);
  assert.equal((await api('state')).settings.githubMirror, 'https://gh-proxy.com');

  const cleared = await api('persona/import', { source: importSrc, mirror: '', overwrite: true });
  assert.equal(cleared.settings.githubMirror, '');
});

test('POST /api/heartbeat 心跳上报与状态返回', async () => {
  const res = await api('heartbeat', {});
  assert.equal(res.ok, true);
  assert.equal(typeof res.now, 'number');
  assert.equal(typeof res.autoExit, 'boolean');
});

test('POST /api/exit 触发优雅退出', async () => {
  // 单独启动一个临时 Web 服务用于验证退出端点
  const exitChild = spawn(process.execPath, [resolve('web/server.mjs'), '--serve', '0'], { cwd: sandbox, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let exitUrl;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('exitChild 启动超时')), 10000);
    exitChild.once('exit', code => { clearTimeout(timer); reject(new Error(`exitChild exited ${code}`)); });
    exitChild.stdout.on('data', b => {
      const match = String(b).match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) { exitUrl = match[0]; clearTimeout(timer); resolve(); }
    });
  });

  const res = await fetch(`${exitUrl}/api/exit`, { method: 'POST', headers: { 'content-type': 'application/json' } });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);

  const exitCode = await new Promise(resolve => {
    const timer = setTimeout(() => { exitChild.kill(); resolve(-1); }, 5000);
    exitChild.once('exit', code => { clearTimeout(timer); resolve(code); });
  });
  assert.equal(exitCode, 0);
});

test('POST /api/leave 源码态只当作"页面走了"：刷新不会把服务带走', async () => {
  // 前端 pagehide 会发 /api/leave；以前发的 /api/exit 会让"刷新两次"直接把服务刷死。
  const gen = (await (await fetch(url)).text()).match(/name="ap-server-gen" content="(\d+)"/)[1];
  const res = await api(`leave?gen=${gen}`, {});
  assert.equal(res.ok, true);
  assert.equal(res.exit, false, '没有 --auto-exit（终端托管）时不该自杀');
  await new Promise(r => setTimeout(r, 300));
  assert.ok((await api('state')).harnesses.length > 0, '服务仍在响应');
});

test('autoExit: 刷新撤销下线倒计时，旧页面迟到的 beacon 不算数', async () => {
  const { serveWeb } = await import('../web/server.mjs');
  let resolveExit;
  const exited = new Promise(r => { resolveExit = r; });
  const server = serveWeb(0, {
    autoExit: true,
    heartbeatTimeout: 60000,
    initialConnectTimeout: 60000,
    onExit: code => resolveExit(code)
  });
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const genOf = async () => (await (await fetch(base)).text()).match(/name="ap-server-gen" content="(\d+)"/)[1];
  const leave = async (gen) => (await fetch(`${base}/api/leave?gen=${gen}`, { method: 'POST' })).json();

  const first = await genOf();
  assert.equal((await leave(first)).exit, true, '页面卸载 → 起下线倒计时');
  const second = await genOf();
  assert.equal((await leave(first)).exit, false, '上一代页面的 beacon 迟到，必须忽略');
  await new Promise(r => setTimeout(r, 2000));
  assert.equal(server.listening, true, '刷新后的新页面已撤销倒计时');

  assert.equal((await leave(second)).exit, true);
  const code = await Promise.race([
    exited,
    new Promise((_, reject) => setTimeout(() => reject(new Error('页面真的关掉后未退出')), 5000))
  ]);
  assert.equal(code, 0);
});

test('autoExit: 窗口关闭无心跳后自动超时退出', async () => {
  const { serveWeb } = await import('../web/server.mjs');
  let exitedCode = null;
  const exited = new Promise(resolve => {
    const server = serveWeb(0, {
      autoExit: true,
      heartbeatTimeout: 200,
      initialConnectTimeout: 10000,
      onExit: code => { exitedCode = code; resolve(code); }
    });
    server.once('listening', async () => {
      const p = server.address().port;
      // 模拟前端初次接入并上报心跳
      await fetch(`http://127.0.0.1:${p}/api/heartbeat`, { method: 'POST' });
      // 随后前端窗口关闭，不再发送心跳，等待 200ms 后超时自动退出
    });
  });

  const code = await Promise.race([
    exited,
    new Promise((_, reject) => setTimeout(() => reject(new Error('autoExit 超时未触发退出')), 5000))
  ]);
  assert.equal(code, 0);
  assert.equal(exitedCode, 0);
});

test('autoExit: 桌面窗口还活着就不因心跳缺失退出（issue #14，避免留下连不上的旧页面）', async () => {
  const { serveWeb } = await import('../web/server.mjs');
  let exited = false;
  const server = serveWeb(0, {
    autoExit: true,
    heartbeatTimeout: 200,
    initialConnectTimeout: 60000,
    windowAlive: () => true,
    onExit: () => { exited = true; },
  });
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  await fetch(`${base}/api/heartbeat`, { method: 'POST' });
  // 窗口还在但页面卡住不发心跳：timer 每 2s 检查一次，跨过两轮仍不该退
  await new Promise(resolve => setTimeout(resolve, 2600));
  assert.equal(exited, false, '窗口进程还活着，服务必须留着');
  assert.equal(server.listening, true);
  await new Promise(resolve => server.close(resolve));
});

test('serveWeb: custom onError intercepts EADDRINUSE without immediate exit (issue #9)', async () => {
  const { serveWeb } = await import('../web/server.mjs');
  const first = serveWeb(0);
  await new Promise(resolve => first.once('listening', resolve));
  const occupiedPort = first.address().port;

  let capturedError = null;
  serveWeb(occupiedPort, {
    onError: (err) => { capturedError = err; }
  });

  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(capturedError?.code, 'EADDRINUSE');

  // 探活已有服务状态
  const stateRes = await fetch(`http://127.0.0.1:${occupiedPort}/api/state`);
  assert.equal(stateRes.ok, true);
  const state = await stateRes.json();
  assert.equal(typeof state, 'object');
  assert.ok('version' in state || 'personas' in state);

  await new Promise(resolve => first.close(resolve));
});

test('dark mode CSS tokens & i18n keys stay in sync and pass WCAG AA contrast', async () => {
  const css = readFileSync(resolve('web/styles.css'), 'utf8');
  const extractVars = block => Object.fromEntries([...block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)].map(m => [m[1], m[2].trim()]));
  const explicitMatch = css.match(/:root\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/);
  const autoMatch = css.match(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{([\s\S]*?)\n\s*\}\s*\}/);
  assert.ok(explicitMatch, 'dark mode explicit selector block must exist');
  assert.ok(autoMatch, 'dark mode prefers-color-scheme block must exist');
  const explicitVars = extractVars(explicitMatch[1]);
  const autoVars = extractVars(autoMatch[1]);
  assert.deepEqual(Object.keys(explicitVars).sort(), Object.keys(autoVars).sort(), 'explicit and auto dark theme variables must stay identical');
  for (const key of Object.keys(explicitVars)) {
    assert.equal(explicitVars[key], autoVars[key], `dark theme token ${key} drifted between explicit and auto blocks`);
  }

  const lum = hex => {
    const [r, g, b] = hex.replace('#', '').match(/../g).map(x => parseInt(x, 16) / 255).map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a, b) => { const la = lum(a), lb = lum(b); return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05); };
  for (const [fg, bg, label] of [
    [explicitVars['--ink'], explicitVars['--surface'], 'ink/surface'],
    [explicitVars['--ink-2'], explicitVars['--surface-2'], 'ink-2/surface-2'],
    [explicitVars['--muted'], explicitVars['--surface-2'], 'muted/surface-2'],
    [explicitVars['--faint'], explicitVars['--surface-2'], 'faint/surface-2'],
    [explicitVars['--accent'], explicitVars['--accent-soft'], 'accent/accent-soft'],
    [explicitVars['--good'], explicitVars['--good-soft'], 'good/good-soft'],
    [explicitVars['--warn'], explicitVars['--warn-soft'], 'warn/warn-soft'],
    [explicitVars['--bad'], explicitVars['--bad-soft'], 'bad/bad-soft'],
    ['#ffffff', explicitVars['--accent-solid'], 'white/accent-solid'],
  ]) {
    assert.ok(contrast(fg, bg) >= 4.5, `${label} contrast ${contrast(fg, bg).toFixed(2)} < 4.5`);
  }

  const { MESSAGES } = await import('../web/i18n.mjs');
  assert.deepEqual(Object.keys(MESSAGES.en).sort(), Object.keys(MESSAGES['zh-CN']).sort(), 'en and zh-CN i18n keys must match');
  for (const key of ['theme.toDark', 'theme.toLight', 'settings.themeTitle', 'settings.themeLabel', 'settings.themeAuto', 'settings.themeLight', 'settings.themeDark', 'settings.saveTheme', 'settings.themeSaved']) {
    assert.ok(MESSAGES.en[key] && MESSAGES['zh-CN'][key], `missing i18n key ${key}`);
  }
});
