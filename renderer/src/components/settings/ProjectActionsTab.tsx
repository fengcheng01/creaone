/**
 * 设置中心「验证动作」Tab
 * 允许为每个编码工作空间在本机配置 JDK 8、Maven、可选子模块、固定测试类与信任开关
 */

import React, { useEffect, useMemo, useState } from "react";
import { ApiError, apiClient } from "../../api/client";
import { useWorkbench } from "../../stores/workbench";
import {
  PROJECT_ACTIONS_STORAGE_NOTE,
  type ProjectActionEnvironmentCheck,
  type WorkspaceProjectActionsResponse
} from "../../types/contract";
import { buildProjectActionPresetPreviews, prepareProjectActionsPayload } from "../../utils/projectActions";

export const ProjectActionsTab: React.FC = () => {
  const { workspaces, activeSession, pushToast } = useWorkbench();
  const activeWorkspaceId = activeSession?.workspaceId ?? "";

  const codingWorkspaces = useMemo(
    () => workspaces.filter((ws) => ws.kind === "coding" && ws.rootPath),
    [workspaces]
  );

  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>(() => {
    const activeCoding = codingWorkspaces.find((w) => w.id === activeWorkspaceId);
    return activeCoding?.id ?? codingWorkspaces[0]?.id ?? "";
  });

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);

  const [trusted, setTrusted] = useState(false);
  const [jdkHome, setJdkHome] = useState("");
  const [mavenHome, setMavenHome] = useState("");
  const [modulePath, setModulePath] = useState("");
  const [testClass, setTestClass] = useState("");
  const [timeoutSec, setTimeoutSec] = useState(180);

  const [detected, setDetected] = useState<{ jdkHome: string | null; mavenHome: string | null }>({
    jdkHome: null,
    mavenHome: null
  });
  const [serverPresets, setServerPresets] = useState<WorkspaceProjectActionsResponse["presets"] | null>(null);
  const [serverSnapshot, setServerSnapshot] = useState<Pick<
    WorkspaceProjectActionsResponse["config"],
    "jdkHome" | "mavenHome" | "modulePath" | "testClass"
  > | null>(null);
  const [checkResult, setCheckResult] = useState<ProjectActionEnvironmentCheck | null>(null);
  const [updatedAt, setUpdatedAt] = useState<string>("");

  useEffect(() => {
    if (!codingWorkspaces.length) {
      setSelectedWorkspaceId("");
      return;
    }
    if (!codingWorkspaces.some((w) => w.id === selectedWorkspaceId)) {
      const preferred = codingWorkspaces.find((w) => w.id === activeSession?.workspaceId) ?? codingWorkspaces[0];
      setSelectedWorkspaceId(preferred.id);
    }
  }, [codingWorkspaces, selectedWorkspaceId, activeWorkspaceId]);

  const applyServerState = (res: WorkspaceProjectActionsResponse) => {
    setTrusted(res.config.trusted);
    setJdkHome(res.config.jdkHome);
    setMavenHome(res.config.mavenHome);
    setModulePath(res.config.modulePath);
    setTestClass(res.config.testClass);
    setTimeoutSec(res.config.timeoutSec);
    setUpdatedAt(res.config.updatedAt);
    setDetected(res.detected);
    setServerPresets(res.presets);
    setServerSnapshot({
      jdkHome: res.config.jdkHome,
      mavenHome: res.config.mavenHome,
      modulePath: res.config.modulePath,
      testClass: res.config.testClass
    });
  };

  useEffect(() => {
    if (!selectedWorkspaceId) return;
    let cancelled = false;
    setLoading(true);
    setCheckResult(null);
    apiClient
      .getWorkspaceProjectActions(selectedWorkspaceId)
      .then((res) => {
        if (!cancelled) applyServerState(res);
      })
      .catch((err) => {
        if (!cancelled) {
          pushToast(err instanceof ApiError ? err.message : "读取项目验证配置失败", "error");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedWorkspaceId, pushToast]);

  // 表单与服务端快照一致时直接展示服务端真实 Launcher 命令预览；用户编辑未保存时即时给出本地动态预览
  const previews = useMemo(() => {
    const dirty =
      !serverSnapshot ||
      jdkHome.trim() !== serverSnapshot.jdkHome ||
      mavenHome.trim() !== serverSnapshot.mavenHome ||
      modulePath.trim() !== serverSnapshot.modulePath ||
      testClass.trim() !== serverSnapshot.testClass;
    if (!dirty && serverPresets && serverPresets.length > 0) {
      return serverPresets;
    }
    return buildProjectActionPresetPreviews(jdkHome, mavenHome, modulePath, testClass);
  }, [serverSnapshot, serverPresets, jdkHome, mavenHome, modulePath, testClass]);

  const selectedWorkspace = codingWorkspaces.find((w) => w.id === selectedWorkspaceId) ?? null;

  const pickHostDirectory = async (target: "jdk" | "maven") => {
    if (!window.creaoneHost?.pickDirectory) {
      pushToast("当前在浏览器模式运行，请手动输入本机安装目录", "info");
      return;
    }
    const dir = await window.creaoneHost.pickDirectory();
    if (!dir) return;
    if (target === "jdk") setJdkHome(dir);
    else setMavenHome(dir);
  };

  const handleApplyDetected = () => {
    if (detected.jdkHome && !jdkHome.trim()) setJdkHome(detected.jdkHome);
    if (detected.mavenHome && !mavenHome.trim()) setMavenHome(detected.mavenHome);
  };

  const handleCheckEnv = async () => {
    if (!selectedWorkspaceId) return;
    setChecking(true);
    try {
      const res = await apiClient.checkWorkspaceProjectActions(selectedWorkspaceId, {
        jdkHome: jdkHome.trim(),
        mavenHome: mavenHome.trim(),
        modulePath: modulePath.trim()
      });
      setCheckResult(res);
      if (res.ok) {
        if (res.normalizedJdkHome) setJdkHome(res.normalizedJdkHome);
        if (res.normalizedMavenHome) setMavenHome(res.normalizedMavenHome);
        pushToast(`环境检测通过：JDK ${res.jdkVersion ?? "1.8"} · Maven ${res.mavenVersion ?? "就绪"}`);
      } else {
        pushToast(res.errors[0] || "验证环境检查未通过", "error");
      }
    } catch (err) {
      pushToast(err instanceof ApiError ? err.message : "环境检测失败", "error");
    } finally {
      setChecking(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedWorkspaceId) return;
    const prepared = prepareProjectActionsPayload({
      trusted,
      jdkHome,
      mavenHome,
      modulePath,
      testClass,
      timeoutSec
    });
    if (prepared.error !== null) {
      pushToast(prepared.error, "error");
      return;
    }
    setSaving(true);
    try {
      const saved = await apiClient.saveWorkspaceProjectActions(selectedWorkspaceId, prepared.payload);
      applyServerState(saved);
      pushToast("项目验证动作预设与信任状态已保存到本机");
    } catch (err) {
      pushToast(err instanceof ApiError ? err.message : "保存项目验证配置失败", "error");
    } finally {
      setSaving(false);
    }
  };

  if (codingWorkspaces.length === 0) {
    return (
      <div className="ext-card">
        <strong>暂无可配置的编码项目工作空间</strong>
        <div style={{ fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.6 }}>
          请先在左侧工作区栏点击「+ 空间」，创建一个绑定本地 Java/Maven 项目目录的编码工作空间后，再配置本机验证预设。
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={handleSave} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div className="ext-card">
        <div className="ext-top">
          <div>
            <strong>选择目标编码项目空间</strong>
            <div style={{ fontSize: 12, color: "var(--text-secondary)", marginTop: 2 }}>
              {PROJECT_ACTIONS_STORAGE_NOTE}
            </div>
          </div>
          {updatedAt && <span className="source-tag builtin">已保存</span>}
        </div>

        <select
          className="form-input"
          value={selectedWorkspaceId}
          onChange={(e) => setSelectedWorkspaceId(e.target.value)}
          disabled={loading}
        >
          {codingWorkspaces.map((ws) => (
            <option key={ws.id} value={ws.id}>
              {ws.name}（{ws.rootPath}）
            </option>
          ))}
        </select>
        {selectedWorkspace?.rootPath && (
          <div style={{ fontSize: 11.5, color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>
            工作目录：{selectedWorkspace.rootPath}
          </div>
        )}
      </div>

      <div className="ext-card">
        <div className="ext-top">
          <strong>Windows JDK 8 与 Maven 工具链</strong>
          {(detected.jdkHome || detected.mavenHome) && (
            <button
              type="button"
              className="btn btn-subtle"
              style={{ fontSize: 11, padding: "4px 8px" }}
              onClick={handleApplyDetected}
            >
              填入本机探测路径
            </button>
          )}
        </div>

        <div className="form-field">
          <label className="form-label">JDK 8 根目录（须含 bin/java.exe 且主版本为 1.8）</label>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              type="text"
              className="form-input"
              placeholder="例如：C:\eclipseNeon4.6\jdk1.8.0_60"
              value={jdkHome}
              onChange={(e) => setJdkHome(e.target.value)}
            />
            <button type="button" className="btn btn-subtle" onClick={() => void pickHostDirectory("jdk")}>
              浏览...
            </button>
          </div>
        </div>

        <div className="form-field">
          <label className="form-label">Maven 根目录（或 bin\mvn.cmd / bin\mvn.bat 路径）</label>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              type="text"
              className="form-input"
              placeholder="例如：C:\eclipseNeon4.6\apache-maven-3.2.5"
              value={mavenHome}
              onChange={(e) => setMavenHome(e.target.value)}
            />
            <button type="button" className="btn btn-subtle" onClick={() => void pickHostDirectory("maven")}>
              浏览...
            </button>
          </div>
        </div>

        <div className="project-actions-grid">
          <div className="form-field">
            <label className="form-label">目标子模块相对目录（可选，多模块留空则跑根项目）</label>
            <input
              type="text"
              className="form-input"
              placeholder="例如：order-core"
              value={modulePath}
              onChange={(e) => setModulePath(e.target.value)}
            />
          </div>

          <div className="form-field">
            <label className="form-label">固定定向测试类（-Dtest 参数，禁止命令拼接）</label>
            <input
              type="text"
              className="form-input"
              placeholder="例如：com.acme.OrderServiceTest"
              value={testClass}
              onChange={(e) => setTestClass(e.target.value)}
            />
          </div>
        </div>

        <div className="form-field">
          <label className="form-label">单次验证超时上限（秒，允许 15 ~ 600）</label>
          <input
            type="number"
            min={15}
            max={600}
            className="form-input"
            style={{ width: 120, fontFamily: "var(--font-mono)" }}
            value={timeoutSec}
            onChange={(e) => setTimeoutSec(Number(e.target.value))}
          />
        </div>

        {checkResult && (
          <div
            className={`guardrail-box ${checkResult.ok ? "" : "deny"}`}
            style={checkResult.ok ? { borderColor: "var(--green)", background: "rgba(32, 168, 102, 0.08)" } : undefined}
          >
            <div className="guardrail-box-title">
              {checkResult.ok
                ? `✅ 环境检查通过：JDK ${checkResult.jdkVersion ?? "1.8"} · Maven ${checkResult.mavenVersion ?? ""}`
                : "⚠️ 环境检查存在以下问题"}
            </div>
            {checkResult.errors.length > 0 && (
              <ul>
                {checkResult.errors.map((err, idx) => (
                  <li key={idx}>{err}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      <div className="ext-card">
        <strong>暴露给 Agent 的两个受控预设（仅接收 actionId）</strong>
        <div className="project-actions-grid">
          {previews.map((preset) => (
            <div key={preset.id} className="project-action-preset">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                <strong style={{ fontSize: 12.5 }}>{preset.label}</strong>
                <span className={`source-tag ${preset.enabled ? "builtin" : ""}`}>
                  {preset.enabled ? "可用" : "未就绪"}
                </span>
              </div>
              <div style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>{preset.description}</div>
              <div className="project-action-cmd">{preset.commandPreview}</div>
            </div>
          ))}
        </div>
      </div>

      <div className="project-actions-trust-box">
        <label style={{ display: "flex", alignItems: "flex-start", gap: 8, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={trusted}
            onChange={(e) => setTrusted(e.target.checked)}
            style={{ marginTop: 3 }}
          />
          <div>
            <strong style={{ fontSize: 12.5 }}>我信任此项目并允许执行预设 Maven 构建（每次仍需逐次审批）</strong>
            <div style={{ fontSize: 11.5, color: "var(--text-secondary)", marginTop: 2 }}>
              Maven 构建会执行仓库 pom.xml 中声明的编译/测试插件。请仅在已审阅的可信项目开启；执行时不传递模型密钥，且审批卡不能替代系统沙箱。
            </div>
          </div>
        </label>
      </div>

      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
        <button
          type="button"
          className="btn btn-subtle"
          disabled={checking || loading}
          onClick={() => void handleCheckEnv()}
        >
          {checking ? "检测中..." : "检测 JDK 8 / Maven 环境"}
        </button>
        <button type="submit" className="btn btn-accent" disabled={saving || loading}>
          {saving ? "保存中..." : "保存验证预设与信任状态"}
        </button>
      </div>
    </form>
  );
};
