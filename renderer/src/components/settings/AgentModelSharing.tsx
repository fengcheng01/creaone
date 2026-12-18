import React, { useEffect, useMemo, useState } from "react";
import { apiClient } from "../../api/client";
import { useWorkbench } from "../../stores/workbench";
import type {
  AgentModelAuthMode, AgentModelConnectionInput, AgentModelProtocol, HarnessId,
  PublicAgentModelConnection
} from "../../types/contract";

const harnessProtocol: Partial<Record<HarnessId, AgentModelProtocol>> = {
  "claude-code": "anthropic-messages",
  codex: "openai-responses",
  pi: "anthropic-messages",
};

const protocolLabels: Record<AgentModelProtocol, string> = {
  "anthropic-messages": "Anthropic Messages",
  "openai-responses": "OpenAI Responses",
  "openai-chat-completions": "OpenAI Chat Completions",
};

export const AgentModelSharing: React.FC = () => {
  const { models, harnesses, updateHarnessConfig, pushToast, openSettings } = useWorkbench();
  const [connections, setConnections] = useState<PublicAgentModelConnection[]>([]);
  const [editingId, setEditingId] = useState("");
  const [providerId, setProviderId] = useState("");
  const [name, setName] = useState("");
  const [protocol, setProtocol] = useState<AgentModelProtocol>("anthropic-messages");
  const [baseUrl, setBaseUrl] = useState("");
  const [authMode, setAuthMode] = useState<AgentModelAuthMode>("x-api-key");
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState("");
  const [testModels, setTestModels] = useState<Record<string, string>>({});
  const [testResults, setTestResults] = useState<Record<string, "passed" | string>>({});
  const [bindings, setBindings] = useState<Record<string, { connectionId: string; modelId: string }>>({});

  const load = async () => {
    try {
      setConnections(await apiClient.listAgentModelConnections());
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "无法读取 Agent 模型连接", "error");
    }
  };

  useEffect(() => { void load(); }, []);
  useEffect(() => {
    setBindings(Object.fromEntries(harnesses.filter(item => harnessProtocol[item.id]).map(item => [
      item.id, { connectionId: item.sharedConnectionId ?? "", modelId: item.sharedModelId ?? "" }
    ])));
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
      await apiClient.saveAgentModelConnection(input, editingId || undefined);
      if (savedId) {
        setTestResults(prev => {
          const next = { ...prev };
          delete next[savedId];
          return next;
        });
      }
      resetForm();
      await load();
      pushToast("Agent 模型连接已保存", "info");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "保存模型连接失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const removeConnection = async (connection: PublicAgentModelConnection) => {
    if (!window.confirm(`删除「${connection.name}」？使用它的会话下次发送时会暂停并要求重新选择。`)) return;
    try {
      await apiClient.deleteAgentModelConnection(connection.id);
      await load();
      pushToast("模型连接已删除", "info");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "删除模型连接失败", "error");
    }
  };

  const testConnection = async (connection: PublicAgentModelConnection) => {
    const modelId = testModels[connection.id] || connection.models[0] || "";
    if (!modelId || !connection.supportedHarnesses.length) return;
    setTestingId(connection.id);
    setTestResults(prev => {
      const next = { ...prev };
      delete next[connection.id];
      return next;
    });
    try {
      await apiClient.testAgentModelConnection(connection.id, modelId);
      setTestResults(prev => ({ ...prev, [connection.id]: "passed" }));
      pushToast("流式文本与无副作用工具往返均通过", "info");
    } catch (error) {
      setTestResults(prev => ({
        ...prev, [connection.id]: error instanceof Error ? error.message : "连接测试失败"
      }));
    } finally {
      setTestingId("");
    }
  };

  const saveBinding = async (harnessId: HarnessId) => {
    const selected = bindings[harnessId] ?? { connectionId: "", modelId: "" };
    try {
      await updateHarnessConfig(harnessId, {
        sharedConnectionId: selected.connectionId,
        sharedModelId: selected.connectionId ? selected.modelId : "",
      });
      pushToast(selected.connectionId ? "默认共享模型已更新" : "已恢复使用 Agent 自己的配置", "info");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "保存 Agent 模型来源失败", "error");
    }
  };

  return (
    <section className="ext-card agent-model-sharing">
      <div className="ext-top">
        <div>
          <strong>Claude Code / Codex / Pi Agent 使用 CreaOne 模型</strong>
          <span className="source-tag" style={{ marginLeft: 8 }}>密钥仅留在宿主</span>
        </div>
      </div>
      <div className="agent-model-sharing-note">
        直接使用「设置 → 模型服务」中已经配置并启用的供应商，不需要在这里重复创建连接。
        MiMo、DeepSeek 等 Chat Completions 模型会自动转换为 Claude Code 和 Pi Agent 可用的协议。
        原生配置和 Magpie 仍按原方式工作；每次运行使用独立短票据，结束后撤销。
      </div>
      <div className="agent-model-sharing-auto">
        <span>
          {automaticProviders > 0
            ? `已自动接入：${automaticProviderNames.slice(0, 4).join("、")}${automaticProviders > 4 ? ` 等 ${automaticProviders} 个供应商` : ""}。可在下方或会话模型菜单直接选择。`
            : "还没有可用的模型供应商。先在模型服务中添加模型和 API Key，这里会自动出现。"}
        </span>
        <button type="button" className="btn" onClick={() => openSettings("models")}>
          {automaticProviders > 0 ? "管理模型服务" : "前往模型服务"}
        </button>
      </div>

      <div className="agent-model-binding-grid">
        {(Object.keys(harnessProtocol) as HarnessId[]).map(id => {
          const agentName = harnesses.find(item => item.id === id)?.name ?? id;
          const expected = harnessProtocol[id];
          const selection = bindings[id] ?? { connectionId: "", modelId: "" };
          const options = connections.filter(item => item.protocol === expected);
          const selected = options.find(item => item.id === selection.connectionId);
          return (
            <div className="agent-model-binding" key={id}>
              <strong>{agentName} 默认模型来源</strong>
              <select
                aria-label={agentName + " 默认模型连接"}
                value={selection.connectionId}
                onChange={event => setBindings(prev => ({ ...prev, [id]: {
                  connectionId: event.target.value, modelId: ""
                } }))}
              >
                <option value="">使用 Agent 自己的配置</option>
                {selection.connectionId && !selected && (
                  <option value={selection.connectionId} disabled>已失效的连接 · {selection.connectionId}</option>
                )}
                {options.map(item => (
                  <option key={item.id} value={item.id}>
                    {item.automatic
                      ? `${item.providerName} · ${item.upstreamProtocol && item.upstreamProtocol !== item.protocol ? "自动转换" : "直连"}`
                      : `${item.name} · ${item.providerName}`}
                  </option>
                ))}
              </select>
              <select
                aria-label={agentName + " 默认共享模型"}
                disabled={!selected}
                value={selection.modelId}
                onChange={event => setBindings(prev => ({ ...prev, [id]: { ...selection, modelId: event.target.value } }))}
              >
                <option value="">选择模型</option>
                {selected?.models.map(model => <option key={model} value={model}>{model}</option>)}
              </select>
              <button
                type="button" className="btn" disabled={Boolean(selection.connectionId && !selection.modelId)}
                onClick={() => void saveBinding(id)}
              >
                保存
              </button>
            </div>
          );
        })}
      </div>

      <details className="agent-model-connection-form agent-model-advanced">
        <summary>高级兼容连接（通常不需要）</summary>
        <div className="agent-model-form-help">
          仅当同一供应商需要改用独立协议地址、不同鉴权方式或旧版手工连接时使用。
          普通供应商会按模型服务里的地址和协议自动接入。
        </div>
        {legacyConnections.length > 0 && (
          <div className="agent-model-connections">
            {legacyConnections.map(connection => (
              <div className="agent-model-connection" key={connection.id}>
                <div>
                  <strong>{connection.name}</strong>
                  <span>{protocolLabels[connection.protocol]} · {connection.providerName}</span>
                  <small>{connection.models.slice(0, 3).join("、")}{connection.models.length > 3 ? ` 等 ${connection.models.length} 个模型` : ""}</small>
                  {connection.supportedHarnesses.length === 0 && (
                    <small className="agent-model-test-fail">当前版本没有 Agent 使用此协议，保存后暂不能选择。</small>
                  )}
                  {testResults[connection.id] && (
                    <small className={testResults[connection.id] === "passed" ? "agent-model-test-pass" : "agent-model-test-fail"}>
                      {testResults[connection.id] === "passed"
                        ? "测试通过 · SSE 与工具结果回传正常"
                        : `测试未通过 · ${testResults[connection.id]}`}
                    </small>
                  )}
                </div>
                <div>
                  <select
                    aria-label={connection.name + " 待测试模型"}
                    value={testModels[connection.id] || connection.models[0] || ""}
                    onChange={event => setTestModels(prev => ({ ...prev, [connection.id]: event.target.value }))}
                  >
                    {connection.models.map(model => <option key={model} value={model}>{model}</option>)}
                  </select>
                  <button
                    type="button" className="btn"
                    disabled={testingId === connection.id || !connection.models.length || !connection.supportedHarnesses.length}
                    onClick={() => void testConnection(connection)}
                    title="会向上游发送极短文本并完成一次无副作用工具往返，可能产生少量 API 费用"
                  >
                    {testingId === connection.id ? "测试中…" : connection.supportedHarnesses.length ? "测试协议与工具" : "暂不支持"}
                  </button>
                  <button type="button" className="btn" onClick={() => edit(connection)}>编辑</button>
                  <button type="button" className="btn btn-danger" onClick={() => void removeConnection(connection)}>删除</button>
                </div>
              </div>
            ))}
          </div>
        )}
        <div className="agent-model-form-grid">
          <label>
            已配置供应商
            <select value={providerId} onChange={event => {
              const next = event.target.value;
              const provider = models.find(item => item.id === next);
              setProviderId(next);
              if (provider && !baseUrl) setBaseUrl(provider.baseUrl);
              if (provider && !name) setName(provider.name + " · Agent");
            }}>
              <option value="">请选择</option>
              {models.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}
            </select>
          </label>
          <label>
            连接名称
            <input value={name} onChange={event => setName(event.target.value)} placeholder="例如 网关 A / Responses" />
          </label>
          <label>
            协议
            <select value={protocol} onChange={event => {
              const next = event.target.value as AgentModelProtocol;
              setProtocol(next);
              setAuthMode(next === "anthropic-messages" ? "x-api-key" : "bearer");
            }}>
              {Object.entries(protocolLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label>
            鉴权方式
            <select value={authMode} onChange={event => setAuthMode(event.target.value as AgentModelAuthMode)}>
              <option value="x-api-key">x-api-key</option>
              <option value="bearer">Authorization: Bearer</option>
            </select>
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
      </details>
    </section>
  );
};
