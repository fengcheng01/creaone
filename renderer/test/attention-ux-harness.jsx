import { composerTextStore } from "../src/stores/composerDrafts";
import React, { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { useAnimatedPresence } from "../src/hooks/useAnimatedPresence";
import { WorkbenchProvider, useWorkbench } from "../src/stores/workbench";
import { TaskCenter, TaskCenterMainView } from "../src/components/TaskCenter";
import { TitleBar } from "../src/components/TitleBar";
import { DeliverableProvider } from "../src/components/Deliverable";
import { Sidebar } from "../src/components/Sidebar";
import { ChatStage } from "../src/components/ChatStage";
import { SettingsModal } from "../src/components/SettingsModal";
import { RightPanel } from "../src/components/RightPanel";
import { SessionStatsReadout } from "../src/components/chat/ChatMessageCards";
import { clearLocalStreamRate, setSessionTelemetry } from "../src/stores/streamRate";
import { AppDialogHost } from "../src/components/AppDialogHost";

let workbench = null;

function Shell() {
  workbench = useWorkbench();
  return (
    <div className="app-shell">
      <TitleBar leftCollapsed={false} onToggleLeft={() => {}} />
      {workbench.mainView === "studio" ? (
        <div data-testid="dag-studio-probe">DAG Studio 已打开</div>
      ) : workbench.mainView === "tasks" ? (
        <div className="workspace-layout">
          <Sidebar />
          <TaskCenterMainView />
        </div>
      ) : (
        <div className="workspace-layout">
          <Sidebar />
          <DeliverableProvider>
            <ChatStage />
            <RightPanel />
          </DeliverableProvider>
        </div>
      )}
      {workbench.settingsOpen && <SettingsModal />}
      <AppDialogHost />
    </div>
  );
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(predicate, description, timeoutMs = 10000) {
  const end = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= end) throw new Error(`等待超时：${description}`);
    await sleep(25);
  }
}

const all = selector => Array.from(document.querySelectorAll(selector));
const find = selector => document.querySelector(selector);
const buttonsByText = text => all("button").filter(button => button.textContent.includes(text) && button.offsetParent !== null);

async function clickWhenEnabled(getButton, description) {
  await waitFor(() => {
    const button = getButton();
    return Boolean(button && !button.disabled);
  }, description);
  getButton().click();
}

