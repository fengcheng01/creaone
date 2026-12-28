import assert from "node:assert/strict";
import test from "node:test";
import { replyFileCandidate } from "../src/utils/replyFile.ts";

const entry = {
  turnId: "turn-1", finishReason: "stop",
  createdAt: "2026-01-01T12:00:00Z", endedAt: "2026-01-01T12:01:00Z",
};

test("完成回复只取一个明确引用的本地交付文件候选，并携带轮次时间范围", () => {
  const candidate = replyFileCandidate("产物 `installer/工具_10.0.11_x64-setup.exe`，以及 `bin/tool.exe`", entry);
  assert.equal(candidate.path, "installer/工具_10.0.11_x64-setup.exe");
  assert.equal(candidate.start, Date.parse(entry.createdAt));
  assert.equal(candidate.end, Date.parse(entry.endedAt));
  assert.equal(replyFileCandidate("[下载](reports/report.xlsx)", entry).path, "reports/report.xlsx");
});

test("不为失败、未完成、导入历史、普通文本、源码或外部路径发起产物查询", () => {
  for (const changes of [{ finishReason: "aborted" }, { errorMessage: "失败" }, { isStreaming: true },
    { imported: true }, { endedAt: undefined }, { turnId: undefined }]) {
    assert.equal(replyFileCandidate("`out/a.zip`", { ...entry, ...changes }), undefined);
  }
  for (const text of ["out/a.zip", "`src/a.ts`", "[外链](https://example.org/a.zip)", "`C:\\tmp\\a.exe`",
    "`/tmp/file.zip`", "`dir/../outside.zip`", "`\\\\server\\file.zip`"]) {
    assert.equal(replyFileCandidate(text, entry), undefined, text);
  }
});
