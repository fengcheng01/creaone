import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { app, BrowserWindow, ipcMain } from "electron";
import { createKeychain } from "../electron/dist/electron/keychain.js";
import { Store } from "../electron/dist/src/storage/db.js";
import { ExchangeRateService } from "../electron/dist/src/runtime/exchange-rate-service.js";
import { ModelsDevCatalog } from "../electron/dist/src/runtime/models-dev-catalog.js";
import { startRuntime } from "../electron/dist/src/runtime/server.js";
import { removeTestRunTempRoot } from "./test-temp-root.mjs";

const suppliedHome = process.env.CREAONE_WORKBENCH_V3_HOME?.trim();
const home = realpathSync.native(
  suppliedHome || mkdtempSync(join(tmpdir(), "creaone-workbench-v3-ui-")),
);
const ownsHome = !suppliedHome;
const screenshotDirectory = join(home, "screenshots");
mkdirSync(screenshotDirectory, { recursive: true });
const screenshot = suffix => join(screenshotDirectory, `creaone-workbench-v3-${suffix}.png`);
app.setPath("userData", home);
app.setPath("sessionData", home);
app.on("window-all-closed", () => {});

function seed() {
  const db = new Store(home);
  try {
    const workspaceId = db.workspaces()[0].id;
    db.createSession({ workspaceId, title: "工作台 V3 实机回归" });
    db.patchUpdateConfig({ autoCheckOnStartup: false });
  } finally {
    db.close();
  }
}

const modelsFixture = {
  openai: {
    name: "OpenAI",
    models: {
      "fixture-model": {
        id: "fixture-model",
        name: "Fixture Model",
        limit: { context: 128_000, output: 8_192 },
        cost: { input: 1, output: 2 },
        modalities: { input: ["text"], output: ["text"] },
      },
    },
  },
};