window.runAttentionUxScenarios = async () => {
  const checks = [];
  const check = (condition, label) => {
    if (!condition) throw new Error(`断言失败：${label}`);
    checks.push(label);
  };
  window.creaoneHost = {
    getRuntimeConfig: async () => ({ baseUrl: "http://creaone-ux-mock.test/api/v1", token: "" }),
    getPlatformInfo: async () => ({ platform: "darwin", version: "test" }),
  };
  localStorage.clear();
  localStorage.setItem("creaone.panelOpen", "true");

  const root = createRoot(document.getElementById("root"));
  root.render(<WorkbenchProvider><TaskCenter><Shell /></TaskCenter></WorkbenchProvider>);

  await waitFor(() => window.__uxControl?.ready && workbench?.activeSession?.id === "s-a", "初始进入会话 A");
  await waitFor(() => workbench.approvalLoadState === "ready" && !workbench.loadingSessionData, "会话 A 审批就绪");

  // 问题 2：普通待审批时，草稿保留，发送、排队与引导行为一致暂停。
  check(all(".approval-dock-wrap .approval-card").length === 1, "底部只有单一停靠审批卡");
  const primaryTabs = all(".right-tabs > .right-tab");
  const activeTab = primaryTabs.find(tab => tab.getAttribute("aria-pressed") === "true");
  const moreTrigger = find(".right-more-trigger");
  check(Boolean(activeTab && moreTrigger && primaryTabs.length >= 2), "工作面板包含主标签和嵌套的“更多”");
  primaryTabs[0].focus();
  primaryTabs[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
  check(document.activeElement === moreTrigger, "主标签首项反向循环可定位包装层内的“更多”");
  moreTrigger.focus();
  moreTrigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
  check(document.activeElement === primaryTabs[0], "“更多”正向循环回到首个主标签");
  primaryTabs.at(-1).focus();
  primaryTabs.at(-1).dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
  check(document.activeElement === moreTrigger, "主标签末项正向循环定位嵌套的“更多”");
  check(activeTab.getAttribute("aria-pressed") === "true", "只移动焦点不自动切换面板");
  moreTrigger.click();
  await waitFor(() => find(".right-tools-menu .right-tab"), "“更多”菜单展开");
  await waitFor(() => document.activeElement === find(".right-tools-menu .right-tab"),
    "“更多”菜单完成首次聚焦");
  moreTrigger.focus();
  moreTrigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
  check(document.activeElement === primaryTabs[0], "“更多”展开菜单项不混入主标签循环");

  await waitFor(() => !find(".right-tools-menu"), "“更多”菜单可关闭");
  check(find(".overview-hero h3")?.textContent === "待审批", "概览状态匹配审批卡");
  const approvalJump = all(".session-overview-page button")
    .find(button => button.textContent.includes("查看待审批操作"));
  check(Boolean(approvalJump), "会话概览提供审批定位入口");
  workbench.setSourceTask({ sessionId: "s-a", path: "notes.txt", turnId: "turn-a1", callId: "call-a1" });
  await waitFor(() => find(".source-task") && !find(".approval-card-dock"), "来源任务隐藏审批停靠区");
  approvalJump.click();
  await waitFor(() => !find(".source-task") && document.activeElement === find(".approval-card-dock"), "返回对话并聚焦审批卡");
  check(document.activeElement === find(".approval-card-dock"), "概览跳到唯一审批卡，不聚焦授权按钮");
  check(!window.__uxControl.state.approvalPosts.length, "定位操作不提交审批");
  const composer = find(".composer-input");
  composer.focus();
  const setDraft = value => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(composer, value);
    composer.dispatchEvent(new Event("input", { bubbles: true }));
  };
  setDraft("这是尚未提交的草稿");
  await sleep(50);
  check(composer.value === "这是尚未提交的草稿", "草稿已写入输入框");
  check(find(".send-btn").disabled, "普通待审批时发送按钮禁用");
  composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await sleep(80);
  check(composer.value === "这是尚未提交的草稿", "按 Enter 后草稿未被发送或清空");
  check(window.__uxControl.state.messagePosts.length === 0, "普通待审批时没有发送请求到后端");
  const directSend = await workbench.sendMessage("直接调用 sendMessage 草稿");
  check(directSend === false && window.__uxControl.state.messagePosts.length === 0, "Store sendMessage 也拒绝绕过待审批");
  setDraft("");
  await sleep(50);

  // 问题 1：提交与后续查询均失败时进入核对态，暂停其他审批、发送，恢复后核对成功且不自动重交。
  window.__uxControl.set({ failApprovalSubmit: true, failApprovalsGet: true });
  const firstAllow = all(".approval-dock-wrap button.btn-accent")[0];
  firstAllow.click();
  await waitFor(() => find(".approval-dock-sync") && find(".send-btn")?.disabled, "审批提交结果未知后立即进入核对状态");
  check(Boolean(find(".approval-sync-retry")) && find(".approval-sync-retry").textContent.includes("重新检查"), "底部出现重新检查入口");
  check(all(".approval-dock-wrap .approval-card").length === 0, "核对期间不再展示可提交的审批卡");
  find(".approval-sync-retry").click();
  await sleep(50);
  check(window.__uxControl.state.approvalPosts.length === 1, "重复点击或重拉不会自动重交审批");
  await waitFor(() => find(".approval-dock-sync")?.textContent.includes("暂时无法确认服务端待确认列表"), "持续 500 后核对横幅明确说明已暂停审批与发送", 15000);
  check(find(".send-btn").disabled, "核对失败态下发送按钮仍禁用");
  const staleApprovalEntry = () => all(".session-overview-page button")
    .find(button => button.textContent.includes("查看待审批操作"));
  const overviewRecheck = () => all(".session-overview-page button")
    .find(button => button.textContent.includes("重新核对审批状态"));
  check(find(".overview-hero h3")?.textContent.includes("状态未同步") &&
    !staleApprovalEntry() && Boolean(overviewRecheck()),
  "核对失败隐藏旧审批入口，并引导重新核对");
  setDraft("核对期间的草稿");
  await sleep(30);
  check(composer.value === "核对期间的草稿", "核对失败态下输入内容保留为草稿");
  window.__uxControl.set({ failApprovalSubmit: false, failApprovalsGet: false });
  await clickWhenEnabled(overviewRecheck, "恢复后可点击概览中的重新核对");
  await waitFor(() => workbench.approvalLoadState === "ready" && find(".approval-dock-wrap .approval-card"), "核对成功后回到可确认状态", 10000);
  check(all(".approval-dock-wrap .approval-card").length === 1, "服务端仍在挂起的审批重新出现在停靠区");
  check(window.__uxControl.state.approvalPosts.length === 1, "恢复核对后未自动重交原审批");
  check(composer.value === "核对期间的草稿", "审批核对恢复后草稿仍保留");
  setDraft("");

  // 问题 3：活动接口失败标为未同步时，原会话与置顶会话完整保留在下方普通列表。
  await waitFor(() => all(".attention-item").length >= 3, "侧栏待确认分组展示多个会话");
  const hiddenDuringSync = all(".session-title").map(node => node.textContent);
  check(!hiddenDuringSync.includes("导出渠道周报") && !hiddenDuringSync.includes("修复搜索结果乱序"), "同步正常时待确认会话与普通列表去重");
  window.__uxControl.set({ failActivity: true });
  window.dispatchEvent(new Event("focus"));
  await waitFor(() => find(".attention-stale"), "侧栏待确认显示未同步");
  await waitFor(() => {
    const titles = all(".session-title").map(node => node.textContent);
    return titles.includes("导出渠道周报") && titles.includes("修复搜索结果乱序") && titles.includes("整理 README");
  }, "未同步时原会话恢复到下方普通列表");
  check(document.body.textContent.includes("置顶"), "置顶区未因未同步而消失");

  // 问题 5：同会话多个审批目标时展开列表并选择 DAG 人工节点，而不是总是第一项。
  window.__uxControl.set({ failActivity: false });
  window.dispatchEvent(new Event("focus"));
  await waitFor(() => !find(".attention-stale") && all(".attention-item").length >= 3, "活动接口恢复后待确认列表重新同步");
  await waitFor(() => buttonsByText("共 2 项").length > 0, "侧栏出现多审批目标摘要");
  const multiEntry = all(".attention-row-shell").find(row => row.textContent.includes("导出渠道周报"));
  multiEntry.querySelector(".attention-item").click();
  await sleep(80);
  const targetButtons = all(".attention-target-btn");
  check(targetButtons.length === 2, "点击多目标会话展开具体目标列表");
  targetButtons[1].click();
  await waitFor(() => workbench.mainView === "studio" && workbench.dagStudioTarget?.runId === "dag-run-9", "选择第二个 DAG 目标后打开对应流程画布");
  await waitFor(() => workbench.activeSession?.id === "s-b", "已切换到目标所属会话");
  check(workbench.dagStudioTarget.nodeId === "node-review", "打开的是指定 DAG 节点而非第一项普通审批");
  await workbench.selectSession("s-a");
  workbench.setMainView("chat");
  await waitFor(() => workbench.mainView === "chat" && workbench.activeSession?.id === "s-a" && !workbench.loadingSessionData, "切回会话 A 准备测试返回入口");

  // 问题 4：A -> B -> 返回 A 后不再出现「返回 B」。
  window.__uxControl.set({ failActivity: false });
  window.dispatchEvent(new Event("focus"));
  await waitFor(() => all(".attention-item").some(el => el.textContent.includes("同步设计变量")), "恢复侧栏待确认列表");
  all(".attention-item").find(el => el.textContent.includes("同步设计变量")).click();
  await waitFor(() => workbench.activeSession?.id === "s-c" && !workbench.loadingSessionData, "从 A 跳到会话 C");
  await waitFor(() => buttonsByText("返回「修复搜索结果乱序」").length === 1, "出现返回 A 入口");
  buttonsByText("返回「修复搜索结果乱序」")[0].click();
  await waitFor(() => workbench.activeSession?.id === "s-a" && !workbench.loadingSessionData, "成功返回会话 A");
  await sleep(150);
  check(buttonsByText("返回「同步设计变量」").length === 0, "返回 A 后不再出现返回 B 的循环按钮");

  // 取消离开确认时恢复来源记录，不残留过期定位，也不循环。
  all(".attention-item").find(el => el.textContent.includes("同步设计变量")).click();
  await waitFor(() => workbench.activeSession?.id === "s-c" && !workbench.loadingSessionData, "再次从 A 到 C");
  await waitFor(() => buttonsByText("返回「修复搜索结果乱序」").length === 1, "再次显示返回 A");
  const fakeStudio = document.createElement("div");
  fakeStudio.className = "studio-root";
  fakeStudio.dataset.unsaved = "true";
  document.body.appendChild(fakeStudio);
  buttonsByText("返回「修复搜索结果乱序」")[0].click();
  await waitFor(() => buttonsByText("继续编辑").length === 1, "弹出离开确认");
  buttonsByText("继续编辑")[0].click();
  fakeStudio.remove();
  await sleep(200);
  check(workbench.activeSession?.id === "s-c", "取消返回后仍停留在当前会话 C");
  check(buttonsByText("返回「修复搜索结果乱序」").length === 1, "取消返回后来源记录正确恢复且仅保留一份");
  buttonsByText("返回「修复搜索结果乱序」")[0].click();
  await waitFor(() => workbench.activeSession?.id === "s-a" && !workbench.loadingSessionData, "取消后再次返回 A 成功");
  await sleep(150);
  check(buttonsByText("返回「同步设计变量」").length === 0, "取消后再次返回也不会循环");

  // 问题 6：隔离 Worktree 证据按钮精确聚焦对应 worktree 组，不选中主工作区变更。
  await waitFor(() => buttonsByText("未并入主目录").length === 2, "本轮证据区按组展示两个隔离 Worktree 入口");
  const secondWorktreeButton = buttonsByText("未并入主目录").find(button => button.textContent.includes("测试实现"));
  check(Boolean(secondWorktreeButton), "找到第二个 Worktree（测试实现）入口");
  secondWorktreeButton.click();
  await waitFor(() => find('[data-diff-group-key="wt:task-wt-2"].is-turn-focused'), "右侧变更面板精确高亮目标 Worktree 组");
  check(find('[data-diff-group-key="wt:task-wt-1"]')?.classList.contains("is-turn-focused") === false, "不选中同轮另一个 Worktree 组");
  check(all('[data-diff-group-key]:not(.worktree-diff-group).is-turn-focused').length === 0, "不选中主工作区普通变更组");
  check(find('[data-diff-group-key="wt:task-wt-2"]')?.textContent.includes("src/other-wt.ts"), "聚焦组内展示隔离 Worktree 文件");

  const mainGroup = find('[data-diff-group-key="snap:turn-a1"]');
  check(!!mainGroup && !mainGroup.querySelector(".diff-file-row"), "其他来源初始收起");
  mainGroup.querySelector(".diff-group-toggle").click();
  await waitFor(() => mainGroup.querySelector(".diff-file-row"), "展开主目录来源");
  check(!mainGroup.querySelector(".diff-file-location"), "列表没有单击撤销入口");
  mainGroup.querySelector(".diff-file-row").click();
  await waitFor(() => mainGroup.querySelector(".diff-file-location button"), "查看单文件差异后才显示撤销");
  mainGroup.querySelector(".diff-file-location button").click();
  await waitFor(() => find("dialog.confirm-dialog[open]"), "文件撤销需要确认");
  const confirmation = find("dialog.confirm-dialog[open]");
  check(confirmation.textContent.includes("src/main.ts") && !confirmation.textContent.includes("src/other-wt.ts"),
    "撤销只列出指定来源路径");
  confirmation.querySelector(".btn-subtle").click();
  await waitFor(() => !find("dialog.confirm-dialog[open]"), "取消撤销保留原变更");
  check(!!mainGroup.querySelector(".diff-file-row.active"), "取消确认不丢失当前差异");

  const probe = document.createElement("div");
  document.body.appendChild(probe);
  const telemetry = createRoot(probe);
  const stats = { ...workbench.sessionStats, rounds: 2, steps: 7, totalTokens: 12000 };
  const staleStats = {
    ...stats,
    tokensPerSec: 198,
    throughput: { phase: "complete", model: { tokensPerSec: 198, estimated: false, phase: "complete" } }
  };
  clearLocalStreamRate("probe");
  telemetry.render(<SessionStatsReadout sessionId="probe" isStreaming fallbackStats={staleStats} harness="creaone-native" contextSummaryText="12K / 128K · 9%" />);
  await waitFor(() => probe.querySelector("[data-testid='telemetry-speed']")?.textContent.includes("等待首字"), "新一轮尚无实时数据时显示等待首字");
  check(!probe.querySelector("[data-testid='telemetry-speed']")?.textContent.includes("198"), "新一轮空窗不显示上一轮速度");
  check(probe.querySelector("[data-testid='session-cost-pill']")?.textContent.includes("计费中"), "新一轮等待态显示短计费提示");
  for (const rate of [131, 158]) {
    setSessionTelemetry("probe", { phase: "decoding", model: { tokensPerSec: rate, estimated: true } }, { force: true });
    await waitFor(() => probe.querySelector("[data-testid='telemetry-speed']")?.textContent.includes(`≈${rate} tok/s`), "实时速度更新");
  }
  setSessionTelemetry("probe", { phase: "tool" }, { force: true });
  await waitFor(() => probe.querySelector("[data-testid='telemetry-speed']")?.textContent.includes("工具执行中"), "工具执行时不显示过期速度");
  telemetry.render(<SessionStatsReadout sessionId="probe" isStreaming={false}
    fallbackStats={{ ...stats, throughput: { model: { tokensPerSec: 198 } } }} harness="creaone-native" contextSummaryText="12K / 128K · 9%" />);
  await waitFor(() => probe.querySelector("[data-testid='telemetry-speed']")?.textContent.includes("198 tok/s"), "结束后显示最终模型速度");
  probe.querySelector("[data-testid='session-cost-pill']").click();
  await waitFor(() => find("[data-testid='telemetry-detail-popover']")?.textContent.includes("12K"), "点击摘要向上展开明细可见累计 Token");
  telemetry.unmount();
  probe.remove();
  clearLocalStreamRate("probe");

  // 动效审查回归：真实工作台下对话页过渡容器不得为 display: contents；进入任务中心时顶栏滑动高亮必须隐藏。
  await waitFor(() => {
    const stage = find(".main-stage[data-view-transition]");
    return stage && getComputedStyle(stage).display !== "contents";
  }, "对话页过渡动画挂在拥有真实渲染盒的 .main-stage 上");
  await waitFor(() => find(".titlebar-view-indicator")?.dataset.visible === "true", "对话视图下顶栏滑动高亮可见");

  // 动效复审 P2 回归：useAnimatedPresence 首帧同步进入 closing、保留原 DOM 节点身份、单次卸载、快速重开取消退场、禁用交互与焦点移出。
  {
    const prevReduced = document.documentElement.dataset.reducedMotion;
    delete document.documentElement.dataset.reducedMotion;
    let mounts = 0;
    let unmounts = 0;
    let itemClicks = 0;
    const ChildMenu = ({ presence }) => {
      useEffect(() => {
        mounts += 1;
        return () => { unmounts += 1; };
      }, []);
      return (
        <div data-testid="presence-probe-menu" {...presence.props}>
          <button
            type="button"
            data-testid="presence-probe-btn"
            onClick={() => { if (presence.state === "open") itemClicks += 1; }}
          >
            菜单项
          </button>
        </div>
      );
    };
    const ProbeHost = ({ open }) => {
      const presence = useAnimatedPresence(open, 115);
      return presence.mounted ? <ChildMenu presence={presence} /> : null;
    };
    const hostEl = document.createElement("div");
    document.body.appendChild(hostEl);
    const probeRoot = createRoot(hostEl);

    probeRoot.render(<ProbeHost open={true} />);
    await waitFor(() => Boolean(hostEl.querySelector("[data-testid='presence-probe-menu']")), "退场探针打开挂载");
    const el1 = hostEl.querySelector("[data-testid='presence-probe-menu']");
    const btn1 = hostEl.querySelector("[data-testid='presence-probe-btn']");
    check(mounts === 1 && unmounts === 0, "退场探针初始仅挂载一次");
    btn1.focus();
    check(document.activeElement === btn1, "退场探针打开时内部按钮可聚焦");

    // 关闭首帧：原 DOM 节点身份不变、未先卸载再重挂载、立即进入 closing + inert + aria-hidden、焦点移出且不可再聚焦。
    probeRoot.render(<ProbeHost open={false} />);
    await sleep(16);
    const elClosing = hostEl.querySelector("[data-testid='presence-probe-menu']");
    check(elClosing === el1, "关闭期间必须保留原 DOM 节点身份，绝不先卸载再重挂载");
    check(mounts === 1 && unmounts === 0, "关闭首帧不得卸载或重挂载内部组件");
    check(elClosing.dataset.state === "closing", "关闭首帧即进入 closing 状态");
    check(elClosing.inert === true && elClosing.getAttribute("aria-hidden") === "true", "退场期间必须附加 inert 与 aria-hidden");
    check(document.activeElement !== btn1, "退场期间焦点必须移出 inert 菜单");
    btn1.focus();
    check(document.activeElement !== btn1, "退场期间 inert 菜单内按钮不得被重新聚焦");
    check(itemClicks === 0, "退场期间未发生误触");

    // 快速重新打开：取消退场定时器，节点身份与挂载计数不变，超过 115ms 后仍保持挂载。
    probeRoot.render(<ProbeHost open={true} />);
    await sleep(40);
    const elReopened = hostEl.querySelector("[data-testid='presence-probe-menu']");
    check(elReopened === el1 && elReopened.dataset.state === "open" && elReopened.inert === false, "快速重开恢复 open 且移除 inert");
    await sleep(150);
    check(hostEl.querySelector("[data-testid='presence-probe-menu']") === el1, "原退场定时器必须已取消，节点未被误卸载");
    check(mounts === 1 && unmounts === 0, "快速重开全程无额外挂载或卸载");

    // 正常关闭：115ms 后仅卸载一次。
    probeRoot.render(<ProbeHost open={false} />);
    await waitFor(() => !hostEl.querySelector("[data-testid='presence-probe-menu']"), "退场完成后卸载", 500);
    check(unmounts === 1, "正常关闭完成后仅卸载一次");

    // 减少动态效果模式：关闭后立即卸载不留 closing 态。
    document.documentElement.dataset.reducedMotion = "on";
    probeRoot.render(<ProbeHost open={true} />);
    await waitFor(() => Boolean(hostEl.querySelector("[data-testid='presence-probe-menu']")), "减弱动效下正常打开");
    probeRoot.render(<ProbeHost open={false} />);
    await sleep(16);
    check(!hostEl.querySelector("[data-testid='presence-probe-menu']"), "减弱动效模式下关闭必须立即卸载");

    probeRoot.unmount();
    hostEl.remove();

    // 先恢复减弱动效设置，再验证真实工作台「+」按钮菜单的退场节点身份与 inert。
    if (prevReduced === undefined) delete document.documentElement.dataset.reducedMotion;
    else document.documentElement.dataset.reducedMotion = prevReduced;

    const plusBtn = find(".composer-plus-btn");
    if (plusBtn) {
      plusBtn.click();
      await waitFor(() => Boolean(find(".composer-plus-popover")), "打开真实工作台 + 菜单");
      const plusEl = find(".composer-plus-popover");
      plusBtn.click();
      await sleep(16);
      const plusClosing = find(".composer-plus-popover");
      check(plusClosing === plusEl, "真实工作台 + 菜单关闭首帧保留同一 DOM 节点");
      check(plusClosing.dataset.state === "closing" && plusClosing.inert === true, "真实工作台 + 菜单退场期禁用交互");
      await waitFor(() => !find(".composer-plus-popover"), "真实工作台 + 菜单退场后卸载", 500);
    }
  }

  // 合并回归：终态异常的忽略/恢复与新侧栏分类摘要必须使用一致口径。
  await waitFor(() => find(".task-open")?.textContent.includes("1 失败"), "任务中心摘要显示终态失败");
  find(".task-open").click();
  await waitFor(() => find(".task-main-view .task-dismiss-action:not(.is-dismissed)"), "进入需处理列表并可忽略终态失败");
  await waitFor(() => {
    const indicator = find(".titlebar-view-indicator");
    return indicator && indicator.dataset.visible === "false" && indicator.classList.contains("is-hidden");
  }, "进入任务中心后顶栏滑动高亮必须隐藏");
  check(!find(".titlebar-view-tab.active"), "进入任务中心后顶栏三个导航 tab 均无 active 态");
  find(".task-main-view .task-dismiss-action:not(.is-dismissed)").click();
  await waitFor(() => !find(".task-open")?.textContent.includes("1 失败"), "忽略后任务中心摘要不再计入该失败");
  check(find(".task-open").textContent.includes("3 待确认"), "忽略终态异常不会减少待确认计数");
  check(find(".task-main-view .task-filter-chip.is-attention .task-filter-count")?.textContent === "3", "任务中心需处理计数与侧栏摘要一致");
  find(".task-main-view .task-filter-chip.is-all").click();
  await waitFor(() => find(".task-main-view .task-dismiss-action.is-dismissed"), "全部任务仍保留被忽略记录");
  check(Boolean(find(".task-main-view .task-dismissed-badge")), "被忽略任务仍可追溯");
  find(".task-main-view .task-dismiss-action.is-dismissed").click();
  await waitFor(() => find(".task-open")?.textContent.includes("1 失败"), "恢复异常后分类摘要重新计入");

  buttonsByText("历史与趋势")[0].click();
  await clickWhenEnabled(() => buttonsByText("复用")[0], "历史任务可复用");
  await waitFor(() => find(".history-reuse textarea")?.value === "完整需求正文", "读取精确轮次原文");
  const currentId = workbench.activeSession.id;
  workbench.clearAllDrafts();
  workbench.setSelectedSkillId("skill-test");
  check(!workbench.fillEmptyDraft(currentId, "覆盖技能"), "保留技能草稿");
  workbench.clearAllDrafts();
  workbench.addAttachments([{ id: "attachment-test", kind: "file", path: "/test.txt", name: "test.txt" }]);
  check(!workbench.fillEmptyDraft(currentId, "覆盖附件"), "保留附件草稿");
  workbench.clearAllDrafts();
  composerTextStore.setQuotes(currentId, [{ id: "quote", text: "引用", truncated: false }]);
  check(!workbench.fillEmptyDraft(currentId, "覆盖引用"), "保留引用草稿");
  workbench.clearAllDrafts();
  check(workbench.fillEmptyDraft("s-a", "已有草稿"), "原会话为空时可以填入");
  check(!workbench.fillEmptyDraft("s-a", "覆盖草稿"), "已有草稿禁止覆盖");
  workbench.clearAllDrafts();
  const posts = window.__uxControl.state.messagePosts.length;
  buttonsByText("填入原会话草稿")[0].click();
  await waitFor(() => workbench.activeSession?.id === "s-a" && find(".composer-input")?.value === "完整需求正文",
    "复用原文回到原会话输入区");
  check(window.__uxControl.state.messagePosts.length === posts, "复用不自动提交");
  let renderError;
  window.addEventListener("error", event => { renderError = event.error || new Error(event.message); });
  workbench.openSettings("preferences");
  await waitFor(() => { if (renderError) throw renderError; return find(".preferences-advanced"); }, "加载高级设置");
  check(!find(".preferences-advanced").open, "诊断与清理默认收起");
  const searchInput = find(".settings-search");
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(searchInput, "清空草稿");
  searchInput.dispatchEvent(new Event("input", { bubbles: true }));
  await clickWhenEnabled(() => find(".settings-search-result"), "从搜索进入草稿清理");
  await waitFor(() => document.activeElement === find(".draft-cleanup"), "定位清理行，不聚焦危险按钮");
  find(".draft-cleanup button").click();
  await clickWhenEnabled(() => buttonsByText("保留草稿")[0], "可取消清空全部草稿");
  check(find(".composer-input").value === "完整需求正文", "取消清理保留草稿");
  root.unmount();
  return { ok: true, checks };
};
