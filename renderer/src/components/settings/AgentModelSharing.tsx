import { Select } from "../ui/Select";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { apiClient } from "../../api/client";
import { confirmAction } from "../../utils/appDialog";
import { useWorkbench } from "../../stores/workbench";
import type {
  AgentModelAuthMode, AgentModelConnectionInput, AgentModelProtocol, HarnessId, HarnessInfo,
  ModelCheckReport, PublicAgentModelConnection, VisionCheckReport
} from "../../types/contract";
import {
  isSupportedOpenCodeSharedModelVersion, openCodeSharedModelVersionError,
} from "../../../../common/opencode-version.ts";
import { ModelCheckPanel } from "./ModelCheckPanel";
import { VisionCheckPanel } from "./VisionCheckPanel";
import { ProviderBrandIcon } from "../icons/ModelBrandIcon";
import {
  connectionCheckTarget, modelCheckKey, modelCheckPhaseLabels, modelCheckSummary,
  recordModelCheck, recordVisionCheck, visionCheckStatusView
} from "../../utils/modelCheck";

const harnessProtocol: Partial<Record<HarnessId, AgentModelProtocol>> = {
  "claude-code": "anthropic-messages",
  codex: "openai-responses",
  pi: "anthropic-messages",
  "mimo-code": "openai-chat-completions",
  opencode: "openai-chat-completions",
  omp: "openai-chat-completions",
  "deepseek-harness": "openai-chat-completions",
};

const protocolLabels: Record<AgentModelProtocol, string> = {
  "anthropic-messages": "Anthropic Messages",
  "openai-responses": "OpenAI Responses",
  "openai-chat-completions": "OpenAI Chat Completions",
};

type Binding = { connectionId: string; modelId: string };

export function useAgentModelSharingState() {
  const [connections, setConnections] = useState<PublicAgentModelConnection[]>([]);
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [testingVisionKey, setTestingVisionKey] = useState<string | null>(null);
  const [testModels, setTestModels] = useState<Record<string, string>>({});
  // 结果按被测身份（连接、协议、模型、地址）存放：同名模型换一条连接、换一个模型都不会沿用旧结果。
  const [testResults, setTestResults] = useState<Record<string, ModelCheckReport>>({});
  const [visionTestResults, setVisionTestResults] = useState<Record<string, VisionCheckReport>>({});
  const [checkedFingerprint, setCheckedFingerprint] = useState("");
  const [bindings, setBindings] = useState<Record<string, Binding>>({});
  const [savingBinding, setSavingBinding] = useState<HarnessId | null>(null);
  const bindingBaselineRef = useRef<Record<string, string>>({});
  return {
    connections, setConnections, testingKey, setTestingKey, testingVisionKey, setTestingVisionKey,
    testModels, setTestModels, testResults, setTestResults, visionTestResults, setVisionTestResults,
    checkedFingerprint, setCheckedFingerprint, bindings, setBindings, savingBinding, setSavingBinding,
    bindingBaselineRef,
  };
}

export type AgentModelSharingState = ReturnType<typeof useAgentModelSharingState>;

export function supportsHarnessModelSharing(id: HarnessId) {
  return id in harnessProtocol;
}

function bindingOf(harness: HarnessInfo): Binding {
  return { connectionId: harness.sharedConnectionId ?? "", modelId: harness.sharedModelId ?? "" };
}

function bindingKey(binding: Binding) {
  return JSON.stringify([binding.connectionId, binding.modelId]);
}

interface AgentModelSharingProps {
  harnessId?: HarnessId;
  connectionsOnly?: boolean;
  refreshToken?: number;
  hidden?: boolean;
  state?: AgentModelSharingState;
}

