/**
 * 视觉能力主动检测结果面板：
 * 明确区分「支持图片」「不支持图片」「未能确认」「协议暂未验证」与鉴权/限流/超时/网络等请求失败；
 * 非确定性错误不会误导用户认为模型不支持图片输入。
 */

import React from "react";
import type { VisionCheckReport } from "../../types/contract";
import { visionCheckStatusView } from "../../utils/modelCheck";

export const VisionCheckPanel: React.FC<{ report: VisionCheckReport }> = ({ report }) => {
  const view = visionCheckStatusView(report.status);
  const checkedAt = new Date(report.checkedAt);
  const challenge = report.challenge;
  return (
    <div className="vision-check-panel" data-testid="vision-check-panel" role="status">
      <div className="vision-check-head">
        <span className={`vision-check-badge is-${view.tone}`}>{view.label}</span>
        <span className="vision-check-latency">{report.latencyMs}ms</span>
        {report.persisted && <span className="vision-check-persisted">已记住此连接结果</span>}
        {!Number.isNaN(checkedAt.getTime()) && (
          <span className="vision-check-time">实测于 {checkedAt.toLocaleTimeString()}</span>
        )}
      </div>
      <div className="vision-check-message">{report.message}</div>
      {challenge && (
        <div className="vision-check-challenge">
          <span>核对结果：</span>
          <span className={challenge.matchedColor ? "is-hit" : "is-miss"}>
            颜色 {challenge.matchedColor ? "✓" : "✗"}
          </span>
          <span className={challenge.matchedShape ? "is-hit" : "is-miss"}>
            形状 {challenge.matchedShape ? "✓" : "✗"}
          </span>
          <span className={challenge.matchedNumber ? "is-hit" : "is-miss"}>
            数字 {challenge.matchedNumber ? "✓" : "✗"}
          </span>
        </div>
      )}
      {report.replyPreview && (
        <div className="vision-check-reply">模型回复预览：{report.replyPreview}</div>
      )}
      {view.inconclusive && report.status !== "unverified_protocol" && (
        <div className="vision-check-note">
          此次检测未取得明确结论，不会把该模型标记为不支持图片，也未覆盖已有有效记录。
        </div>
      )}
    </div>
  );
};
