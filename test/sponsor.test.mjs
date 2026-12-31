import "./isolate.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const block = app.match(/\/\/ sponsor-logic:start([\s\S]*?)\/\/ sponsor-logic:end/)?.[1];
assert.ok(block, 'web/app.js 必须包含可独立求值的 sponsor-logic 区块');
const load = (locale = 'zh') => runInNewContext(`${block}\n({ SPONSORS, sponsorTr, sponsorVisible, sponsorInsertAt, sponsorKey, sponsorByKey })`, {
  pick: (zh, en) => (locale === 'zh' ? zh : en)
});

test('web/app.js passes node syntax check', () => {
  const file = fileURLToPath(new URL('../web/app.js', import.meta.url));
  const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});
test('sponsor config and pure rendering decisions', () => {
  const { SPONSORS, sponsorTr, sponsorVisible, sponsorInsertAt, sponsorKey, sponsorByKey } = load();
  assert.equal(SPONSORS.length, 1);
  assert.equal(SPONSORS[0].url, 'https://api.wnapi.com/register?aff=57TLF4VUPDPP');
  assert.equal(sponsorKey(SPONSORS[0].id), 'sponsor:wnapi');
  assert.equal(sponsorByKey('sponsor:wnapi'), SPONSORS[0]);
  assert.equal(sponsorByKey('claude'), undefined);
  assert.ok(SPONSORS.every(item => !item.featured), '不使用喧宾夺主的独立大横幅，统一普通卡片');
  for (const item of SPONSORS) {
    assert.ok(sponsorTr(item.name));
    assert.ok(sponsorTr(item.sub));
    assert.ok(sponsorTr(item.tag));
    assert.ok(sponsorTr(item.cta));
    assert.ok(sponsorTr(item.about), '面板简介不能为空');
    assert.ok(Array.isArray(item.perks) && item.perks.length >= 2, '面板亮点不能为空');
    assert.ok(Array.isArray(item.models) && item.models.length >= 1, '面板模型列表不能为空');
    assert.ok(item.url, '赞助链接不能为空');
    if (item.logo) assert.ok(existsSync(new URL(`../web/assets/${item.logo}`, import.meta.url)), `缺失 ${item.logo}`);
  }

  // 空数组时不渲染任何容器
  assert.equal(sponsorVisible([], {}), false);
  assert.equal(sponsorInsertAt(['on', 'future'], sponsorVisible([], {})), -1);

  const visible = sponsorVisible(SPONSORS, {});
  assert.equal(visible, true);
  // 有 future 分组时插到其正上方
  assert.equal(sponsorInsertAt(['on', 'ready', 'future', 'missing'], visible), 2);
  assert.equal(sponsorInsertAt(['future'], visible), 0);
  // 没有 future 分组时放在末尾
  assert.equal(sponsorInsertAt(['on', 'ready', 'missing'], visible), 3);
  assert.equal(sponsorInsertAt([], visible), 0);

  // 搜索 / 筛选态隐藏
  assert.equal(sponsorVisible(SPONSORS, { query: 'pi' }), false);
  assert.equal(sponsorVisible(SPONSORS, { filter: 'on' }), false);
  assert.equal(sponsorInsertAt(['on', 'future'], sponsorVisible(SPONSORS, { query: 'pi' })), -1);
  assert.equal(sponsorInsertAt(['on', 'future'], sponsorVisible(SPONSORS, { filter: 'ready' })), -1);

  const en = load('en');
  assert.equal(en.sponsorTr(SPONSORS[0].name), 'WNAPI');
  assert.equal(en.sponsorTr(['赞助商：', 'Sponsors:']), 'Sponsors:');
});

