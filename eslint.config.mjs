import tsParser from '@typescript-eslint/parser';

// 模块依赖边界（docs/DESIGN.md 3.3）：后端依赖只能自下而上（shared ← platform ← storage ← tools ← runtime），
// 且不感知桌面宿主与前端；前端只能以类型引用共享契约，不直接使用 Node 内置模块。
// group 匹配静态 import / export，dynamic 匹配动态 import()；两者描述同一条边界。
const noHost = {
  group: ['electron', 'electron/*', '**/../electron/**', '**/../renderer/**'],
  dynamic: String.raw`^(?:electron(?:\/|$))|(?:^|\/)\.\.\/(?:electron|renderer)\/`,
  message: 'src/ 下的后端代码不得依赖 electron/ 或 renderer/，桌面能力经 HostBridge 注入。',
};
const noRuntime = allowTypes => ({
  group: ['**/../runtime/**'],
  dynamic: String.raw`(?:^|\/)\.\.\/runtime\/`,
  allowTypeImports: allowTypes,
  message: '后端依赖只能自下而上，下层不得依赖 src/runtime。',
});
const contractOnly = {
  group: ['node:*', '**/../platform/**', '**/../storage/**', '**/../tools/**'],
  dynamic: String.raw`^node:|(?:^|\/)\.\.\/(?:platform|storage|tools)\/`,
  message: 'src/shared 只放共享契约，不得导入 Node 内置模块或其他后端层。',
};
const frontendOnly = {
  group: ['node:*', 'electron', 'electron/*', '**/../electron/**'],
  dynamic: String.raw`^(?:node:|electron(?:\/|$))`,
  message: '前端不得直接使用 Node 内置模块或 Electron，数据读写经 HTTP/SSE 与 preload 桥完成。',
};
const restrict = boundaries => ({
  'no-restricted-imports': ['error', { patterns: boundaries.map(({ dynamic, ...pattern }) => pattern) }],
  'no-restricted-syntax': ['error', ...boundaries.map(({ dynamic, message }) => ({
    selector: String.raw`ImportExpression[source.value=/${dynamic}/]`, message,
  }))],
});

export default [
  { ignores: ['electron/dist/', 'renderer/dist/'] },
  {
    files: ['**/*.{ts,tsx,cts}'],
    languageOptions: { parser: tsParser },
  },
  {
    files: ['**/*.{js,mjs,cjs,ts,tsx,cts}'],
    rules: {
      'no-constant-binary-expression': 'error',
      'no-debugger': 'error',
      'no-dupe-keys': 'error',
      'no-duplicate-case': 'error',
      'no-self-assign': 'error',
      'no-sparse-arrays': 'error',
      'no-unreachable': 'error',
      'no-unsafe-finally': 'error',
    },
  },
  {
    files: ['common/**/*.ts'],
    rules: restrict([noHost, frontendOnly, {
      group: ['**/../src/**', 'react', 'react/*'],
      dynamic: String.raw`(?:^|\/)\.\.\/src\/|^react(?:\/|$)`,
      allowTypeImports: true,
      message: 'common 仅放跨端纯函数，对后端只能引用类型。',
    }]),
  },
  { files: ['src/**/*.{ts,tsx,cts}'], rules: restrict([noHost]) },
  // 下层对 runtime 只允许类型引用，避免把编排层拖进存储与工具层形成循环依赖。
  {
    files: ['src/{shared,platform,storage,tools}/**/*.{ts,tsx,cts}'],
    rules: restrict([noHost, noRuntime(true)]),
  },
  { files: ['src/shared/**/*.{ts,tsx,cts}'], rules: restrict([noHost, noRuntime(false), contractOnly]) },
  {
    files: ['renderer/src/**/*.{ts,tsx,cts}'],
    rules: {
      ...restrict([{
        group: ['**/../src/**'],
        dynamic: String.raw`(?:^|\/)\.\.\/src\/`,
        allowTypeImports: true,
        message: '前端只能以 `import type` 引用共享契约，不得在运行时依赖后端代码。',
      }, frontendOnly]),
      'no-restricted-globals': ['error',
        { name: 'alert', message: 'Electron 渲染层请使用应用内弹窗替代 alert。' },
        { name: 'confirm', message: '请使用 appDialog.confirmAction 替代原生 confirm。' },
        { name: 'prompt', message: 'Electron 不支持 window.prompt，请使用 appDialog.promptInput 或 chooseOption。' },
      ],
      'no-restricted-syntax': ['error',
        {
          selector: String.raw`ImportExpression[source.value=/(?:^|\/)\.\.\/src\//]`,
          message: '前端只能以 `import type` 引用共享契约，不得在运行时依赖后端代码。',
        },
        {
          selector: String.raw`ImportExpression[source.value=/^(?:node:|electron(?:\/|$))/]`,
          message: '前端不得直接使用 Node 内置模块或 Electron，数据读写经 HTTP/SSE 与 preload 桥完成。',
        },
        {
          selector: `MemberExpression[object.name=/^(?:window|globalThis|self)$/][property.name=/^(?:alert|confirm|prompt)$/]`,
          message: 'Electron 渲染层禁止调用原生 alert / confirm / prompt，请改用 utils/appDialog。',
        },
      ],
    },
  },
  {
    files: ['renderer/src/**/*.{ts,tsx,cts}'],
    ignores: ['renderer/src/types/contract.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          {
            group: ['**/../src/shared/contract', '**/../src/shared/contract.ts', '**/src/shared/contract', '**/src/shared/contract.ts'],
            message: '请统一从 renderer/src/types/contract 引入共享契约类型，避免绕过单一出口。',
          },
          {
            group: ['**/../src/**'],
            allowTypeImports: true,
            message: '前端只能以 `import type` 引用共享契约，不得在运行时依赖后端代码。',
          },
          (({ dynamic: _dynamic, ...pattern }) => pattern)(frontendOnly),
        ],
      }],
    },
  },
];
