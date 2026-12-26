import type { WorkflowDeliveryEvidence, WorkflowValidationEvidence } from "../../../common/workflow-delivery";

const labels: Record<WorkflowValidationEvidence["state"], string> = {
  passed: "已通过", failed: "未通过", missing: "待核验", expired: "已过期",
  stale: "候选已变更", unrecorded: "未记录", "insufficient-scope": "范围不足"
};

interface AcceptanceCheck {
  id: string;
  title: string;
  status: string;
  tone: "passed" | "failed" | "waiting" | "active";
  detail: string;
  result?: WorkflowValidationEvidence;
}

/** 计数沿用交付判定，不从命令退出码或历史审测的 passed 字段推断。 */
export function acceptanceChecks({ plan, roles, review, validations }: Pick<WorkflowDeliveryEvidence, "plan" | "roles" | "review" | "validations">) {
  const rows: AcceptanceCheck[] = [];
  if (plan.state !== "not-required") rows.push({
    id: "plan", title: "计划审批", status: plan.state === "approved" ? "已批准" : "待审批",
    tone: plan.state === "approved" ? "passed" : "waiting", detail: plan.label
  });
  for (const role of roles) {
    const delivered = role.state === "delivered" || role.state === "reviewed-no-change";
    rows.push({
      id: role.role, title: `${role.label}交付`,
      status: role.state === "delivered" ? "已交付" : role.state === "reviewed-no-change" ? "无需变更"
        : role.state === "running" ? "执行中" : role.legacy ? "未记录" : "待核验",
      tone: delivered ? "passed" : role.state === "running" ? "active" : "waiting",
      detail: [role.reason, role.summary].filter(Boolean).join("\n")
    });
  }
  for (const result of validations) rows.push({
    id: result.actionId, title: result.label, status: labels[result.state],
    tone: result.state === "passed" || result.state === "failed" ? result.state : "waiting",
    detail: result.summary, result
  });
  rows.push({
    id: "review", title: "只读审测", status: review.label,
    tone: review.state === "passed" || review.state === "failed" ? review.state : "waiting",
    detail: review.summary
  });
  return rows;
}