test('sponsor section wired into renderTargetList and README trilingual slots', () => {
  assert.match(app, /const insertAt = sponsorInsertAt\(presentKeys, sponsorVisible\(SPONSORS, \{ query: targetQuery, filter: targetFilter \}\)\)/);
  assert.match(app, /sections\.splice\(insertAt, 0, sponsorSection\(\)\)/);
  assert.match(app, /tool-card target-row sponsor-card/);
  assert.match(app, /host\.replaceChildren\(sp \? sponsorPanel\(sp\) : toolPanel\(h\)\)/);
  assert.match(app, /'data-expand': key, role: 'button'/);
  const cardBlock = app.slice(app.indexOf('function sponsorSection()'), app.indexOf('function matchesTarget('));
  assert.doesNotMatch(cardBlock.slice(0, cardBlock.indexOf('function sponsorPanel(')), /sponsorLinkAttrs/, '赞助卡本身只展开详情面板，不直接跳外链');
  assert.doesNotMatch(app, /sponsor-banner/);

  const forbidden = /PackyCode|ModelGo|YUYU\.API|HRouter|LCAYUN|ApophisCode|Anwenmao|Nexa API|Infistar\.cc|HuaLongAI|97% uptime|Save up to 80%/i;
  for (const file of ['README.md', 'README.en.md', 'README.ja.md', 'web/app.js', 'web/styles.css']) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(text, forbidden, `${file} 不得出现参考截图里的第三方品牌或虚假参数`);
  }
  for (const [file, label, cta, slug, name, ctaText] of [
    ['README.md', '赞助支持', '成为合作伙伴', 'readme-sponsor-wnapi', '涡牛API', '国内直连专线 · 免费体验 →'],
    ['README.en.md', 'Sponsored by', 'Become a partner', 'readme-sponsor-wnapi-en', 'WNAPI', 'Direct routes · Free trial →'],
    ['README.ja.md', 'スポンサー', 'パートナーになる', 'readme-sponsor-wnapi-ja', 'WNAPI', '直結ルート · 無料体験 →']
  ]) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const line = `${label} · [${cta}](mailto:`;
    assert.ok(text.includes(line), `${file} 缺少 Sponsored by · Become a partner 格式的赞助行`);
    const closeIdx = text.indexOf('</div>');
    const blockStart = text.indexOf(line);
    assert.ok(blockStart > 0 && blockStart < closeIdx, `${file} 赞助行必须位于顶部居中 header 内`);
    assert.ok(closeIdx < text.match(/^## /m).index, `${file} 顶部 header 必须位于首个二级标题之前`);
    const blockHtml = text.slice(blockStart, closeIdx);
    assert.ok(blockHtml.includes('href="https://api.wnapi.com/register?aff=57TLF4VUPDPP"'), `${file} 赞助卡必须指向涡牛API 专属链接`);
    assert.match(text.slice(0, blockStart), /<hr>\n\n$/, `${file} 赞助区上方应有分隔线`);
    assert.match(blockHtml, /<img[^>]+width="292"/, `${file} 赞助卡宽度应为 292`);
    const refs = [...blockHtml.matchAll(/(?:src|srcset)="(web\/assets\/[^"]+)"/g)].map(m => m[1]).sort();
    assert.deepEqual(refs, [`web/assets/${slug}-dark.svg`, `web/assets/${slug}.svg`], `${file} 赞助卡应引用本语言的深浅色两张卡片`);
    assert.doesNotMatch(blockHtml, /wnapi-banner|sponsor-wnapi\.png/, `${file} 不应再使用大横幅或单行图标`);
    for (const ref of refs) {
      const svg = readFileSync(new URL(`../${ref}`, import.meta.url), 'utf8');
      assert.ok(svg.startsWith('<svg') && svg.includes('viewBox="0 0 292 76"'), `${ref} 应为 292x76 票券赞助卡`);
      assert.ok(svg.includes('Claude Code · Codex · Gemini CLI'), `${ref} 缺少模型通道文案`);
      assert.ok(svg.includes('¥2.88') && svg.includes('>2.88</tspan>'), `${ref} 缺少 ¥2.88 体验金亮点`);
      assert.ok(svg.includes(ctaText), `${ref} 缺少本语言 CTA`);
      assert.ok(svg.includes(`>${name}<`), `${ref} 缺少赞助商名称`);
      assert.doesNotMatch(svg, forbidden, `${ref} 不得出现参考截图里的第三方品牌或虚假参数`);
    }
    assert.doesNotMatch(text, /readme-sponsor-card/, `${file} 不应再出现占位赞助卡`);
    assert.doesNotMatch(blockHtml, /<table/i, `${file} 赞助位不应使用带边框的 table 布局`);
  }
  for (const [file, disclaimer] of [
    ['docs/index.md', '赞助内容由赞助商提供，不代表项目推荐或质量保证。'],
    ['docs/en/index.md', 'Sponsored content is provided by the sponsor and is not an endorsement or quality guarantee.'],
    ['docs/ja/index.md', 'スポンサー提供の内容であり、推奨や品質保証を意味するものではありません。']
  ]) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.ok(text.includes('srcset="/images/wnapi-card-dark.png"') && text.includes('src="/images/wnapi-card-light.png"'), `${file} 缺少文档站赞助紧凑卡片`);
    assert.ok(text.includes('https://api.wnapi.com/register?aff=57TLF4VUPDPP'), `${file} 缺少赞助专属跳转链接`);
    assert.ok(text.includes(disclaimer), `${file} 缺少赞助免责声明`);
  }
  assert.ok(app.includes('赞助内容由赞助商提供，不代表项目推荐或质量保证。'), '控制台赞助面板缺少中文免责声明');
  assert.ok(app.includes('Sponsor content is provided by the sponsor and is not an endorsement or quality guarantee.'), '控制台赞助面板缺少英文免责声明');
  assert.ok(app.includes('sponsor-disclaimer'), '控制台赞助面板免责声明需独立元素');
});
