/**
 * 模型测试结果面板：分三个阶段显示「连接可达 / 流式有效 / 工具调用有效」，
 * 并标明哪些客户端只是「未验证」——上游链路通过不代表 Claude Code、Codex、Pi 或 OMP 已经可用。
 */

import React from "react";
import type { ModelCheckReport } from "../../types/contract";
import { modelCheckViews } from "../../utils/modelCheck";

export const ModelCheckPanel: React.FC<{ report: ModelCheckReport }> = ({ report }) => {
  const { phases, clients } = modelCheckViews(report);
  const checkedAt = new Date(report.checkedAt);
  return (
    <div className="model-check-panel" data-testid="model-check-panel" role="status">
      <div className="model-check-phases">
        {phases.map(phase => (
          <span key={phase.phase} className={`model-check-phase ${phase.verdict}`}>
            <span className="model-check-phase-title">{phase.title}</span>
            {phase.error && <span className="model-check-phase-error">{phase.error}</span>}
          </span>
        ))}
      </div>
      {report.replyPreview && <div className="model-check-reply">回复预览：{report.replyPreview}</div>}
      <div className="model-check-clients">
        <span className="model-check-clients-label">客户端</span>
        {clients.map(client => (
          <span key={client.harness} className={`model-check-client ${client.status}`}>{client.name} · {client.label}</span>
        ))}
      </div>
      <div className="model-check-note">
        上游链路通过不代表这些客户端已通过，请分别在客户端里启动一次对话确认。
        {Number.isNaN(checkedAt.getTime()) ? "" : ` 实测于 ${checkedAt.toLocaleTimeString()}。`}
      </div>
    </div>
  );
};
