/**
 * 项目任务创建/编辑纯逻辑单元测试（R02、R03、R06）
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  addCriterionRow,
  buildProjectTaskPatch,
  formatLocalDateTimeInput,
  initCriterionRows,
  moveCriterionRow,
  parseLocalDateTimeToIso,
  removeCriterionRow,
  toggleCriterionRowRequired,
  updateCriterionRowText,
} from "../src/utils/projectTaskEditor.ts";

function makeTask(overrides = {}) {
  return {
    id: "task-1",
    workspaceId: "ws-1",
    title: "月度报表核对",
    description: "原始描述",
    priority: "high",
    dueAt: "2026-12-28T10:00:00.000Z",
    status: "todo",
    assigneeKind: "none",
    assigneeId: null,
    activeRunId: null,
    linkedSessionId: null,
    acceptanceCriteria: [
      { id: "c1", text: "检查导出", required: true, status: "verified", evidenceRefs: ["test:1"], verifiedAt: "2026-12-27T08:00:00.000Z" },
      { id: "c2", text: "检查导出", required: true, status: "unverified", evidenceRefs: [] },
    ],
    sourceKind: "manual",
    sourceRef: "",
    parentId: null,
    dedupeKey: null,
    hasWaivers: false,
    revision: 2,
    archivedAt: null,
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
    ...overrides,
  };
}

test("R02 只改标题不提交 dueAt 与 acceptanceCriteria；改期转 UTC；清空传 null", () => {
  const task = makeTask();
  const initialDue = formatLocalDateTimeInput(task.dueAt);
  const rows = initCriterionRows(task.acceptanceCriteria);

  // 只改标题 -> 不得包含 dueAt，也不得重写 acceptanceCriteria
  const onlyTitle = buildProjectTaskPatch(task, {
    title: "月度报表核对（更新）",
    description: task.description,
    priority: task.priority,
    dueAtInput: initialDue,
    initialDueAtInput: initialDue,
    criteriaRows: rows,
  });
  assert.equal(onlyTitle.ok, true);
  assert.deepEqual(onlyTitle.patch, { title: "月度报表核对（更新）" });

  // 主动清空 -> 传 dueAt: null
  const cleared = buildProjectTaskPatch(task, {
    title: task.title,
    description: task.description,
    priority: task.priority,
    dueAtInput: "",
    initialDueAtInput: initialDue,
    criteriaRows: rows,
  });
  assert.equal(cleared.ok, true);
  assert.deepEqual(cleared.patch, { dueAt: null });

  // 带显式偏移量 ISO 正常解析
  const explicit = parseLocalDateTimeToIso("2026-12-28T18:00:00+08:00");
  assert.equal(explicit.ok, true);
  if (explicit.ok) assert.equal(explicit.iso, "2026-12-28T10:00:00.000Z");

  // 往返校验拒绝无效日历日期
  const invalidDate = parseLocalDateTimeToIso("2026-02-30T10:00");
  assert.equal(invalidDate.ok, false);
});

test("R03 同名验收条件维持独立 ID，重排/插删/改写文本行为正确", () => {
  const task = makeTask();
  const originalById = new Map(task.acceptanceCriteria.map(item => [item.id, item]));
  let rows = initCriterionRows(task.acceptanceCriteria);
  assert.deepEqual(rows.map(row => row.id), ["c1", "c2"]);

  // 重排不改变 ID
  rows = moveCriterionRow(rows, "c2", "up");
  assert.deepEqual(rows.map(row => row.id), ["c2", "c1"]);

  // 新增行获得独立 ID
  rows = addCriterionRow(rows, "检查导出");
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map(row => row.id)).size, 3);

  // 切换必需标记与删除新增行
  const addedId = rows[2].id;
  rows = toggleCriterionRowRequired(rows, addedId);
  assert.equal(rows[2].required, false);
  rows = removeCriterionRow(rows, addedId);
  assert.equal(rows.length, 2);

  // 改写已验证条件文本 -> 重置为未验证并标记 textModified
  rows = updateCriterionRowText(rows, "c1", "检查 CSV 导出", originalById);
  const edited = rows.find(row => row.id === "c1");
  assert.equal(edited?.status, "unverified");
  assert.deepEqual(edited?.evidenceRefs, []);
  assert.equal(edited?.textModified, true);

  // 改回原文本 -> 恢复原有状态与证据
  rows = updateCriterionRowText(rows, "c1", "检查导出", originalById);
  const restored = rows.find(row => row.id === "c1");
  assert.equal(restored?.status, "verified");
  assert.deepEqual(restored?.evidenceRefs, ["test:1"]);
});

test("R06 已完成任务构建 patch 时绝不提交 acceptanceCriteria", () => {
  const doneTask = makeTask({ status: "done" });
  const initialDue = formatLocalDateTimeInput(doneTask.dueAt);
  const rows = addCriterionRow(initCriterionRows(doneTask.acceptanceCriteria), "追加未验证要求");
  const built = buildProjectTaskPatch(doneTask, {
    title: "新标题",
    description: doneTask.description,
    priority: doneTask.priority,
    dueAtInput: initialDue,
    initialDueAtInput: initialDue,
    criteriaRows: rows,
  });
  assert.equal(built.ok, true);
  assert.deepEqual(built.patch, { title: "新标题" });
  assert.equal("acceptanceCriteria" in built.patch, false);
});
