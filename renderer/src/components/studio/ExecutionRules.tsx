import { Select } from "../ui/Select";
import { useEffect, useRef, useState } from "react";
import { ArrowRight, Route, X } from "lucide-react";
import {
  applyRouting,
  isUnifiedWorkflow,
  maxReviewChecks,
  reviewChecks,
  withReviewChecks,
  readRouting,
  routingError,
  trialRoute,
  type Routing,
  type Trial
} from "../../../../common/workflow-routing";
import type { OrchestrationProfile, WorkflowGraphRecord, WorkflowRunMode } from "../../types/contract";
import { WORKFLOW_MODE_OPTIONS } from "../../utils/orchestration";

const presets = [
  ["安全审查", "检查改动涉及的访问控制、敏感信息处理和输入校验，指出有依据的风险。", "🛡️"],
  ["性能审查", "检查新增的重复请求、无界循环、资源泄漏和大数据量下的性能问题。", "⚡"],
  ["文档检查", "核对使用说明、参数示例和实际行为，列出需要同步的文档。", "📄"],
  ["自定义", "", "🔎"]
];

export function ExecutionRules({ graph, profile, onSave, onClose, busy }: {
  graph: WorkflowGraphRecord; profile: OrchestrationProfile; busy: boolean;
  onSave(graph: WorkflowGraphRecord): Promise<boolean>; onClose(): void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [rules, setRules] = useState(() => readRouting(graph));
  const [rounds, setRounds] = useState(graph.nodes.find(n => n.role === "reviewer")?.maxRounds ?? profile.maxReviewRounds);
  const [mode, setMode] = useState<WorkflowRunMode>("full");
  const [trial, setTrial] = useState<Trial>("pass");
  const approval = graph.nodes.find(n => n.role === "gate")?.requireApproval ?? profile.requirePlanApproval;
  const [checks, setChecks] = useState(() => reviewChecks(graph));
  const [editing, setEditing] = useState("");
  const unified = isUnifiedWorkflow(graph);
  const error = routingError(graph);
  const routed = error ? null : applyRouting(graph, rules, rounds);
  const draft = routed && (checks.length || reviewChecks(graph).length) ? withReviewChecks(routed, checks) : routed;
  const invalid = draft && routingError(draft);
  const path = draft ? trialRoute(draft, mode, trial, profile) : [];
  const halted = path.at(-1)?.endsWith("停止");
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className="execution-rules" aria-labelledby="rules-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <form onSubmit={async event => {
      event.preventDefault();
      if (draft && !invalid && !busy && await onSave(draft)) onClose();
    }}>
      <header><Route size={18} /><strong id="rules-title">执行规则</strong>
        <button type="button" className="icon-btn" aria-label="关闭执行规则" disabled={busy} onClick={onClose}><X size={16} /></button>
      </header>
      {error ? <p role="alert">{error}</p> : <>
        <fieldset disabled={busy}>
          {!unified && <label>实现依赖
            <Select value={rules.first} onChange={event => setRules({ ...rules, first: event.target.value as Routing["first"] })}>
              <Select.Option value="independent">前后端独立</Select.Option>
              <Select.Option value="backend">后端完成后再做前端</Select.Option>
              <Select.Option value="frontend">前端完成后再做后端</Select.Option>
            </Select>
          </label>}
          <label>重新规划上限
            <Select value={rules.maxRevisions} disabled={!approval}
              onChange={event => setRules({ ...rules, maxRevisions: Number(event.target.value) })}>
              {[0, 1, 2, 3, 4, 5].map(n => <Select.Option value={n} key={n}>{!approval ? "已跳过规划确认" : n + " 次"}</Select.Option>)}
            </Select>
          </label>
          {(unified ? ["frontend"] as const : ["frontend", "backend"] as const).map(role => <label key={role}>{unified ? "审查未通过" : `${role === "frontend" ? "前端" : "后端"}阻塞问题`}
            <Select value={rules[role] ? "fix" : "halt"} onChange={event => setRules({ ...rules, [role]: event.target.value === "fix" })}>
              <Select.Option value="fix">交给{unified ? "统一实现" : role === "frontend" ? "前端" : "后端"}返工</Select.Option>
              <Select.Option value="halt">停止，交由人工处理</Select.Option>
            </Select>
          </label>)}
          <label>审测上限
            <Select value={rounds} onChange={event => setRounds(Number(event.target.value))}>
              {[1, 2, 3, 4, 5].map(n => <Select.Option key={n} value={n}>{n} 轮（含首次）</Select.Option>)}
            </Select>
          </label>
          <p>{unified
            ? "统一实现始终只派发一个写 Worker；审查问题回到同一执行节点，不产生前后端并发分支。"
            : rules.first === "independent" ? "开启隔离且项目支持 Git 工作树时可并行。" : "上游失败或合并冲突时，下游不会启动。"}</p>
        </fieldset>
        <section className="review-checks">
          <strong>专项审查 · {checks.length}/{maxReviewChecks}</strong>
          <p>每轮综合审测前依次执行，共用审测引擎。每项会多调用一个只读 Agent，问题统一判定返工。</p>
          {checks.map((check, index) => <div className="review-check" key={check.id}>
            <div>
              <button type="button" aria-expanded={editing === check.id} disabled={busy}
                onClick={() => setEditing(editing === check.id ? "" : check.id)}>
                {index + 1}. {check.title || "未命名审查"} · {editing === check.id ? "收起" : "编辑"}
              </button>
              <button type="button" disabled={busy} aria-label={"移除" + check.title}
                onClick={() => setChecks(checks.filter(item => item !== check))}>移除</button>
            </div>
            {editing === check.id && <>
              <input aria-label="专项名称" disabled={busy} placeholder="专项名称" maxLength={32} value={check.title}
                onChange={event => setChecks(checks.map(item => item === check ? { ...item, title: event.target.value } : item))} />
              <textarea aria-label="检查要求" disabled={busy} rows={3} placeholder="说明需要检查的内容与判断依据" maxLength={4000}
                value={check.prompt} onChange={event => setChecks(checks.map(item => item === check ? { ...item, prompt: event.target.value } : item))} />
            </>}
          </div>)}
          {checks.length < maxReviewChecks && <div className="review-presets">
            {presets.map(([name, prompt, icon]) => <button key={name} type="button"
              disabled={busy || checks.some(check => check.title === name)} onClick={() => {
                const id = "check-" + crypto.randomUUID();
                setChecks([...checks, { id, title: prompt ? name : "", prompt, icon, role: "custom", type: "role",
                  permission: "read_only", harnessId: "creaone-native", modelId: "", x: 0, y: 0 }]);
                setEditing(id);
              }}>＋{name}</button>)}
          </div>}
          {invalid && <p role="alert">{invalid}</p>}
        </section>
        <section>
          <strong>试运行</strong>
          <p>只推演执行路径，不调用模型或写入文件。单次问题按返工后通过推演。</p>
          <div className="trial-selects">
            <Select aria-label="试运行模式" value={mode} onChange={event => {
              setMode(event.target.value as WorkflowRunMode);
              if (event.target.value === "review_only" && trial === "revise") setTrial("pass");
            }}>
              {WORKFLOW_MODE_OPTIONS.map(option => <Select.Option key={option.id} value={option.id}>{option.label}</Select.Option>)}
            </Select>
            <Select aria-label="模拟结果" value={trial} onChange={event => setTrial(event.target.value as Trial)}>
              <Select.Option value="pass">首次审测通过</Select.Option>
              <Select.Option value="frontend-style">前端仅样式问题</Select.Option><Select.Option value="backend-style">后端仅样式问题</Select.Option>
              <Select.Option value="frontend">前端行为变化（影响依赖）</Select.Option><Select.Option value="backend">后端行为变化（影响依赖）</Select.Option>
              <Select.Option value="both">两端都有行为问题</Select.Option><Select.Option value="contract">契约冲突</Select.Option>
              <Select.Option value="repeat">每轮出现相同问题</Select.Option>
              {approval && mode !== "review_only" && <Select.Option value="revise">每次要求修改方案</Select.Option>}
            </Select>
          </div>
          <ol aria-live="polite" data-halted={halted}>{path.map((step, index) =>
            <li key={index}>{index > 0 && <ArrowRight size={12} />}<span>{step}</span></li>)}</ol>
        </section>
        <footer><p>保存当前画布后，从下次启动生效。</p>
          <button type="button" className="btn btn-subtle" disabled={busy} onClick={onClose}>取消</button>
          <button className="btn btn-accent" disabled={busy || !!invalid}>{busy ? "保存中…" : "保存并同步"}</button>
        </footer>
      </>}
    </form>
  </dialog>;
}
