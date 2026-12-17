/**
 * 项目验证动作前端纯函数辅助（命令预览、输入合法性校验、超时夹取）
 * 与后端 src/tools/project-actions.ts 保持同一规范
 */

import type { ProjectActionPresetSummary, SaveWorkspaceProjectActionsInput } from "../types/contract";

const TEST_CLASS_PATTERN = /^[A-Za-z_][A-Za-z0-9_$.#*,-]{0,255}$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

/** 计划批准时 Maven 仍要求项目信任，npm 以计划卡中的显式勾选作为本次授权。 */
export function isWorkflowValidationPresetAvailable(
  preset: ProjectActionPresetSummary,
  projectTrusted: boolean
) {
  return preset.enabled && (
    projectTrusted || preset.id === "npm_ci" || preset.id === "npm_build" || preset.id === "npm_test"
  );
}

/** 夹取超时时间到 15 ~ 600 秒之间，默认 180 秒 */
export function clampProjectActionTimeout(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 180;
  return Math.max(15, Math.min(600, Math.round(value)));
}

/** 校验可选相对模块目录（与后端 contract.ts 保持一致，禁止越界/绝对路径/符号前缀与多值分隔符） */
export function validateModulePathInput(modulePath: string): string | null {
  const trimmed = modulePath.trim();
  if (!trimmed) return null;
  if (CONTROL_CHAR_PATTERN.test(trimmed)) {
    return "模块目录不能包含控制字符或换行符";
  }
  if (/^[\\/!+?-]/u.test(trimmed)) {
    return "模块目录须填写安全的相对路径，不能以路径分隔符或 -/!/+/? 开头";
  }
  if (/[,:]/u.test(trimmed)) {
    return "模块目录仅支持单个相对模块路径，不能包含逗号或冒号（盘符）";
  }
  if (trimmed.split(/[\\/]/u).includes("..")) {
    return "模块目录不能包含 .. 越界片段";
  }
  return null;
}

/** 校验固定测试类输入格式 */
export function validateTestClassInput(testClass: string): string | null {
  const trimmed = testClass.trim();
  if (!trimmed) return null;
  if (!TEST_CLASS_PATTERN.test(trimmed)) {
    return "测试类名称仅支持字母、数字、点、下划线、$、#、* 与逗号";
  }
  return null;
}

/** 构造前端实时展示的两个受控预设摘要 */
export function buildProjectActionPresetPreviews(
  jdkHome: string,
  mavenHome: string,
  modulePath: string,
  testClass: string
): ProjectActionPresetSummary[] {
  const hasEnv = Boolean(jdkHome.trim() && mavenHome.trim());
  const cleanModule = modulePath.trim();
  const cleanTestClass = testClass.trim();
  const moduleArgs = cleanModule ? ` -pl ${cleanModule}` : "";
  const compileModuleArgs = cleanModule ? ` -pl ${cleanModule} -am` : "";

  return [
    {
      id: "compile",
      label: "编译（test-compile）",
      description: "验证主代码与测试代码可通过 JDK 8 编译，不运行单元测试。",
      commandPreview: `mvn -B -Dstyle.color=never test-compile${compileModuleArgs}`,
      enabled: hasEnv
    },
    {
      id: "test_class",
      label: "运行指定测试类（test）",
      description: "强制启用 failIfNoTests=true，仅运行预设中固定的测试类/方法。",
      commandPreview: `mvn -B -Dstyle.color=never test -DfailIfNoTests=true -Dtest=${cleanTestClass || "<未配置测试类>"}${moduleArgs}`,
      enabled: hasEnv && Boolean(cleanTestClass)
    }
  ];
}

/** 提交保存前的表单归一化与前端校验 */
export function prepareProjectActionsPayload(
  form: SaveWorkspaceProjectActionsInput
): { error: string; payload: null } | { error: null; payload: SaveWorkspaceProjectActionsInput } {
  const jdkHome = form.jdkHome.trim();
  const mavenHome = form.mavenHome.trim();
  const modulePath = (form.modulePath ?? "").trim();
  const testClass = (form.testClass ?? "").trim();

  if (jdkHome.includes("\0") || /[\r\n]/u.test(jdkHome)) {
    return { error: "JDK 8 目录包含非法控制字符", payload: null };
  }
  if (mavenHome.includes("\0") || /[\r\n]/u.test(mavenHome)) {
    return { error: "Maven 目录包含非法控制字符", payload: null };
  }
  const moduleErr = validateModulePathInput(modulePath);
  if (moduleErr) return { error: moduleErr, payload: null };
  const testErr = validateTestClassInput(testClass);
  if (testErr) return { error: testErr, payload: null };
  if (form.trusted && (!jdkHome || !mavenHome)) {
    return { error: "启用项目信任前，请先填写有效的 JDK 8 与 Maven 路径", payload: null };
  }

  return {
    error: null,
    payload: {
      trusted: Boolean(form.trusted),
      jdkHome,
      mavenHome,
      modulePath,
      testClass,
      timeoutSec: clampProjectActionTimeout(form.timeoutSec)
    }
  };
}
