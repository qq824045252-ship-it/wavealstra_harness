const { runRendererFixture } = require('./renderer-fixture-driver.cjs');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const output = join(__dirname, '../out/tests');
runRendererFixture({ name: 'workspace-notes-ui', width: 1180, height: 900 }, async (fixture) => {
  const run = code => fixture.evaluate(code);
  const wait = async code => { const deadline = Date.now() + 5000; while (!await run(code)) { if (Date.now() > deadline) throw Error('Timed out: ' + code); await new Promise(r => setTimeout(r, 40)); } };
  const click = async (label) => {
    const visible = fixture.backend === 'dom' ? 'window.__fixtureVisible(b)' : 'b.getClientRects().length';
    const target = `(()=>{const scope=[...document.querySelectorAll('[role="dialog"]')].at(-1)??document;return [...scope.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(label)} && ${visible})})()`;
    await wait(`${target}?.disabled === false`);
    await run(`${target}.click()`);
  };
  const fill = (label, value) => run(`(()=>{const e=document.querySelector('[aria-label="${label}"]');Object.getOwnPropertyDescriptor(e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event('input',{bubbles:true}))})()`);
  // 截图只是诊断产物，不是行为断言：Wayland / 隐藏窗口下 capturePage 不可用
  //（见 scripts/ui-capture.cjs），写出失败不应把已通过的用例判红。
  const capture = async (name) => {
    const saved = await fixture.screenshot(join(output, name));
    if (!saved && fixture.backend !== 'dom') console.log(`[workspace-notes-ui] 本环境不支持 WebContents 截图，已跳过 ${name}`);
  };
  try {
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, 'workspace-notes-ui.html'), '<!doctype html><html lang="zh"><head><meta charset="UTF-8"><link rel="stylesheet" href="workspace-notes-ui.css"></head><body><div id="root"></div><script src="workspace-notes-ui.js"></script></body></html>');
    await fixture.loadFile(join(output, 'workspace-notes-ui.html'));
    await wait(`document.body.innerText.includes('尚无便签')`);
    await fill('Markdown 便签内容', '# VPS 运维记录\n\n- [ ] 每周检查备份\n\n**维护窗口**：周日 02:00\n\n| 服务 | 负责人 |\n| --- | --- |\n| 网关 | 运维组 |');
    await click('资料'); await wait(`document.body.innerText.includes('本空间资料')`);
    assert((await run('document.body.innerText')).includes('磁盘上的工作文件在「文件」页管理'));
    await click('便签'); await wait(`document.querySelector('textarea')?.value.includes('VPS 运维记录')`);
    await run('window.noteTest.failSave=true'); await click('保存便签');
    await wait(`document.body.innerText.includes('模拟保存失败')`);
    assert.equal(await run('window.noteTest.note().revision'), 0);
    await click('保存便签'); await wait(`document.body.innerText.includes('已保存 ·')`);
    assert((await run('window.noteTest.note().content')).includes('维护窗口'));
    await click('预览'); await wait(`!!document.querySelector('.workspace-notes-preview table')`);
    await capture('workspace-notes-preview.png');
    await click('资料'); await wait(`document.body.innerText.includes('本空间引用')`);
    assert(!(await run('document.body.innerText')).includes('添加已有资料引用'), 'removed reference picker is absent');
    assert(!(await run('document.body.innerText')).includes('添加引用'), 'legacy locations cannot be newly referenced here');
    await click('查看资料'); await wait(`!!document.querySelector('.workspace-materials-reference-preview')`);
    await wait(`!!document.querySelector('.workspace-materials-reference-preview button[title="公共维护说明"]')`);
    await run(`document.querySelector('.workspace-materials-reference-preview button[title="公共维护说明"]').click()`);
    await wait(`document.querySelector('.workspace-materials-reference-preview [aria-label="文档标题"]')?.readOnly`);
    assert.equal(await run('window.noteTest.navigation'), null, 'reference opens locally without global navigation');
    assert(!(await run(`document.querySelector('.workspace-materials-reference-preview').innerText`)).includes('删除资料'));
    await click('取消引用'); await wait(`document.body.innerText.includes('尚未引用其他位置的资料')`);
    assert.equal(await run('window.noteTest.library.items.length'), 1, 'unbinding keeps source document');
    await click('新建文件夹'); await wait(`!!document.querySelector('[aria-label="资料名称"]')`);
    await fill('资料名称', '部署说明'); await click('创建');
    await wait(`window.noteTest.created?.name === '部署说明' && !document.querySelector('[role="dialog"]')`);
    assert.equal(await run('window.noteTest.created.spaceId'), 'vps-materials', 'new folder belongs to this workspace');
    assert.equal(await run('window.noteTest.library.collections[0].spaceId'), 'vps-materials');
    await capture('workspace-library-bindings.png');
    console.log(`PASS workspace notes and materials ${fixture.backend} renderer UI: draft recovery, save retry, scoped creation, local readonly references, unlink preserves source, reference picker removed`);
  } finally { /* The shared driver closes its isolated renderer and profile. */ }
});