function deferredRuntimeFixtures() {
  let catalogCalls = 0;
  let exchangeCalls = 0;
  const modelsDevCatalog = new ModelsDevCatalog(home, {
    fetchFn: async () => {
      catalogCalls += 1;
      return new Response(JSON.stringify(modelsFixture), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const exchangeRateService = new ExchangeRateService({
    homeDir: home,
    fetchImpl: async () => {
      exchangeCalls += 1;
      return new Response(JSON.stringify({
        base: "USD",
        date: new Date().toISOString().slice(0, 10),
        rates: { CNY: 7.2 },
      }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  return {
    modelsDevCatalog,
    exchangeRateService,
    counts: () => ({ catalogCalls, exchangeCalls }),
  };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitForAnimationFrames(win, count = 2) {
  await evaluate(win, `(async () => {
    for (let index = 0; index < ${count}; index++) {
      await new Promise(requestAnimationFrame);
    }
  })()`);
}

async function evaluate(win, expression) {
  return win.webContents.executeJavaScript(expression, true);
}

async function waitFor(win, expression, message, attempts = 300) {
  for (let index = 0; index < attempts; index++) {
    if (await evaluate(win, `Boolean(${expression})`)) return;
    await sleep(30);
  }
  const state = await evaluate(win, `({
    text: document.body?.innerText?.slice(0, 800) || "",
    dialogs: Array.from(document.querySelectorAll("dialog[open]")).map(item => item.className),
    view: document.querySelector("[data-view-transition]")?.className || "",
  })`);
  throw new Error(`${message}: ${JSON.stringify(state)}`);
}

async function setTheme(win, desired) {
  for (let index = 0; index < 3; index++) {
    const current = await evaluate(win, "document.documentElement.dataset.theme");
    if (current === desired) return;
    await evaluate(win, 'document.querySelector(\'[aria-label="切换主题"]\').click()');
    await sleep(80);
  }
  assert.equal(await evaluate(win, "document.documentElement.dataset.theme"), desired);
}

async function openAssistant(win) {
  const current = await evaluate(win, "Boolean(document.querySelector('.pa-page'))");
  if (!current) {
    await evaluate(win, "document.querySelector('.pa-sidebar-identity')?.click()");
  }
  await waitFor(win,
    'document.querySelector(".pa-page") && document.querySelectorAll(".pa-tab").length === 4 && document.querySelector(".pa-tabs")?.getAttribute("data-indicator-visible") === "true"',
    "无法进入我的 Bot 页签");
}

async function commandPalettePass(win, theme, { full = true } = {}) {
  await openAssistant(win);
  await evaluate(win, `(() => {
    const trigger = document.querySelector(".titlebar-cmdk");
    trigger.focus();
    trigger.click();
  })()`);
  await waitFor(win, 'document.querySelector(".cmdk-dialog[open] .cmdk-search-input") === document.activeElement',
    `${theme} 命令中枢打开后搜索框未聚焦`);

  const focusState = await evaluate(win, `(() => {
    const input = document.querySelector(".cmdk-search-input");
    const dialog = document.querySelector(".cmdk-dialog");
    const row = document.querySelector(".cmdk-search-row");
    const snapshot = () => {
      const read = element => {
        const rect = element.getBoundingClientRect();
        return [rect.x, rect.y, rect.width, rect.height];
      };
      return { input: read(input), row: read(row), dialog: read(dialog) };
    };
    const focused = snapshot();
    const style = getComputedStyle(input);
    const firstItem = document.querySelector(".cmdk-item");
    input.blur();
    firstItem?.focus();
    const onItem = snapshot();
    input.focus();
    const refocused = snapshot();
    const same = (left, right) => left.every((value, index) => Math.abs(value - right[index]) < 0.01);
    return {
      outlineStyle: style.outlineStyle,
      outlineWidth: parseFloat(style.outlineWidth),
      borderWidth: [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth]
        .map(value => parseFloat(value)),
      boxShadow: style.boxShadow,
      caretColor: style.caretColor,
      stable: same(focused.input, onItem.input) && same(onItem.input, refocused.input)
        && same(focused.row, onItem.row) && same(onItem.row, refocused.row)
        && same(focused.dialog, onItem.dialog) && same(onItem.dialog, refocused.dialog),
    };
  })()`);
  assert.ok(focusState.outlineStyle === "none" || focusState.outlineWidth === 0,
    `${theme} 命令搜索仍显示外框：${JSON.stringify(focusState)}`);
  assert.ok(focusState.borderWidth.every(value => value === 0), `${theme} 命令搜索出现独立边框`);
  assert.equal(focusState.boxShadow, "none", `${theme} 命令搜索出现阴影`);
  assert.ok(!["rgba(0, 0, 0, 0)", "transparent"].includes(focusState.caretColor),
    `${theme} 命令搜索缺少可见文字光标`);
  assert.equal(focusState.stable, true, `${theme} 命令搜索聚焦造成布局变化`);

  const beforeIndex = await evaluate(win, `Array.from(document.querySelectorAll(".cmdk-item")).indexOf(document.querySelector(".cmdk-item.is-selected"))`);
  await evaluate(win, `(() => {
    const input = document.querySelector(".cmdk-search-input");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", bubbles: true, cancelable: true }));
  })()`);
  await waitFor(win,
    `Array.from(document.querySelectorAll(".cmdk-item")).indexOf(document.querySelector(".cmdk-item.is-selected")) !== ${beforeIndex}`,
    `${theme} 命令搜索方向键未移动选中项`);

  await evaluate(win, `(() => {
    const input = document.querySelector(".cmdk-search-input");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, "任务中心");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await waitFor(win, 'document.querySelector(".cmdk-item.is-selected")',
    `${theme} 命令搜索没有选中结果`);
  const selection = await evaluate(win, `(() => {
    const selected = document.querySelector(".cmdk-item.is-selected");
    const probe = document.createElement("div");
    probe.style.background = "var(--bg-hover)";
    document.body.appendChild(probe);
    const expected = getComputedStyle(probe).backgroundColor;
    probe.remove();
    const style = getComputedStyle(selected);
    return {
      background: style.backgroundColor,
      expected,
      shadow: style.boxShadow,
      label: selected.textContent,
    };
  })()`);
  assert.equal(selection.background, selection.expected, `${theme} 选中结果未使用柔和背景`);
  assert.equal(selection.shadow, "none", `${theme} 选中结果出现额外阴影`);

  const imeStayedOpen = await evaluate(win, `(() => {
    const input = document.querySelector(".cmdk-search-input");
    const event = new KeyboardEvent("keydown", {
      key: "Enter", code: "Enter", keyCode: 229, which: 229,
      bubbles: true, cancelable: true, isComposing: true,
    });
    input.dispatchEvent(event);
    return document.querySelector(".cmdk-dialog[open]") !== null;
  })()`);
  assert.equal(imeStayedOpen, true, `${theme} IME 组合输入时 Enter 误执行命令`);

  if (!full) {
    const bounds = await evaluate(win, `(() => {
      const dialog = document.querySelector(".cmdk-dialog");
      const rect = dialog.getBoundingClientRect();
      return { left: rect.left, right: rect.right, width: rect.width, viewport: innerWidth };
    })()`);
    assert.ok(bounds.left >= 0 && bounds.right <= bounds.viewport + 1,
      `${theme} 命令中枢超出窄窗视口：${JSON.stringify(bounds)}`);
    await evaluate(win, `document.querySelector(".cmdk-dialog").dispatchEvent(
      new Event("cancel", { bubbles: true, cancelable: true })
    )`);
    await waitFor(win, '!document.querySelector(".cmdk-dialog[open]")', `${theme} 无法关闭命令中枢`);
    return;
  }

  await evaluate(win, `document.querySelector(".cmdk-search-input").dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true })
  )`);
  await waitFor(win,
    '!document.querySelector(".cmdk-dialog[open]") && document.querySelector(".task-main-view")',
    `${theme} Enter 未执行命令`);
  await waitFor(win,
    'document.activeElement === document.querySelector(".titlebar-cmdk")',
    `${theme} Enter 执行后未恢复入口焦点`);

  await evaluate(win, `(() => {
    const trigger = document.querySelector(".titlebar-cmdk");
    trigger.focus();
    trigger.click();
  })()`);
  await waitFor(win, 'document.querySelector(".cmdk-dialog[open]")', `${theme} 命令中枢未能再次打开`);
  await win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
  await win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
  await waitFor(win, '!document.querySelector(".cmdk-dialog[open]")', `${theme} Escape 未关闭命令中枢`);
  await waitFor(win,
    'document.activeElement === document.querySelector(".titlebar-cmdk")',
    `${theme} Escape 后未恢复入口焦点`);
}

async function assertIndicatorAligned(win, context) {
  const state = await evaluate(win, `(() => {
    const tabs = document.querySelector(".pa-tabs.crea-sliding-tabs");
    const active = tabs?.querySelector('.pa-tab[aria-selected="true"]');
    if (!tabs || !active) return null;
    const left = parseFloat(tabs.style.getPropertyValue("--indicator-x"));
    const width = parseFloat(tabs.style.getPropertyValue("--indicator-w"));
    return {
      left,
      width,
      expectedLeft: active.offsetLeft,
      expectedWidth: active.offsetWidth,
      ready: tabs.getAttribute("data-indicator-ready"),
      active: active.textContent.trim(),
    };
  })()`);
  assert.ok(state, `${context} 缺少 Bot 页签指示器`);
  assert.equal(state.ready, "true", `${context} 指示器尚未就绪`);
  assert.ok(Math.abs(state.left - state.expectedLeft) <= 1,
    `${context} 指示器横向位置偏移：${JSON.stringify(state)}`);
  assert.ok(Math.abs(state.width - state.expectedWidth) <= 1,
    `${context} 指示器宽度偏移：${JSON.stringify(state)}`);
  return state;
}

async function botTabsPass(win, theme, apiCounter) {
  await openAssistant(win);
  await sleep(350);
  const geometry = await evaluate(win, `(() => {
    const tabs = document.querySelector(".pa-tabs.crea-sliding-tabs");
    const buttons = Array.from(tabs.querySelectorAll(".pa-tab"));
    const selected = tabs.querySelector('.pa-tab[aria-selected="true"]');
    const before = getComputedStyle(tabs, "::before");
    const selectedStyle = getComputedStyle(selected);
    const scroll = document.querySelector(".pa-page-scroll");
    const rect = scroll.getBoundingClientRect();
    return {
      fontWeights: buttons.map(button => getComputedStyle(button).fontWeight),
      selectedShadow: selectedStyle.boxShadow,
      selectedBorderBottom: selectedStyle.borderBottomStyle,
      indicatorShadow: before.boxShadow,
      indicatorBorder: before.borderTopStyle,
      scrollbarGutter: getComputedStyle(scroll).scrollbarGutter,
      outer: [rect.x, rect.y, rect.width, rect.height],
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth,
    };
  })()`);
  assert.ok(geometry.fontWeights.every(value => value === "500"),
    `${theme} Bot 页签选中字重发生变化：${geometry.fontWeights}`);
  assert.equal(geometry.selectedShadow, "none", `${theme} Bot 页签残留选中阴影`);
  assert.ok(geometry.selectedBorderBottom === "none" || geometry.selectedBorderBottom === "",
    `${theme} Bot 页签残留旧选中下划线`);
  assert.equal(geometry.indicatorShadow, "none", `${theme} Bot 滑动底板残留阴影`);
  assert.ok(geometry.indicatorBorder === "none" || geometry.indicatorBorder === "",
    `${theme} Bot 滑动底板残留边框`);
  assert.match(geometry.scrollbarGutter, /stable|both-edges/u, `${theme} 内容滚动条未保留稳定槽位`);
  assert.ok(geometry.scrollWidth <= geometry.innerWidth + 1, `${theme} Bot 页面出现横向溢出`);

  const pressPoint = await evaluate(win, `(() => {
    const button = document.querySelector(".pa-tab");
    const rect = button.getBoundingClientRect();
    return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
  })()`);
  const zoom = win.webContents.getZoomFactor();
  pressPoint.x = Math.round(pressPoint.x * zoom);
  pressPoint.y = Math.round(pressPoint.y * zoom);
  win.webContents.sendInputEvent({ type: "mouseMove", x: pressPoint.x, y: pressPoint.y });
  win.webContents.sendInputEvent({ type: "mouseDown", x: pressPoint.x, y: pressPoint.y, button: "left", clickCount: 1 });
  await sleep(30);
  const pressed = await evaluate(win, `(() => {
    const button = document.querySelector(".pa-tab");
    const style = getComputedStyle(button);
    return { active: button.matches(":active"), transform: style.transform, scale: style.scale };
  })()`);
  win.webContents.sendInputEvent({ type: "mouseUp", x: pressPoint.x, y: pressPoint.y, button: "left", clickCount: 1 });
  assert.equal(pressed.active, true, `${theme} 未捕获到 Bot 页签真实按压态`);
  assert.equal(pressed.transform, "none", `${theme} Bot 页签按压仍发生缩放`);
  assert.equal(pressed.scale, "none", `${theme} Bot 页签按压仍使用 scale`);

  await sleep(350);
  await assertIndicatorAligned(win, `${theme} 连续切换前`);
  // 逐帧验证远距离切换，不能只检查动画结束后的几何：
  // 弹簧曲线越界会在中间帧生成横向滚动条，使整条导航栏闪动。
  const barFrames = await evaluate(win, `(async () => {
    const bar = document.querySelector(".pa-tabs");
    const buttons = [...bar.querySelectorAll(".pa-tab")];
    buttons[0].click();
    await new Promise(resolve => setTimeout(resolve, 350));
    const baseHeight = bar.getBoundingClientRect().height;
    const baseOverflow = bar.scrollWidth - bar.clientWidth;
    let maxHeightDelta = 0;
    let maxExtraOverflow = 0;
    let frames = 0;
    for (const index of [3, 0, 3, 1, 3, 0]) {
      buttons[index].click();
      const end = performance.now() + 300;
      while (performance.now() < end) {
        await new Promise(requestAnimationFrame);
        frames++;
        maxHeightDelta = Math.max(maxHeightDelta, Math.abs(bar.getBoundingClientRect().height - baseHeight));
        maxExtraOverflow = Math.max(maxExtraOverflow, bar.scrollWidth - bar.clientWidth - baseOverflow);
      }
    }
    return { frames, maxHeightDelta, maxExtraOverflow };
  })()`);
  assert.ok(barFrames.frames > 20, `${theme} 页签动画逐帧采样不足`);
  assert.ok(barFrames.maxHeightDelta < 0.5 && barFrames.maxExtraOverflow <= 1,
    `${theme} 页签栏动画中发生高度跳变或临时溢出：${JSON.stringify(barFrames)}`);
  console.log(`${theme} 页签栏逐帧验证：${JSON.stringify(barFrames)}`);

  const requestsBefore = apiCounter.assistantGets;
  const order = ["话题与底座", "记忆", "跟进与提醒", "活动与待确认"];
  for (let index = 0; index < 32; index++) {
    const label = order[index % order.length];
    await evaluate(win, `Array.from(document.querySelectorAll(".pa-tab"))
      .find(button => button.textContent.includes(${JSON.stringify(label)}))?.click()`);
    await sleep(18);
    const state = await assertIndicatorAligned(win, `${theme} 快速第 ${index + 1} 次切换`);
    assert.ok(state.active.includes(label), `${theme} 页签未切到 ${label}`);
    const stable = await evaluate(win, `(() => {
      const scroll = document.querySelector(".pa-page-scroll");
      const rect = scroll.getBoundingClientRect();
      return Boolean(document.querySelector(".pa-section"))
        && !document.body.innerText.includes("正在加载个人助手数据")
        && getComputedStyle(document.querySelector(".pa-section")).animationName === "none"
        && Math.abs(rect.width - ${geometry.outer[2]}) < 0.5
        && Math.abs(rect.height - ${geometry.outer[3]}) < 0.5;
    })()`);
    assert.equal(stable, true, `${theme} 第 ${index + 1} 次切换清空内容或改变容器`);
  }
  await sleep(400);
  if (requestsBefore >= 0) {
    assert.equal(apiCounter.assistantGets, requestsBefore,
      `${theme} 快速切换 Bot 页签触发了整页数据重载`);
  }
}

async function createDrafts(runtime, prefix, count) {
  await Promise.all(Array.from({ length: count }, (_, index) => fetch(`${runtime.config.baseUrl}/assistant/drafts`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${runtime.config.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      draftKind: "watch",
      title: `${prefix}-${index + 1}`,
      summary: "",
      payload: {},
      idempotencyKey: `workbench-v3-${prefix}-${index + 1}`,
    }),
  }).then(async response => {
    assert.equal(response.ok, true, `创建待确认草案失败：${response.status} ${await response.text()}`);
  })));
}

async function dynamicBadgePass(win, runtime) {
  await openAssistant(win);
  await evaluate(win, `Array.from(document.querySelectorAll(".pa-tab"))
    .find(button => button.textContent.includes("活动与待确认"))?.click()`);
  await waitFor(win,
    'document.querySelector(\'.pa-tab[aria-selected="true"]\')?.textContent.includes("活动与待确认")',
    "无法选中活动与待确认页签");
  await sleep(300);
  const widthBefore = (await assertIndicatorAligned(win, "动态角标前")).width;

  await createDrafts(runtime, "grow", 9);
  await waitFor(win, 'document.querySelector(".pa-tab-badge")?.textContent.includes("(9)")',
    "SSE 刷新后未显示 9 个待确认草案", 400);
  await sleep(300);
  const widthAfter = (await assertIndicatorAligned(win, "角标 0→9 后")).width;
  assert.ok(widthAfter > widthBefore,
    `待确认角标出现后指示器宽度未跟随：${widthBefore} → ${widthAfter}`);

  await createDrafts(runtime, "digit", 1);
  await waitFor(win, 'document.querySelector(".pa-tab-badge")?.textContent.includes("(10)")',
    "SSE 刷新后未显示 10 个待确认草案", 400);
  await sleep(300);
  const widthTen = (await assertIndicatorAligned(win, "角标 9→10 后")).width;
  assert.ok(widthTen > widthAfter,
    `位数变化后指示器宽度未跟随：${widthAfter} → ${widthTen}`);

  await evaluate(win, `Array.from(document.querySelectorAll(".pa-tab"))
    .find(button => button.textContent.includes("话题与底座"))?.click()`);
  await sleep(200);
  const dirtyValue = "切页前未保存的话题草稿";
  await evaluate(win, `(() => {
    const input = document.querySelector(".pa-section .pa-input.pa-grow");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, ${JSON.stringify(dirtyValue)});
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await waitFor(win, `document.querySelector(".pa-section .pa-input.pa-grow")?.value === ${JSON.stringify(dirtyValue)}`,
    "未能写入 Bot 话题草稿");
  await evaluate(win, `Array.from(document.querySelectorAll(".pa-tab"))
    .find(button => button.textContent.includes("记忆"))?.click()`);
  await waitFor(win, 'document.querySelector(".confirm-dialog[open]")', "Bot 草稿离开确认未出现");
  const protectedState = await evaluate(win, `({
    selected: document.querySelector('.pa-tab[aria-selected="true"]')?.textContent || "",
    value: document.querySelector(".pa-section .pa-input.pa-grow")?.value || "",
  })`);
  assert.match(protectedState.selected, /话题与底座/u, "取消离开时应保留原页签");
  assert.equal(protectedState.value, dirtyValue, "离开确认期间话题草稿被清空");
  await evaluate(win, 'document.querySelector(".confirm-dialog-actions .btn-subtle")?.click()');
  await waitFor(win, '!document.querySelector(".confirm-dialog[open]")', "Bot 草稿确认未取消");
  await evaluate(win, `(() => {
    const input = document.querySelector(".pa-section .pa-input.pa-grow");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, "");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
}

async function narrowAndZoomPass(win) {
  win.setContentSize(860, 640);
  win.webContents.setZoomFactor(1.25);
  await sleep(250);
  await openAssistant(win);
  await botTabsPass(win, "窄窗 125% 缩放", { assistantGets: -1 });
  await commandPalettePass(win, "窄窗 125% 缩放", { full: false });
  win.webContents.setZoomFactor(1);
  win.setContentSize(1280, 800);
}

async function reducedMotionPass(win) {
  await openAssistant(win);
  await win.webContents.debugger.attach();
  await win.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  try {
    await evaluate(win, 'document.documentElement.dataset.reducedMotion = "on"');
    await sleep(80);
    const motion = await evaluate(win, `(() => {
      const tabs = document.querySelector(".pa-tabs.crea-sliding-tabs");
      const selected = document.querySelector('.pa-tab[aria-selected="true"]');
      const indicator = getComputedStyle(tabs, "::before");
      const button = getComputedStyle(selected);
      return {
        indicatorDuration: indicator.transitionDuration,
        buttonDuration: button.transitionDuration,
        buttonTransform: button.transform,
      };
    })()`);
    for (const value of motion.indicatorDuration.split(",")) {
      assert.ok(Number.parseFloat(value) <= 0.001, `系统减少动效后 Bot 指示器仍有过渡：${motion.indicatorDuration}`);
    }
    for (const value of motion.buttonDuration.split(",")) {
      assert.ok(Number.parseFloat(value) <= 0.001, `应用减少动效后 Bot 页签仍有过渡：${motion.buttonDuration}`);
    }
    assert.equal(motion.buttonTransform, "none", "减少动效后 Bot 页签仍存在缩放变换");
  } finally {
    await evaluate(win, 'delete document.documentElement.dataset.reducedMotion');
    await win.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", { features: [] });
    win.webContents.debugger.detach();
  }
}

let runtime;
let win;
const apiCounter = { assistantGets: 0 };
const fixtures = deferredRuntimeFixtures();

void app.whenReady().then(async () => {
  seed();
  runtime = await startRuntime({
    host: createKeychain(),
    home,
    externalHarnesses: [],
    islandBridgePath: null,
    modelsDevCatalog: fixtures.modelsDevCatalog,
    exchangeRateService: fixtures.exchangeRateService,
  });
  ipcMain.handle("creaone:runtime", () => runtime.config);
  ipcMain.handle("creaone:window-theme", () => undefined);
  ipcMain.handle("creaone:update-state", () => null);
  ipcMain.handle("creaone:workbench-window-state", () => null);
  ipcMain.handle("creaone:update-check-result", () => null);
  ipcMain.handle("creaone:update-rollback", () => null);
  ipcMain.handle("creaone:platform", () => ({ platform: process.platform, version: app.getVersion() }));
  ipcMain.handle("creaone:update-workbench-ready", () => false);
  for (const key of ["approval-notifications", "task-notifications", "notification-status"]) {
    ipcMain.handle(`creaone:${key}`, () => ({ enabled: false }));
  }

  win = new BrowserWindow({
    // Windows 隐藏窗口会降低动画与截图帧调度稳定性；验收窗口在 Windows 上保持可见。
    show: process.platform === "win32",
    width: 1280,
    height: 800,
    useContentSize: true,
    webPreferences: {
      preload: resolve("electron/dist/electron/preload.cjs"),
      backgroundThrottling: false,
      contextIsolation: true,
      sandbox: true,
      partition: "creaone-workbench-v3-verify",
    },
  });
  win.webContents.session.webRequest.onBeforeRequest(
    { urls: ["http://127.0.0.1/*"] },
    (details, callback) => {
      if (details.method === "GET" && new URL(details.url).pathname.startsWith("/api/v1/assistant/")) {
        apiCounter.assistantGets += 1;
      }
      callback({});
    },
  );
  await win.loadFile(resolve("renderer/dist/index.html"));
  await waitFor(win, 'document.querySelector(".titlebar-cmdk") && document.querySelector(".pa-sidebar-identity")',
    "工作台未完成加载");

  await setTheme(win, "light");
  await openAssistant(win);
  await sleep(500);
  await waitForAnimationFrames(win, 3);
  await win.webContents.capturePage().then(image => image.toPNG())
    .then(buffer => writeFileSync(screenshot("light"), buffer));
  await commandPalettePass(win, "浅色", { full: true });
  await botTabsPass(win, "浅色", apiCounter);
  await dynamicBadgePass(win, runtime);

  await setTheme(win, "dark");
  await openAssistant(win);
  await sleep(200);
  await evaluate(win, `(() => {
    const trigger = document.querySelector(".titlebar-cmdk");
    trigger.focus();
    trigger.click();
  })()`);
  await waitFor(win, 'document.querySelector(".cmdk-dialog[open]")', "深色命令中枢未打开");
  await evaluate(win, `(() => {
    const input = document.querySelector(".cmdk-search-input");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, "任务");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await waitFor(win, 'document.querySelector(".cmdk-item.is-selected")', "深色命令搜索结果未出现");
  await sleep(260);
  await waitForAnimationFrames(win, 3);
  await win.webContents.capturePage().then(image => image.toPNG())
    .then(buffer => writeFileSync(screenshot("dark-command"), buffer));
  await evaluate(win, `document.querySelector(".cmdk-dialog").dispatchEvent(
    new Event("cancel", { bubbles: true, cancelable: true })
  )`);
  await waitFor(win, '!document.querySelector(".cmdk-dialog[open]")', "深色命令中枢未关闭");
  await commandPalettePass(win, "深色", { full: true });
  await botTabsPass(win, "深色", apiCounter);

  await setTheme(win, "light");
  await narrowAndZoomPass(win);
  await reducedMotionPass(win);

  assert.deepEqual(fixtures.counts(), { catalogCalls: 1, exchangeCalls: 1 },
    "普通 UI 回归应只使用固定的模型目录与汇率 fixture");
  console.log(JSON.stringify({
    ok: true,
    themes: ["light", "dark"],
    botRapidSwitchesPerTheme: 32,
    badgeTransitions: ["0→9", "9→10"],
    narrowWindowZoom: "860x640 @ 125%",
    screenshotsCaptured: 2,
    fixtureRequests: fixtures.counts(),
  }, null, 2));
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  try {
    if (win && !win.isDestroyed()) {
      const closed = new Promise(resolveClosed => win.once("closed", resolveClosed));
      win.destroy();
      await Promise.race([closed, sleep(3_000)]);
    }
  } catch (error) {
    console.error("销毁 Electron 验证窗口失败", error);
    process.exitCode = 1;
  }
  try {
    await runtime?.close();
  } catch (error) {
    console.error("关闭验证 Runtime 失败", error);
    process.exitCode = 1;
  }
  if (ownsHome) {
    try {
      removeTestRunTempRoot(home);
    } catch (error) {
      console.error("清理验证临时目录失败", error);
      process.exitCode = 1;
    }
  }
  app.exit(process.exitCode ?? 0);
});
