/**
 * 输入框附件采集、路径解析、URL 构造与事件投影单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyClipboard,
  draftsToAttachmentInputs,
  formatAttachmentSize,
  inferAttachmentName,
  isServerAttachmentId,
  isSupportedImage,
  resolveWorkspaceRelative,
  validateAttachmentSize
} from "../src/utils/attachments.ts";
import { apiClient } from "../src/api/client.ts";
import {
  normalizeEventAttachments,
  projectEventsToChatEntries
} from "../src/utils/harness.ts";

function makeFakeFile(name, type = "", size = 128) {
  return { name, type, size };
}

test("classifyClipboard 能区分剪贴板图片、资源管理器文件与纯文本粘贴", () => {
  assert.deepEqual(classifyClipboard(null), {
    files: [],
    hasImage: false,
    hasText: false
  });

  // 纯文本粘贴：无文件，不拦截默认粘贴
  const textOnly = classifyClipboard({
    items: [{ kind: "string", type: "text/plain" }],
    files: [],
    types: ["text/plain"]
  });
  assert.equal(textOnly.files.length, 0);
  assert.equal(textOnly.hasImage, false);
  assert.equal(textOnly.hasText, true);

  // 截图粘贴（无文件名图片）
  const screenshot = makeFakeFile("", "image/png", 483920);
  const pastedImg = classifyClipboard({
    items: [{ kind: "file", type: "image/png", getAsFile: () => screenshot }],
    files: [screenshot],
    types: ["Files"]
  });
  assert.equal(pastedImg.files.length, 1);
  assert.equal(pastedImg.hasImage, true);
  assert.equal(pastedImg.hasText, false);

  // 资源管理器复制文件（仅通过 data.files 暴露）
  const docFile = makeFakeFile("report.md", "text/markdown", 2048);
  const pastedDoc = classifyClipboard({
    items: [],
    files: [docFile],
    types: ["Files"]
  });
  assert.equal(pastedDoc.files.length, 1);
  assert.equal(pastedDoc.files[0].name, "report.md");
  assert.equal(pastedDoc.hasImage, false);

  // 同时含文本与图片时优先提取图片文件并如实标记 hasText
  const mixed = classifyClipboard({
    items: [
      { kind: "string", type: "text/plain" },
      { kind: "file", type: "image/jpeg", getAsFile: () => makeFakeFile("shot.jpg", "image/jpeg") }
    ]
  });
  assert.equal(mixed.files.length, 1);
  assert.equal(mixed.hasImage, true);
  assert.equal(mixed.hasText, true);
});

test("isSupportedImage 按 MIME 白名单与无 MIME 时的扩展名判定", () => {
  assert.equal(isSupportedImage(makeFakeFile("a.png", "image/png")), true);
  assert.equal(isSupportedImage(makeFakeFile("a.jpg", "image/jpeg")), true);
  assert.equal(isSupportedImage(makeFakeFile("a.webp", "image/webp")), true);
  assert.equal(isSupportedImage(makeFakeFile("a.gif", "image/gif")), true);
  assert.equal(isSupportedImage(makeFakeFile("a.PNG", "")), true);
  assert.equal(isSupportedImage(makeFakeFile("doc.pdf", "application/pdf")), false);
  assert.equal(isSupportedImage(makeFakeFile("fake.png", "text/plain")), false);
  assert.equal(isSupportedImage(makeFakeFile("notes.txt", "")), false);
});

test("inferAttachmentName 保留有效文件名并为无名粘贴项生成时间戳名称", () => {
  const fixedNow = new Date(2025, 5, 13, 10, 10, 10); // 2025-06-13 10:10:10
  assert.equal(
    inferAttachmentName(makeFakeFile("", "image/png"), fixedNow),
    "pasted-20250613-101010.png"
  );
  assert.equal(
    inferAttachmentName(makeFakeFile("blob", "image/jpeg"), fixedNow),
    "pasted-20250613-101010.jpg"
  );
  assert.equal(
    inferAttachmentName(makeFakeFile("  ", "image/webp"), fixedNow),
    "pasted-20250613-101010.webp"
  );
  assert.equal(
    inferAttachmentName(makeFakeFile("architecture.png", "image/png"), fixedNow),
    "architecture.png"
  );
  assert.equal(
    inferAttachmentName(makeFakeFile("design.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"), fixedNow),
    "design.docx"
  );
});

test("formatAttachmentSize 与 validateAttachmentSize 输出规范体积文本与上限校验", () => {
  assert.equal(formatAttachmentSize(0), "0 B");
  assert.equal(formatAttachmentSize(-5), "0 B");
  assert.equal(formatAttachmentSize(512), "512 B");
  assert.equal(formatAttachmentSize(1536), "1.5 KB");
  assert.equal(formatAttachmentSize(24 * 1024), "24 KB");
  assert.equal(formatAttachmentSize(3.5 * 1024 * 1024), "3.5 MB");

  assert.equal(validateAttachmentSize({ size: 5 * 1024 * 1024 }, true).ok, true);
  const bigImg = validateAttachmentSize({ size: 12 * 1024 * 1024 }, true);
  assert.equal(bigImg.ok, false);
  assert.match(bigImg.error ?? "", /图片过大/);

  assert.equal(validateAttachmentSize({ size: 18 * 1024 * 1024 }, false).ok, true);
  const bigFile = validateAttachmentSize({ size: 22 * 1024 * 1024 }, false);
  assert.equal(bigFile.ok, false);
  assert.match(bigFile.error ?? "", /文件过大/);
});

test("resolveWorkspaceRelative 正确解析 Windows 与 POSIX 相对路径并拦截越界", () => {
  // Windows 盘符大小写与反斜杠兼容
  assert.equal(
    resolveWorkspaceRelative("C:\\Work\\CreaOne\\src\\App.tsx", "c:/work/creaone/"),
    "src/App.tsx"
  );
  // POSIX 路径
  assert.equal(
    resolveWorkspaceRelative("/Users/dev/repo/docs/spec.md", "/Users/dev/repo"),
    "docs/spec.md"
  );
  // 同前缀兄弟目录不可误匹配
  assert.equal(
    resolveWorkspaceRelative("C:\\Work\\CreaOne-backup\\src\\a.ts", "C:\\Work\\CreaOne"),
    null
  );
  // `..` 路径穿越拦截
  assert.equal(
    resolveWorkspaceRelative("C:\\Work\\CreaOne\\..\\secret.txt", "C:\\Work\\CreaOne"),
    null
  );
  // 与根目录相同（非文件）返回 null
  assert.equal(
    resolveWorkspaceRelative("/Users/dev/repo", "/Users/dev/repo"),
    null
  );
  // 无工作区根目录时返回 null
  assert.equal(resolveWorkspaceRelative("C:\\Users\\a\\b.png", null), null);
});

test("附件预览先通过鉴权接口换取短时票据，不在资源 URL 中携带通用令牌", async (t) => {
  apiClient.setConfig({
    baseUrl: "http://127.0.0.1:47123/api/v1",
    token: "tok+a/b=c&x?y z"
  });
  t.after(() => apiClient.setConfig({ baseUrl: "", token: "" }));
  let seen;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    seen = { url: String(url), init };
    return new Response(JSON.stringify({
      code: 0,
      data: { tickets: [{ url: "/api/v1/previews/ticket-1", expiresAt: "2026-12-16T12:00:00.000Z" }] }
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  const tickets = await apiClient.previewTickets("sess/01", [
    { kind: "attachment", attachmentId: "aabbccddeeff001122334455" }
  ]);
  assert.equal(seen.url, "http://127.0.0.1:47123/api/v1/sessions/sess%2F01/previews");
  assert.equal(seen.init.method, "POST");
  assert.equal(new Headers(seen.init.headers).get("Authorization"), "Bearer tok+a/b=c&x?y z");
  assert.deepEqual(JSON.parse(seen.init.body), {
    resources: [{ kind: "attachment", attachmentId: "aabbccddeeff001122334455" }]
  });
  assert.deepEqual(tickets, [{
    url: "http://127.0.0.1:47123/api/v1/previews/ticket-1",
    expiresAt: "2026-12-16T12:00:00.000Z"
  }]);
  assert.equal("attachmentUrl" in apiClient, false);
  assert.equal("deliverableUrl" in apiClient, false);
});

test("draftsToAttachmentInputs 与 isServerAttachmentId 正确映射就绪附件", () => {
  assert.equal(isServerAttachmentId("0123456789abcdef01234567"), true);
  assert.equal(isServerAttachmentId("draft-12345"), false);
  assert.equal(isServerAttachmentId("../secret"), false);

  const inputs = draftsToAttachmentInputs([
    {
      id: "0123456789abcdef01234567",
      kind: "image",
      name: "pasted.png",
      mime: "image/png",
      size: 1024,
      status: "ready"
    },
    {
      id: "wsfile-1",
      kind: "file",
      name: "src/main.ts",
      path: "src/main.ts",
      mime: "text/typescript",
      size: 2048,
      status: "ready"
    },
    {
      id: "fedcba9876543210fedcba98",
      kind: "file",
      name: "external.pdf",
      mime: "application/pdf",
      size: 4096,
      status: "ready"
    },
    {
      id: "img-pending",
      kind: "image",
      name: "uploading.png",
      mime: "image/png",
      size: 512,
      status: "uploading"
    }
  ]);

  assert.deepEqual(inputs, [
    { kind: "image", id: "0123456789abcdef01234567" },
    { kind: "file", path: "src/main.ts" },
    { kind: "file", id: "fedcba9876543210fedcba98" }
  ]);

  const invalidReady = draftsToAttachmentInputs([
    {
      id: "img-local-only",
      kind: "image",
      name: "broken.png",
      mime: "image/png",
      size: 128,
      status: "ready"
    },
    {
      id: "file-local-only",
      kind: "file",
      name: "broken.pdf",
      mime: "application/pdf",
      size: 128,
      status: "ready"
    }
  ]);
  assert.deepEqual(invalidReady, []);
});

test("normalizeEventAttachments 与 projectEventsToChatEntries 优先读取 attachments 并过滤非法项且兼容旧 attachedFiles", () => {
  const validImg = {
    id: "0123456789abcdef01234567",
    kind: "image",
    name: "shot.png",
    mime: "image/png",
    size: 4096,
    width: 1280,
    height: 720
  };
  const validFile = {
    id: "fedcba9876543210fedcba98",
    kind: "file",
    name: "src/app.ts",
    path: "src/app.ts",
    mime: "text/plain",
    size: 512
  };
  const filtered = normalizeEventAttachments([
    null,
    { kind: "video", id: "x", name: "a.mp4" },
    { kind: "image", id: "", name: "missing-id.png" },
    validImg,
    validFile
  ]);
  assert.deepEqual(filtered, [validImg, validFile]);

  const entries = projectEventsToChatEntries([
    {
      id: "ev-new",
      sessionId: "s1",
      seq: 1,
      role: "user",
      type: "user_message",
      payload: {
        turnId: "t1",
        content: "看下这张图",
        attachments: [validImg, { kind: "unknown" }],
        attachedFiles: []
      },
      createdAt: "2026-12-07T10:00:00.000Z"
    },
    {
      id: "ev-legacy",
      sessionId: "s1",
      seq: 2,
      role: "user",
      type: "user_message",
      payload: {
        turnId: "t2",
        content: "检查旧格式文件",
        attachedFiles: ["src/index.ts"]
      },
      createdAt: "2026-12-07T10:01:00.000Z"
    }
  ]);

  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0].attachments, [validImg]);
  assert.equal(entries[1].attachments?.length, 1);
  assert.equal(entries[1].attachments?.[0].kind, "file");
  assert.equal(entries[1].attachments?.[0].path, "src/index.ts");
  assert.deepEqual(entries[1].attachedFiles, ["src/index.ts"]);
});