export const AgentModelSharing: React.FC<AgentModelSharingProps> = ({
  harnessId,
  connectionsOnly = false,
  refreshToken = 0,
  hidden = false,
  state,
}) => {
  const { models, harnesses, updateHarnessConfig, pushToast, openSettings, refreshAgentModelConnections } = useWorkbench();
  const [editingId, setEditingId] = useState("");
  const [providerId, setProviderId] = useState("");
  const [name, setName] = useState("");
  const [protocol, setProtocol] = useState<AgentModelProtocol>("anthropic-messages");
  const [baseUrl, setBaseUrl] = useState("");
  const [authMode, setAuthMode] = useState<AgentModelAuthMode>("x-api-key");
  const [saving, setSaving] = useState(false);
  const localState = useAgentModelSharingState();
  const activeState = state ?? localState;
  const {
    connections, setConnections, testingKey, setTestingKey, testingVisionKey, setTestingVisionKey,
    testModels, setTestModels, testResults, setTestResults, visionTestResults, setVisionTestResults,
    checkedFingerprint, setCheckedFingerprint, bindings, setBindings, savingBinding, setSavingBinding,
    bindingBaselineRef,
  } = activeState;

  const modelsFingerprint = useMemo(
    () => JSON.stringify(models.map(item => [item.id, item.apiType, item.baseUrl, item.hasApiKey, item.models, item.hiddenModels ?? []])),
    [models]
  );

  const load = async () => {
    try {
      const next = await apiClient.listAgentModelConnections();
      setConnections(next);
      void refreshAgentModelConnections?.();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "无法读取 Agent 模型连接", "error");
    }
  };

  useEffect(() => { void load(); }, [refreshToken, modelsFingerprint]);
  // 供应商或连接的配置变了（地址、协议、模型列表、被删除）：旧结果不再对应当前配置，清掉。
  const configFingerprint = JSON.stringify([
    refreshToken,
    models.map(item => [item.id, item.apiType, item.baseUrl, item.hasApiKey, item.models]),
    connections.map(item => [item.id, item.revision, item.protocol, item.upstreamProtocol, item.baseUrl, item.models]),
  ]);
  const configFingerprintRef = useRef(configFingerprint);
  configFingerprintRef.current = configFingerprint;
  useEffect(() => {
    if (checkedFingerprint === configFingerprint) return;
    setCheckedFingerprint(configFingerprint);
    setTestResults({});
    setVisionTestResults({});
  }, [checkedFingerprint, configFingerprint, setCheckedFingerprint, setTestResults, setVisionTestResults]);
  useEffect(() => {
    const serverBindings = Object.fromEntries(
      harnesses.filter(item => harnessProtocol[item.id]).map(item => [item.id, bindingOf(item)]),
    ) as Record<string, Binding>;
    const previousBaseline = bindingBaselineRef.current;
    setBindings(prev => {
      const next = { ...prev };
      for (const [id, server] of Object.entries(serverBindings)) {
        const baseline = previousBaseline[id];
        const current = prev[id];
        const serverKey = bindingKey(server);
        // 服务端配置变化时更新这一行；其他行尚未保存的编辑保持不动。
        if (!current || baseline === undefined || baseline !== serverKey || bindingKey(current) === baseline) {
          next[id] = server;
        }
      }
      return next;
    });
    bindingBaselineRef.current = Object.fromEntries(
      Object.entries(serverBindings).map(([id, binding]) => [id, bindingKey(binding)]),
    );
  }, [harnesses]);

  const compatible = useMemo(() => connections.filter(item => item.protocol === protocol), [connections, protocol]);
  const automaticConnections = connections.filter(item => item.automatic);
  const automaticProviderNames = [...new Set(automaticConnections.map(item => item.providerName))];
  const automaticProviders = automaticProviderNames.length;
  const legacyConnections = connections.filter(item => !item.automatic);
  const resetForm = () => {
    setEditingId("");
    setProviderId("");
    setName("");
    setProtocol("anthropic-messages");
    setBaseUrl("");
    setAuthMode("x-api-key");
  };

  const edit = (connection: PublicAgentModelConnection) => {
    setEditingId(connection.id);
    setProviderId(connection.providerId);
    setName(connection.name);
    setProtocol(connection.protocol);
    setBaseUrl(connection.baseUrl);
    setAuthMode(connection.authMode);
  };

  const saveConnection = async () => {
    const savedId = editingId;
    const input: AgentModelConnectionInput = { providerId, name: name.trim(), protocol, baseUrl: baseUrl.trim(), authMode };
    if (!input.providerId || !input.name || !input.baseUrl) {
      pushToast("请填写供应商、连接名称和明确的协议地址", "error");
      return;
    }
    setSaving(true);
    try {
      const saved = await apiClient.saveAgentModelConnection(input, editingId || undefined);
      if (savedId) {
        setTestResults(prev => Object.fromEntries(Object.entries(prev).filter(([, report]) => report.target.id !== savedId)));
        setVisionTestResults(prev => Object.fromEntries(Object.entries(prev).filter(([, report]) => report.target.id !== savedId)));
      }
      resetForm();
      await load();
      pushToast("Agent 模型连接已保存", "info");
      // 保存后按连接自身的协议、地址和认证更新规格缓存；失败不阻止连接保存。
      void apiClient.discoverAgentModelConnection(saved.id).catch(() => undefined);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "保存模型连接失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const removeConnection = async (connection: PublicAgentModelConnection) => {
    if (!(await confirmAction({
      title: "删除模型连接？",
      description: `删除「${connection.name}」？使用它的会话下次发送时会暂停并要求重新选择。`,
      confirmLabel: "删除连接",
      tone: "danger",
    }))) return;
    try {
      await apiClient.deleteAgentModelConnection(connection.id);
      setTestResults(prev => Object.fromEntries(Object.entries(prev).filter(([, report]) => report.target.id !== connection.id)));
      setVisionTestResults(prev => Object.fromEntries(Object.entries(prev).filter(([, report]) => report.target.id !== connection.id)));
      await load();
      pushToast("模型连接已删除", "info");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "删除模型连接失败", "error");
    }
  };

  /** 用户点选后才发请求：经本机转发器按该 Agent 实际使用的协议测试，不代表客户端本身已验证。 */
  const testConnection = async (connection: PublicAgentModelConnection, modelId: string) => {
    if (!modelId) return;
    const key = modelCheckKey(connectionCheckTarget(connection, modelId));
    const requestedFingerprint = configFingerprintRef.current;
    setTestingKey(key);
    try {
      const report = await apiClient.testAgentModelConnection(connection.id, modelId);
      if (configFingerprintRef.current !== requestedFingerprint) return;
      // 结果只落在它自己的身份上：切换了连接或模型之后才回来的旧结果不会盖到新的选择上。
      setTestResults(prev => recordModelCheck(prev, key, report));
      const summary = modelCheckSummary(report);
      if (summary.passed) {
        pushToast("链路测试通过：连接可达、流式有效、工具调用有效；客户端本身仍未验证", "info");
      } else {
        pushToast(`${modelCheckPhaseLabels[summary.phase]}未通过：${summary.result.error?.message ?? "原因无法归类"}`, "error");
      }
    } catch (error) {
      if (configFingerprintRef.current === requestedFingerprint) {
        pushToast(error instanceof Error ? error.message : "连接测试失败", "error");
      }
    } finally {
      setTestingKey(null);
    }
  };

  /** 用户点选后才发请求：使用程序合成小图检测共享连接图片理解能力，不读屏幕或会话内容。 */
  const testConnectionVision = async (connection: PublicAgentModelConnection, modelId: string) => {
    if (!modelId) return;
    const key = modelCheckKey(connectionCheckTarget(connection, modelId));
    const requestedFingerprint = configFingerprintRef.current;
    setTestingVisionKey(key);
    try {
      const report = await apiClient.testAgentModelConnectionVision(connection.id, modelId);
      // 检测期间若连接或供应商配置变化（如换密钥、改地址或改协议），丢弃迟到的旧报告。
      if (configFingerprintRef.current !== requestedFingerprint) return;
      setVisionTestResults(prev => recordVisionCheck(prev, key, report));
      const statusView = visionCheckStatusView(report.status);
      pushToast(`图片能力检测：${statusView.label}`, statusView.tone === "ok" ? "info" : "error");
    } catch (error) {
      if (configFingerprintRef.current === requestedFingerprint) {
        pushToast(error instanceof Error ? error.message : "图片能力检测失败", "error");
      }
    } finally {
      setTestingVisionKey(null);
    }
  };

  const saveBinding = async (harnessId: HarnessId) => {
    const selected = bindings[harnessId] ?? { connectionId: "", modelId: "" };
    const agentName = harnesses.find(item => item.id === harnessId)?.name ?? harnessId;
    setSavingBinding(harnessId);
    try {
      await updateHarnessConfig(harnessId, {
        sharedConnectionId: selected.connectionId,
        sharedModelId: selected.connectionId ? selected.modelId : "",
      });
      pushToast(selected.connectionId
        ? `${agentName} 已改用 CreaOne 模型`
        : `${agentName} 已恢复使用自身配置`, "info");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "保存 Agent 模型来源失败", "error");
    } finally {
      setSavingBinding(null);
    }
  };

  const visibleHarnessIds = harnessId
    ? (supportsHarnessModelSharing(harnessId) ? [harnessId] : [])
    : Object.keys(harnessProtocol) as HarnessId[];

  if (hidden) return null;

  return (
    <section className={`ext-card agent-model-sharing ${harnessId ? "is-harness-detail" : ""}`}>
      <div className="agent-model-heading">
        <div>
          <div className="agent-model-title">
            <strong>{harnessId ? "模型配置" : "外部 Agent 使用 CreaOne 模型"}</strong>
            <span className="source-tag">密钥仅留在宿主</span>
          </div>
          <p>
            {harnessId
              ? "优先使用 Agent 自身登录与模型；开启共享后由 CreaOne 注入短期模型凭据，不覆盖原生日志与配置。"
              : "统一管理自动模型接入和旧版兼容连接；每个 Agent 的默认模型选择位于对应引擎详情的“模型配置”。"}
          </p>
        </div>
      </div>
      {!harnessId && <div className={`agent-model-sharing-auto ${automaticProviders > 0 ? "is-ready" : "is-empty"}`}>
        <div className="agent-model-sharing-status">
          <span className="agent-model-status-dot" aria-hidden="true" />
          <span>
            <strong>{automaticProviders > 0 ? "已接入 CreaOne 模型服务" : "尚未接入模型服务"}</strong>
            <small>{automaticProviders > 0
              ? `${automaticProviderNames.slice(0, 4).join("、")}${automaticProviders > 4 ? ` 等 ${automaticProviders} 个供应商` : ""}，可在下方为每个 Agent 选择默认模型。`
              : "先在模型服务中添加供应商、模型和 API Key，这里会自动出现。"}</small>
          </span>
        </div>
        <button type="button" className="btn btn-subtle btn-compact" onClick={() => openSettings("models")}>
          {automaticProviders > 0 ? "管理模型服务" : "添加模型服务"}
        </button>
      </div>}

      {!connectionsOnly && <div className="agent-model-binding-grid">
        {visibleHarnessIds.map(id => {
          const harness = harnesses.find(item => item.id === id);
          const agentName = harness?.name ?? id;
          const expected = harnessProtocol[id];
          const selection = bindings[id] ?? { connectionId: "", modelId: "" };
          const options = connections.filter(item => item.protocol === expected);
          const selected = options.find(item => item.id === selection.connectionId);
          const openCodeVersionBlocked = id === "opencode" && Boolean(harness?.version) &&
            !isSupportedOpenCodeSharedModelVersion(harness?.version);
          const openCodeVersionReason = openCodeVersionBlocked
            ? openCodeSharedModelVersionError(harness?.version)
            : "";
          const checkKey = selected && selection.modelId ? modelCheckKey(connectionCheckTarget(selected, selection.modelId)) : "";
          const serverBinding = harness ? bindingOf(harness) : { connectionId: "", modelId: "" };
          const dirty = bindingKey(selection) !== bindingKey(serverBinding);
          const incomplete = Boolean(selection.connectionId && !selection.modelId);
          const saving = savingBinding === id;
          return (
            <div className={`agent-model-binding ${dirty ? "is-dirty" : ""}`} key={id}>
              <div className="agent-model-agent">
                <strong>{agentName}</strong>
                <span>{selection.connectionId
                  ? selected?.automatic ? "CreaOne 自动接入" : "CreaOne 兼容连接"
                  : "使用自身配置"}</span>
              </div>
              <div className={`agent-model-fields ${selection.connectionId ? "" : "is-native"}`}>
                <label>
                  <span>模型来源</span>
                  <Select
                    aria-label={agentName + " 默认模型连接"}
                    value={selection.connectionId}
                    onChange={event => setBindings(prev => ({ ...prev, [id]: {
                      connectionId: event.target.value, modelId: ""
                    } }))}
                  >
                    <Select.Option value="">Agent 自己的配置</Select.Option>
                    {selection.connectionId && !selected && (
                      <Select.Option value={selection.connectionId} disabled>已失效的连接 · {selection.connectionId}</Select.Option>
                    )}
                    {options.map(item => {
                      const isMagpie = item.providerId === "magpie-router" || /magpie|127\.0\.0\.1:3425|localhost:3425/iu.test(`${item.id} ${item.name} ${item.baseUrl}`);
                      return (
                        <Select.Option key={item.id} value={item.id} disabled={openCodeVersionBlocked}>
                          {item.automatic
                            ? isMagpie
                              ? `${item.providerName} · 本地路由直连（免 API Key）`
                              : `${item.providerName} · ${item.upstreamProtocol && item.upstreamProtocol !== item.protocol ? "自动转换" : "直连"}`
                            : `${item.name} · ${item.providerName}`}
                        </Select.Option>
                      );
                    })}
                  </Select>
                  {selected && (
                    <span className="agent-model-source-icon" style={{ display: "inline-flex", alignItems: "center", gap: 4, marginTop: 4, fontSize: "var(--ui-font-xs)", color: "var(--text-muted)" }}>
                      <ProviderBrandIcon
                        provider={{
                          id: selected.providerId || selected.id,
                          name: `${selected.name} ${selected.providerName}`,
                          baseUrl: selected.baseUrl,
                          isMagpie: selected.providerId === "magpie-router",
                        }}
                        size={13}
                      />
                      <span>{selected.providerId === "magpie-router" ? "Magpie 本地路由（不覆盖原生配置）" : selected.providerName}</span>
                    </span>
                  )}
                </label>
                {selection.connectionId && (
                  <label>
                    <span>默认模型</span>
                    <Select
                      aria-label={agentName + " 默认共享模型"}
                      disabled={!selected}
                      value={selection.modelId}
                      onChange={event => setBindings(prev => ({ ...prev, [id]: { ...selection, modelId: event.target.value } }))}
                    >
                      <Select.Option value="">{selected ? "选择模型" : "先选择模型来源"}</Select.Option>
                      {selected?.models
                        .filter(model => model === selection.modelId || !(selected.hiddenModels ?? []).includes(model))
                        .map(model => <Select.Option key={model} value={model}>{model}</Select.Option>)}
                    </Select>
                  </label>
                )}
              </div>
              <div className="agent-model-row-actions">
                {selected && selection.modelId && (
                  <button
                    type="button" className="btn btn-subtle btn-compact"
                    disabled={testingKey !== null}
                    onClick={() => void testConnection(selected, selection.modelId)}
                    title="点击后才会按该 Agent 实际使用的协议经本机转发器发送最多两次极短的真实请求（可能产生少量 API 费用）；不代表该客户端已验证"
                  >
                    {testingKey === checkKey ? "测试中…" : "测试"}
                  </button>
                )}
                {selected && selection.modelId && (
                  <button
                    type="button" className="btn btn-subtle btn-compact"
                    disabled={testingVisionKey !== null}
                    onClick={() => void testConnectionVision(selected, selection.modelId)}
                    title="点击后使用程序合成小图检测图片理解能力（不读屏幕或会话内容）；可能消耗少量 Token"
                  >
                    {testingVisionKey === checkKey ? "检测中…" : "测试图片"}
                  </button>
                )}
                <button
                  type="button"
                  className={`btn btn-compact ${dirty && !incomplete && !(openCodeVersionBlocked && selection.connectionId) ? "btn-accent" : "btn-subtle"}`}
                  disabled={!dirty || incomplete || saving || (openCodeVersionBlocked && Boolean(selection.connectionId))}
                  onClick={() => void saveBinding(id)}
                >
                  {saving ? "保存中…" : dirty ? "保存" : "已保存"}
                </button>
              </div>
              {selection.connectionId && openCodeVersionReason && (
                <div className="agent-model-test-fail" style={{ fontSize: "var(--ui-font-sm)", marginTop: 4 }}>
                  {openCodeVersionReason}
                </div>
              )}
              {selection.connectionId && id === "deepseek-harness" && (
                <div className="agent-model-form-help" style={{ fontSize: "var(--ui-font-sm)", marginTop: 4 }}>
                  共享模式使用独立的隔离 DSH_HOME（不复用原生凭据目录），原有原生 ACP 插件不会自动继承。
                </div>
              )}
              {checkKey && testResults[checkKey] && (
                <div className="agent-model-binding-check">
                  <ModelCheckPanel report={testResults[checkKey]} />
                </div>
              )}
              {checkKey && visionTestResults[checkKey] && (
                <div className="agent-model-binding-check">
                  <VisionCheckPanel report={visionTestResults[checkKey]} />
                </div>
              )}
            </div>
          );
        })}
        {harnessId && !visibleHarnessIds.length && <div className="agent-model-form-help">
          此引擎不支持 CreaOne 共享模型，继续使用 Agent 原生模型配置。
        </div>}
      </div>}

      {!harnessId && <details className="agent-model-connection-form agent-model-advanced">
        <summary>高级兼容连接（通常不需要）</summary>
        <div className="agent-model-form-help">
          仅当同一供应商需要改用独立协议地址、不同鉴权方式或旧版手工连接时使用。
          普通供应商会按模型服务里的地址和协议自动接入。
        </div>
        {legacyConnections.length > 0 && (
          <div className="agent-model-connections">
            {legacyConnections.map(connection => {
              const testModelId = testModels[connection.id] || connection.models[0] || "";
              const checkKey = testModelId ? modelCheckKey(connectionCheckTarget(connection, testModelId)) : "";
              return (
                <div className="agent-model-connection" key={connection.id}>
                  <div>
                    <strong>{connection.name}</strong>
                    <span>{protocolLabels[connection.protocol]} · {connection.providerName}</span>
                    <small>{connection.models.slice(0, 3).join("、")}{connection.models.length > 3 ? ` 等 ${connection.models.length} 个模型` : ""}</small>
                    {connection.supportedHarnesses.length === 0 && (
                      <small className="agent-model-test-fail">当前版本没有 Agent 使用此协议，保存后暂不能选择。</small>
                    )}
                  </div>
                  <div>
                    <Select
                      aria-label={connection.name + " 待测试模型"}
                      value={testModelId}
                      onChange={event => setTestModels(prev => ({ ...prev, [connection.id]: event.target.value }))}
                    >
                      {connection.models.map(model => <Select.Option key={model} value={model}>{model}</Select.Option>)}
                    </Select>
                    <button
                      type="button" className="btn"
                      disabled={testingKey !== null || !testModelId || !connection.supportedHarnesses.length}
                      onClick={() => void testConnection(connection, testModelId)}
                      title="点击后才会经本机转发器发送最多两次极短的真实请求（可能产生少量 API 费用）；工具只验证名称与参数，不执行任何动作"
                    >
                      {testingKey === checkKey ? "测试中…" : connection.supportedHarnesses.length ? "测试链路" : "暂不支持"}
                    </button>
                    <button
                      type="button" className="btn"
                      disabled={testingVisionKey !== null || !testModelId || !connection.supportedHarnesses.length}
                      onClick={() => void testConnectionVision(connection, testModelId)}
                      title="点击后使用程序合成小图检测图片理解能力（不读屏幕或会话内容）；可能消耗少量 Token"
                    >
                      {testingVisionKey === checkKey ? "检测中…" : "测试图片"}
                    </button>
                    <button type="button" className="btn" onClick={() => edit(connection)}>编辑</button>
                    <button type="button" className="btn btn-danger" onClick={() => void removeConnection(connection)}>删除</button>
                  </div>
                  {checkKey && testResults[checkKey] && (
                    <div className="agent-model-connection-check">
                      <ModelCheckPanel report={testResults[checkKey]} />
                    </div>
                  )}
                  {checkKey && visionTestResults[checkKey] && (
                    <div className="agent-model-connection-check">
                      <VisionCheckPanel report={visionTestResults[checkKey]} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        <div className="agent-model-form-grid">
          <label>
            已配置供应商
            <Select value={providerId} onChange={event => {
              const next = event.target.value;
              const provider = models.find(item => item.id === next);
              setProviderId(next);
              if (provider && !baseUrl) setBaseUrl(provider.baseUrl);
              if (provider && !name) setName(provider.name + " · Agent");
            }}>
              <Select.Option value="">请选择</Select.Option>
              {models.map(provider => <Select.Option key={provider.id} value={provider.id}>{provider.name}</Select.Option>)}
            </Select>
          </label>
          <label>
            连接名称
            <input value={name} onChange={event => setName(event.target.value)} placeholder="例如 网关 A / Responses" />
          </label>
          <label>
            协议
            <Select value={protocol} onChange={event => {
              const next = event.target.value as AgentModelProtocol;
              setProtocol(next);
              setAuthMode(next === "anthropic-messages" ? "x-api-key" : "bearer");
            }}>
              {Object.entries(protocolLabels).map(([value, label]) => <Select.Option key={value} value={value}>{label}</Select.Option>)}
            </Select>
          </label>
          <label>
            鉴权方式
            <Select value={authMode} onChange={event => setAuthMode(event.target.value as AgentModelAuthMode)}>
              <Select.Option value="x-api-key">x-api-key</Select.Option>
              <Select.Option value="bearer">Authorization: Bearer</Select.Option>
            </Select>
          </label>
          <label className="agent-model-form-url">
            明确协议地址
            <input value={baseUrl} onChange={event => setBaseUrl(event.target.value)} placeholder="https://gateway.example.com/v1" />
          </label>
        </div>
        <div className="agent-model-form-help">
          只有旧网关需要把“推理接口”和“鉴权地址”拆开配置时才使用这里。
          {compatible.length === 0 && protocol === "openai-chat-completions" ? " 普通 Chat Completions 供应商已由上面的自动接入处理。" : ""}
        </div>
        <div className="agent-model-form-actions">
          {editingId && <button type="button" className="btn" onClick={resetForm}>取消编辑</button>}
          <button type="button" className="btn btn-accent" disabled={saving} onClick={() => void saveConnection()}>
            {saving ? "保存中…" : editingId ? "保存连接" : "添加连接"}
          </button>
        </div>
      </details>}
    </section>
  );
};
