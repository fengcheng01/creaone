import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildProjectActionPresetPreviews,
  clampProjectActionTimeout,
  prepareProjectActionsPayload,
  validateModulePathInput,
  validateTestClassInput
} from "../src/utils/projectActions.ts";

test("项目验证动作校验拒绝越界模块目录与非法测试类名", () => {
  assert.ok(validateModulePathInput("../outside"));
  assert.ok(validateModulePathInput("C:\\temp\\mod"));
  assert.ok(validateModulePathInput("/etc/mod"));
  assert.ok(validateModulePathInput("-DskipTests"));
  assert.ok(validateModulePathInput("one,two"));
  assert.ok(validateModulePathInput("a:b"));
  assert.equal(validateModulePathInput("order-core"), null);
  assert.equal(validateModulePathInput(""), null);

  assert.ok(validateTestClassInput("OrderTest && calc.exe"));
  assert.ok(validateTestClassInput("123Invalid"));
  assert.equal(validateTestClassInput("com.acme.OrderServiceTest#shouldReject"), null);
});

test("项目验证动作预览与表单保存载荷符合契约约束", () => {
  assert.equal(clampProjectActionTimeout(5), 15);
  assert.equal(clampProjectActionTimeout(999), 600);
  assert.equal(clampProjectActionTimeout(undefined), 180);

  const previews = buildProjectActionPresetPreviews(
    "C:\\eclipseNeon4.6\\jdk1.8.0_60",
    "C:\\eclipseNeon4.6\\apache-maven-3.2.5",
    "order-core",
    "com.acme.OrderServiceTest"
  );
  assert.equal(previews.length, 2);
  assert.equal(previews[0].enabled, true);
  assert.match(previews[0].commandPreview, /test-compile -pl order-core -am/);
  assert.equal(previews[1].enabled, true);
  assert.match(previews[1].commandPreview, /-DfailIfNoTests=true -Dtest=com\.acme\.OrderServiceTest -pl order-core/);

  const deniedTrust = prepareProjectActionsPayload({
    trusted: true,
    jdkHome: "",
    mavenHome: "",
    modulePath: "",
    testClass: "OrderTest"
  });
  assert.ok(deniedTrust.error);

  const ok = prepareProjectActionsPayload({
    trusted: true,
    jdkHome: " C:\\jdk8 ",
    mavenHome: " C:\\mvn ",
    modulePath: " order-core ",
    testClass: " OrderTest ",
    timeoutSec: 240
  });
  assert.equal(ok.error, null);
  assert.deepEqual(ok.payload, {
    trusted: true,
    jdkHome: "C:\\jdk8",
    mavenHome: "C:\\mvn",
    modulePath: "order-core",
    testClass: "OrderTest",
    timeoutSec: 240
  });
});
