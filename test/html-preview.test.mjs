import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildHtmlVisualPreview, HTML_PREVIEW_CSP, HTML_PREVIEW_MAX_BYTES } from '../src/runtime/html-preview.ts';
import { inspectDeliverable } from '../src/runtime/deliverables.ts';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test('保留安全 CSS、布局、圆角、阴影、表格、字体声明、SVG 与内联 data 图片', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-html-rich-')));
  try {
    const filePath = join(root, 'mockup.html');
    const html = `<!DOCTYPE html>
<html>
<head>
  <title>原型</title>
  <style>
    body { background: #101418; color: #f5f7fa; font-family: "SF Pro Display", sans-serif; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; border-radius: 16px; box-shadow: 0 12px 32px rgba(0,0,0,.35); }
    .flex { display: flex; align-items: center; }
  </style>
</head>
<body>
  <main class="grid" style="padding:20px;max-width:1120px">
    <section class="flex">
      <button type="button" onclick="alert(1)">保存</button>
      <table><thead><tr><th>指标</th><th>数值</th></tr></thead><tbody><tr><td>延迟</td><td>12ms</td></tr></tbody></table>
      <img src="data:image/png;base64,${PNG_1X1.toString('base64')}" alt="图标">
      <svg viewBox="0 0 24 24" preserveAspectRatio="xMidYMid meet">
        <defs><linearGradient id="g1" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#0af"/></linearGradient></defs>
        <use href="#shape" /><rect id="shape" width="20" height="20" fill="url(#g1)"/>
      </svg>
    </section>
  </main>
</body>
</html>`;
    writeFileSync(filePath, html, 'utf8');
    const preview = await buildHtmlVisualPreview(html, { filePath, rootPath: root, rootKind: 'workspace' });
    assert.equal(preview.status, 'ready');
    assert.ok(preview.srcdoc);
    assert.ok(preview.srcdoc.includes(HTML_PREVIEW_CSP));
    assert.match(preview.srcdoc, /display:\s*grid/u);
    assert.match(preview.srcdoc, /display:\s*flex/u);
    assert.match(preview.srcdoc, /border-radius:\s*16px/u);
    assert.match(preview.srcdoc, /box-shadow:/u);
    assert.match(preview.srcdoc, /SF Pro Display/u);
    assert.match(preview.srcdoc, /<table>/u);
    assert.match(preview.srcdoc, /viewBox="0 0 24 24"/u);
    assert.match(preview.srcdoc, /preserveAspectRatio="xMidYMid meet"/u);
    assert.match(preview.srcdoc, /<linearGradient id="g1" gradientUnits="userSpaceOnUse">/u);
    assert.match(preview.srcdoc, /<use href="#shape"/u);
    assert.match(preview.srcdoc, /<button type="button">保存<\/button>/u);
    assert.match(preview.srcdoc, /data:image\/png;base64,/u);
    assert.equal(preview.srcdoc.includes('onclick'), false);
    assert.equal(preview.summary.strippedEventHandlers, 1);
    assert.equal(preview.designWidth, 1120);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('安全内联工作区内相对 CSS、递归 @import 与相对图片，并拦截循环引用与 SVG 脚本', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-html-assets-')));
  try {
    mkdirSync(join(root, 'styles'));
    mkdirSync(join(root, 'assets'));
    writeFileSync(join(root, 'styles', 'tokens.css'), ':root { --brand: #1f6feb; }\n@import "./theme.css";\n', 'utf8');
    writeFileSync(join(root, 'styles', 'theme.css'), '@import "./tokens.css";\n.hero { background-image: url("../assets/hero.png"); color: var(--brand); }\n/* </style><script>alert(1)</script> */\n', 'utf8');
    writeFileSync(join(root, 'assets', 'hero.png'), PNG_1X1);
    writeFileSync(
      join(root, 'assets', 'icon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><script>alert(1)</script><rect width="16" height="16" onclick="x()" fill="#0af"/></svg>',
      'utf8',
    );
    const html = `<!DOCTYPE html><html><head>
      <link rel="stylesheet" href="./styles/theme.css">
    </head><body>
      <div class="hero">内容</div>
      <img src="./assets/hero.png" alt="主图">
      <img src="./assets/icon.svg" alt="矢量">
      <img src="./assets/missing.png" alt="缺失">
    </body></html>`;
    const filePath = join(root, 'index.html');
    writeFileSync(filePath, html, 'utf8');

    const preview = await buildHtmlVisualPreview(html, { filePath, rootPath: root, rootKind: 'workspace' });
    assert.equal(preview.status, 'ready');
    assert.ok(preview.srcdoc);
    assert.equal(preview.summary.inlinedStylesheets, 2);
    assert.ok(preview.summary.inlinedAssets >= 3);
    assert.match(preview.srcdoc, /--brand:\s*#1f6feb/u);
    assert.match(preview.srcdoc, /<\\\/style>/u);
    assert.equal(preview.srcdoc.includes('</style><script>'), false);
    assert.deepEqual(preview.summary.missingLocal, ['./assets/missing.png']);

    // 校验内联后的 SVG 图片已剥离 script 和 onclick
    const svgDataMatch = /data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)/u.exec(preview.srcdoc);
    assert.ok(svgDataMatch, 'SVG 图片应安全重编码为 base64');
    const decodedSvg = Buffer.from(svgDataMatch[1], 'base64').toString('utf8');
    assert.equal(decodedSvg.includes('<script'), false);
    assert.equal(decodedSvg.includes('onclick'), false);
    assert.match(decodedSvg, /<rect[^>]*fill="#0af"/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('拦截外网资源、越界路径、file://、敏感文件与软链接逃逸', async () => {
  const outer = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-html-sec-')));
  try {
    const workspace = join(outer, 'ws');
    mkdirSync(workspace);
    writeFileSync(join(outer, 'secret.css'), 'body { background: red; }', 'utf8');
    writeFileSync(join(outer, 'secret.png'), PNG_1X1);
    writeFileSync(join(workspace, '.env'), 'SECRET=1', 'utf8');
    try {
      symlinkSync(join(outer, 'secret.css'), join(workspace, 'link.css'));
    } catch {
      // Windows 无管理员权限时跳过软链接创建
    }
    const html = `<!DOCTYPE html><html><head>
      <link rel="stylesheet" href="https://example.invalid/ext.css">
      <link rel="stylesheet" href="//cdn.example.invalid/a.css">
      <link rel="stylesheet" href="../secret.css">
      <link rel="stylesheet" href="./.env">
      <link rel="stylesheet" href="./link.css">
      <link rel="stylesheet" href="file:///etc/passwd">
      <base href="https://example.invalid/">
      <meta http-equiv="refresh" content="0;url=https://example.invalid/">
      <style>@import url("https://example.invalid/imp.css"); body { background: url("https://example.invalid/bg.png"); }</style>
    </head><body>
      <img src="https://example.invalid/p.png">
      <img src="../secret.png">
      <iframe src="https://example.invalid/f"></iframe>
      <object data="https://example.invalid/o"></object>
      <script>window.pwned = true;</script>
      <canvas width="120" height="80"></canvas>
    </body></html>`;
    const filePath = join(workspace, 'probe.html');
    writeFileSync(filePath, html, 'utf8');

    const preview = await buildHtmlVisualPreview(html, { filePath, rootPath: workspace, rootKind: 'workspace' });
    assert.equal(preview.status, 'ready');
    assert.ok(preview.srcdoc);
    assert.equal(preview.summary.blockedScripts, 1);
    assert.equal(preview.summary.hasCanvas, true);
    assert.ok(preview.summary.blockedEmbeds >= 4);
    assert.ok(preview.summary.blockedExternal.includes('https://example.invalid/ext.css'));
    assert.ok(preview.summary.blockedExternal.includes('https://example.invalid/p.png'));
    assert.ok(preview.summary.blockedUnauthorized.includes('../secret.css'));
    assert.ok(preview.summary.blockedUnauthorized.includes('../secret.png'));
    assert.ok(preview.summary.blockedUnauthorized.includes('./.env'));
    assert.ok(preview.summary.blockedUnauthorized.includes('file:///etc/passwd'));
    assert.equal(preview.srcdoc.includes('<script'), false);
    assert.equal(preview.srcdoc.includes('<iframe'), false);
    assert.equal(preview.srcdoc.includes('<base'), false);
    assert.equal(preview.srcdoc.includes('https://example.invalid'), false);
    assert.equal(preview.srcdoc.includes('background: red'), false);
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test('工作区外单文件只读授权绝不读取相邻相对 CSS 或图片', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-html-extonly-')));
  try {
    writeFileSync(join(dir, 'sibling.css'), 'body { background: rgb(1,2,3); }', 'utf8');
    writeFileSync(join(dir, 'sibling.png'), PNG_1X1);
    const html = `<!DOCTYPE html><html><head>
      <link rel="stylesheet" href="./sibling.css">
      <style>body { background: rgb(20,30,40); color: #fff; }</style>
    </head><body><h1>独立设计稿</h1><img src="./sibling.png"></body></html>`;
    const filePath = join(dir, 'external.html');
    writeFileSync(filePath, html, 'utf8');

    const preview = await buildHtmlVisualPreview(html, { filePath, externalReadOnly: true });
    assert.equal(preview.status, 'ready');
    assert.ok(preview.srcdoc);
    assert.equal(preview.summary.inlinedStylesheets, 0);
    assert.equal(preview.summary.inlinedAssets, 0);
    assert.deepEqual(preview.summary.blockedUnauthorized, ['./sibling.css', './sibling.png']);
    assert.match(preview.srcdoc, /rgb\(20,30,40\)/u);
    assert.equal(preview.srcdoc.includes('rgb(1,2,3)'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('纯脚本空壳页面触发 scriptOnlyShell，伪造图片魔数被拦截', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-html-shell-')));
  try {
    writeFileSync(join(dir, 'fake.png'), 'not-a-real-png', 'utf8');
    const html = `<!DOCTYPE html><html><head><script src="./app.js"></script></head><body><div id="root"></div><img src="./fake.png"></body></html>`;
    const filePath = join(dir, 'shell.html');
    writeFileSync(filePath, html, 'utf8');

    const preview = await buildHtmlVisualPreview(html, { filePath, rootPath: dir, rootKind: 'workspace' });
    assert.equal(preview.status, 'ready');
    assert.equal(preview.summary.scriptOnlyShell, true);
    assert.ok(preview.summary.blockedUnauthorized.includes('./fake.png'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('超过 2 MiB 的 HTML 在 inspectDeliverable 返回 too_large 并保留前 64 KiB 源码', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-html-big-')));
  try {
    const filePath = join(dir, 'oversized.html');
    const big = `<!DOCTYPE html><html><body><p>${'A'.repeat(HTML_PREVIEW_MAX_BYTES + 1024)}</p></body></html>`;
    writeFileSync(filePath, big, 'utf8');
    const info = await inspectDeliverable({
      target: filePath,
      stat: statSync(filePath),
      kind: 'file',
      rootPath: dir,
      rootKind: 'workspace',
    });
    assert.equal(info.truncated, true);
    assert.ok(info.text && info.text.length > 0 && info.text.length <= 64 * 1024);
    assert.equal(info.htmlPreview?.status, 'too_large');
    assert.equal(info.htmlPreview?.maxBytes, HTML_PREVIEW_MAX_BYTES);
    assert.equal(info.htmlPreview?.srcdoc, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('超出单次内联资源数量配额时标记 budgetExceeded 并记入 skippedByLimit', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-html-budget-')));
  try {
    const imgs = [];
    for (let i = 0; i < 52; i++) {
      writeFileSync(join(dir, `img-${i}.png`), PNG_1X1);
      imgs.push(`<img src="./img-${i}.png">`);
    }
    const html = `<!DOCTYPE html><html><body>${imgs.join('')}</body></html>`;
    const filePath = join(dir, 'many.html');
    writeFileSync(filePath, html, 'utf8');

    const preview = await buildHtmlVisualPreview(html, { filePath, rootPath: dir, rootKind: 'workspace' });
    assert.equal(preview.status, 'ready');
    assert.equal(preview.summary.budgetExceeded, true);
    assert.equal(preview.summary.inlinedAssets, 48);
    assert.ok(preview.summary.skippedByLimit.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
