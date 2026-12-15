import assert from "node:assert/strict";
import test from "node:test";
import {
  retentionAttentionTitle,
  retentionItemPreview,
  retentionRunStatus,
} from "../src/utils/storageRetention.ts";

test("存储清理状态将部分完成与已清理、失败明确区分", () => {
  assert.equal(retentionRunStatus("cleaned"), "已清理");
  assert.equal(retentionRunStatus("partial"), "部分完成");
  assert.equal(retentionRunStatus("empty"), "无需清理");
  assert.equal(retentionRunStatus("blocked"), "已阻止");
  assert.equal(retentionRunStatus("failed"), "失败");
  assert.equal(retentionAttentionTitle("partial"), "清理部分完成");
  assert.equal(retentionAttentionTitle("blocked"), "自动清理已安全暂停");
  assert.equal(retentionAttentionTitle("failed"), "自动清理执行失败");
});

test("逐项结果优先展示失败项并保留各组的隐藏数量", () => {
  const item = (path, status) => ({
    area: "exports",
    path,
    status,
    removedFiles: status === "removed" ? 1 : 0,
    removedBytes: status === "removed" ? 12 : 0,
    error: status === "failed" ? "权限不足，无法删除" : null,
  });
  const items = [
    item("f1.xlsx", "failed"),
    item("r1.xlsx", "removed"),
    item("f2.xlsx", "failed"),
    item("r2.xlsx", "removed"),
    item("f3.xlsx", "failed"),
  ];
  const preview = retentionItemPreview(items, 2, 1);
  assert.deepEqual(preview.failed.map(entry => entry.path), ["f1.xlsx", "f2.xlsx"]);
  assert.deepEqual(preview.removed.map(entry => entry.path), ["r1.xlsx"]);
  assert.equal(preview.failedTotal, 3);
  assert.equal(preview.removedTotal, 2);
  assert.equal(preview.hiddenFailed, 1);
  assert.equal(preview.hiddenRemoved, 1);
});

test("空逐项结果不会伪造成功或失败数量", () => {
  assert.deepEqual(retentionItemPreview([]), {
    failed: [],
    removed: [],
    failedTotal: 0,
    removedTotal: 0,
    hiddenFailed: 0,
    hiddenRemoved: 0,
  });
});
