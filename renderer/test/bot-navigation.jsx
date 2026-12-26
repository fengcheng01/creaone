import { createRoot } from "react-dom/client";
import { WorkbenchProvider, useWorkbench } from "../src/stores/workbench";
import { apiClient } from "../src/api/client";
import { BotsPage } from "../src/components/BotsPage";
import { ChatStage } from "../src/components/ChatStage";
import { DeliverableProvider } from "../src/components/Deliverable";
import { Sidebar } from "../src/components/Sidebar";

let state;
function Workbench() {
  state = useWorkbench();
  return <>
    <Sidebar />
    {state.mainView === "bots" ? <BotsPage /> : <DeliverableProvider><ChatStage /></DeliverableProvider>}
  </>;
}

const find = selector => document.querySelector(selector);
const all = selector => Array.from(document.querySelectorAll(selector));
const button = label => all("button").find(item => item.textContent.trim() === label);
function check(ok, message) {
  if (!ok) throw new Error(`${message} (view=${state?.mainView}, session=${state?.activeSession?.id}, ${state?.runtimeError ?? ""})`);
}
async function waitFor(predicate, description) {
  const end = performance.now() + 6000;
  while (!predicate()) {
    check(performance.now() < end, "等待超时：" + description);
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}
async function click(label) {
  await waitFor(() => button(label) && !button(label).disabled, label);
  button(label).click();
}

window.verifyNavigation = async ({ config, a, b, plain, runId, restoreId }) => {
  window.creaoneHost = { getRuntimeConfig: async () => config };
  const root = createRoot(find("#root"));
  const mount = () => root.render(<WorkbenchProvider><Workbench /></WorkbenchProvider>);
  const active = () => state?.activeSession;
  const verify = async (id, bot, kind) => {
    await waitFor(() => state?.mainView === "chat" && active()?.id === id && find(".bot-chat-identity"), id);
    check(active().botId === bot.id && active().botSessionKind === kind &&
      active().botPermissionCap === bot.permissionCap && state.activeWorkspace.id === bot.workspaceId,
    "当前会话、Bot、权限或工作目录错误");
    check(find(".bot-chat-identity strong").textContent === bot.name, "错误的 Bot 身份");
    check(find(".bot-chat-identity").textContent.includes(bot.permissionCap === "read_only" ? "只读保护" : "标准审批"),
      "错误的 Bot 权限");
    if (bot.permissionCap === "read_only") check(find(".perm-trigger-name")?.textContent === "只读保护", "输入框权限错误");
    check(state.sessions.filter(item => item.id === id).length === 1, "会话丢失或重复");
    check(all(".session-title").map(node => node.textContent).join() === plain.title, "普通或置顶列表混入 Bot");
  };
  const selectBot = async bot => {
    await waitFor(() => all(".bots-list .bot-row").length === 2, "Bot 列表");
    all(".bots-list .bot-row").find(row => row.textContent.includes(bot.name)).click();
    await waitFor(() => find(".bot-detail-title h3")?.textContent === bot.name, bot.name);
  };
  const details = async bot => {
    await click("Bot 详情");
    await waitFor(() => find(".bot-detail-title h3")?.textContent === bot.name, "回到绑定 Bot");
  };
  const open = async (label, bot, kind) => {
    const before = active().id;
    await click(label);
    await waitFor(() => active()?.id !== before && state.mainView === "chat", label);
    const session = active();
    await verify(session.id, bot, kind);
    check((await apiClient.getSession(session.id)).botId === bot.id, "未进入后端实际会话");
    return session.id;
  };

  if (restoreId) {
    mount();
    await verify(restoreId, a, "extra");
    check(state.sessions.filter(item => item.botId === a.id && item.botSessionKind === "extra").length === 2,
      "重启后丢失空对话");
    const updatePermission = async permissionCap => {
      const current = (await apiClient.bots()).find(item => item.id === a.id);
      await apiClient.updateBot(a.id, { expectedRevision: current.revision, permissionCap });
      await waitFor(() => active()?.botPermissionCap === permissionCap, "权限变更同步 " + permissionCap);
      await verify(restoreId, { ...a, permissionCap }, "extra");
    };
    await updatePermission("standard");
    await apiClient.sendMessage(restoreId, {
      content: "权限变更前的消息",
      expectedBot: { sessionId: restoreId, botId: a.id, permissionCap: "read_only" },
    }).then(() => check(false, "旧权限请求被接收"),
      error => check(error.message.includes("Bot 会话或权限已变化"), "未核对请求权限 " + error.message));
    await updatePermission("read_only");
    await state.selectWorkspace(plain.workspaceId);
    await waitFor(() => active()?.id === plain.id && !find(".bot-chat-identity"), "项目默认打开普通会话");
    await click("我的 Bot");
    await selectBot(a);
    const original = apiClient.openBotChat.bind(apiClient);
    apiClient.openBotChat = async () => { throw new Error("模拟打开失败"); };
    await click("打开对话");
    await waitFor(() => state.toasts.some(item => item.text === "模拟打开失败"), "失败反馈");
    check(active().id === plain.id && state.mainView === "bots", "失败后误跳普通会话");
    const newChat = apiClient.newBotChat.bind(apiClient);
    apiClient.newBotChat = async () => plain;
    await click("新建 Bot 对话");
    await waitFor(() => state.toasts.some(item => item.text.includes("绑定不一致")), "拒绝未绑定会话");
    check(active().id === plain.id && state.mainView === "bots", "错误绑定被激活");
    apiClient.newBotChat = newChat;
    let release;
    apiClient.openBotChat = () => new Promise(resolve => { release = resolve; });
    await click("打开对话");
    await selectBot(b);
    const newer = await open("新建 Bot 对话", b, "extra");
    release(await original(a.id));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await verify(newer, b, "extra");
    apiClient.openBotChat = original;
    localStorage.setItem("creaone.lastBotSession.v1", JSON.stringify([plain.id, a.id]));
    await state.reconnectRuntime();
    await waitFor(() => !active() && state.mainView === "bots", "拒绝错误的重启绑定");
    await state.selectWorkspace(plain.workspaceId);
    await waitFor(() => active()?.id === plain.id, "手动返回普通项目");
    const createPlain = apiClient.createSession.bind(apiClient);
    let finishCreate;
    apiClient.createSession = input => new Promise(resolve => { finishCreate = () => resolve(createPlain(input)); });
    const pending = state.createSession(plain.workspaceId);
    await click("我的 Bot");
    await selectBot(a);
    const home = await open("打开对话", a, "home");
    finishCreate();
    await pending;
    await waitFor(() => state.sessions.filter(item => !item.botId).length === 2, "保留迟到的普通会话");
    check(active().id === home && active().botId === a.id && active().botPermissionCap === "read_only",
      "迟到的普通会话抢占只读 Bot");
    await state.selectSession(plain.id);
    await waitFor(() => active()?.id === plain.id, "切回普通会话");
    root.unmount();
    return active().id;
  }

  // 隐去启动快照中的后台运行，模拟运行在启动后才创建。
  const list = apiClient.listSessions.bind(apiClient);
  apiClient.listSessions = async (...args) => (await list(...args)).filter(item => item.id !== runId);
  mount();
  await waitFor(() => active()?.id === plain.id, "普通项目对话");
  await click("我的 Bot");
  await selectBot(a);
  const update = apiClient.updateSession.bind(apiClient);
  let finishPermission;
  apiClient.updateSession = () => new Promise(resolve => { finishPermission = resolve; });
  const savingPermission = state.switchPermissionMode("full");
  const home = await open("打开对话", a, "home");
  finishPermission({ ...plain, permissionMode: "full" });
  await savingPermission;
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  check(state.activePermissionMode === active().permissionMode, "旧会话的完整访问回执污染 Bot 权限");
  apiClient.updateSession = update;
  await waitFor(() => !state.loadingSessionData && state.approvalLoadState === "ready", "Bot 可以发送");
  const send = apiClient.sendMessage.bind(apiClient);
  const trigger = apiClient.checkDagTrigger.bind(apiClient);
  let checkedProjectTrigger = false;
  apiClient.checkDagTrigger = async () => { checkedProjectTrigger = true; return { action: "none" }; };
  let sent;
  apiClient.sendMessage = async (id, input) => { sent = { id, input }; throw new Error("模拟发送失败"); };
  await state.sendMessage("核对目标");
  check(!checkedProjectTrigger, "Bot 消息误入项目自由编排");
  apiClient.checkDagTrigger = trigger;
  check(sent?.id === home && sent.input.permissionMode === "standard" &&
    sent.input.expectedBot?.sessionId === home && sent.input.expectedBot.botId === a.id &&
    sent.input.expectedBot.permissionCap === "read_only", "实际消息目标或权限错误");
  apiClient.sendMessage = send;
  await verify(home, a, "home");

  const newBotChat = apiClient.newBotChat.bind(apiClient);
  let creations = 0;
  apiClient.newBotChat = async id => { creations++; return newBotChat(id); };
  const newButton = button("新建 Bot 对话");
  newButton.click();
  newButton.click();
  await waitFor(() => active()?.id !== home, "双击新建");
  const first = active().id;
  await verify(first, a, "extra");
  check(creations === 1, "重复点击造成重复创建");
  apiClient.newBotChat = newBotChat;
  const second = await open("新建 Bot 对话", a, "extra");
  check(new Set([first, second, home]).size === 3, "新建会话没有独立 ID");
  const create = apiClient.newBotChat.bind(apiClient);
  apiClient.newBotChat = async () => { throw new Error("模拟新建失败"); };
  await click("新建 Bot 对话");
  await waitFor(() => state.toasts.some(item => item.text === "模拟新建失败"), "新建失败反馈");
  await verify(second, a, "extra");
  apiClient.newBotChat = create;
  await details(a);
  await click("打开对话");
  await verify(home, a, "home");
  check((await list()).filter(item => item.botId === a.id && item.botSessionKind === "home").length === 1, "重复主会话");
  await details(a);
  await click("历史会话");
  await waitFor(() => all(".bot-chat-history button").length === 3, "完整历史");
  const history = all(".bot-chat-history button");
  check(history[0].textContent.includes("主对话"), "主对话没有固定在首位");
  history.find(row => row.textContent.includes(first.slice(0, 8))).click();
  await verify(first, a, "extra");
  await details(a);
  await selectBot(b);
  const other = await open("新建 Bot 对话", b, "extra");
  await details(b);
  await click("历史会话");
  await waitFor(() => all(".bot-chat-history button").length === 1, "Bot B 历史隔离");
  await selectBot(a);
  await click("运行历史");
  const getSession = apiClient.getSession.bind(apiClient);
  apiClient.getSession = async () => { throw new Error("模拟运行会话读取失败"); };
  await click("查看记录并打开会话 ›");
  await waitFor(() => state.toasts.some(item => item.text === "模拟运行会话读取失败"), "运行失败反馈");
  check(active().id === other && state.mainView === "bots" && !state.runFocus, "运行失败后误跳或残留定位");
  apiClient.getSession = getSession;
  await click("查看记录并打开会话 ›");
  await verify(runId, a, "run");
  check(find(".run-focus-banner")?.textContent.includes("run-1234"), "执行定位错误");
  apiClient.listSessions = list;
  await details(a);
  await click("历史会话");
  await waitFor(() => all(".bot-chat-history button").length === 3, "运行会话不得混入历史");
  all(".bot-chat-history button").find(row => row.textContent.includes(second.slice(0, 8))).click();
  await verify(second, a, "extra");
  check(!find(".run-focus-banner"), "执行定位残留");

  await waitFor(() => localStorage.getItem("creaone.lastBotSession.v1")?.includes(second), "保存会话");
  root.unmount();
  return second;
};
