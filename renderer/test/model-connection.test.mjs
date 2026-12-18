import assert from "node:assert/strict";
import test from "node:test";
import { sharedConnectionModelError } from "../src/utils/modelConnection.ts";

test("共享连接按连接 ID 区分同一供应商下的不同模型列表", () => {
  const connections = [
    { id: "connection-a", models: ["model-a"] },
    { id: "connection-b", models: ["model-b"] },
  ];
  assert.equal(sharedConnectionModelError(connections, true, "connection-a", "model-a"), null);
  assert.equal(sharedConnectionModelError(connections, true, "connection-b", "model-b"), null);
  assert.match(
    sharedConnectionModelError(connections, true, "connection-b", "model-a") ?? "",
    /已从该连接移除/u
  );
});

test("共享连接区分尚未加载、连接删除和模型失效", () => {
  const connections = [{ id: "connection-a", models: ["model-a"] }];
  assert.match(
    sharedConnectionModelError(connections, false, "connection-a", "model-a") ?? "",
    /暂时无法读取/u
  );
  assert.match(
    sharedConnectionModelError(connections, true, "deleted", "model-a") ?? "",
    /连接已删除/u
  );
  assert.match(
    sharedConnectionModelError(connections, true, "connection-a", "removed") ?? "",
    /已从该连接移除/u
  );
});
