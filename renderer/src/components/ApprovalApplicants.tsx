import type { ApprovalApplicant } from "../types/contract";

/** Worker 身份、实际目录与批量含义；普通对话审批不渲染此区域。 */
export function ApprovalApplicants({ applicants }: { applicants?: readonly ApprovalApplicant[] }) {
  if (!applicants?.length) return null;
  const shared = applicants.length > 1;
  return (
    <div
      role="group"
      aria-label={shared ? `${applicants.length} 个 Worker 申请同一操作` : "申请审批的 Worker"}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 5,
        padding: "7px 9px",
        borderRadius: "var(--radius-sm)",
        background: "var(--bg-shell)",
        border: "1px solid var(--border-hairline)",
        fontSize: "var(--ui-font-detail)",
      }}
    >
      <strong>{shared ? `${applicants.length} 个 Worker 申请同一操作` : "申请 Worker"}</strong>
      {applicants.map((applicant) => (
        <div
          key={applicant.taskId}
          style={{ display: "flex", alignItems: "baseline", gap: 7, minWidth: 0 }}
        >
          <span style={{ flexShrink: 0, color: "var(--text-secondary)" }}>{applicant.role}</span>
          <code
            title={applicant.cwd}
            style={{
              minWidth: 0,
              color: "var(--text-muted)",
              overflowWrap: "anywhere",
              wordBreak: "break-word",
            }}
          >
            {applicant.cwd}
          </code>
        </div>
      ))}
      {shared && (
        <span style={{ color: "var(--amber)", lineHeight: 1.45 }}>
          本次决定会同时处理以下全部 Worker 的相同操作。“本会话放行”的后续范围以按钮文案为准。
        </span>
      )}
    </div>
  );
}
