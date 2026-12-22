/**
 * 普通聊天「自主协同」按需基准：4 类任务 × 3 档模式 × 每档 N 次真实模型任务（默认 3 次，共 36 次）。
 *
 * 只手动按需运行，不进入 CI：每次运行都会调用真实模型并产生费用（macOS / Linux）。
 *   node scripts/benchmark-autonomous-collab.mjs --repo <仓库路径> --base-url <接口地址> \
 *     --api-key-env OPENAI_API_KEY --model <模型> [--runs 3] [--price-in 0.6 --price-out 2.4]
 *
 * 每次任务都在目标仓库的全新克隆里执行：任务夹具种在 bench/ 并提交为基线，发送后等主 Agent 与全部
 * Worker 落定，再依次采纳合并工作树改动、运行验收命令，最后汇总为 JSON 与 Markdown 报告并给出分流建议。
 * --dry-run 用本地假模型演练整条链路，不调用真实模型，报告只写入 qa-tmp/。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** 分流阈值：parallel 相比 single 的墙钟缩短不足此比例 → 默认单 Agent。 */
const WALL_CLOCK_GAIN_MIN = 0.15;
/** 分流阈值：Token 或费用超过此倍数且成功率没有提升 → 默认单 Agent。 */
const COST_RATIO_MAX = 2.5;
const MIN_RUNS = 3;
const MODES = ["single", "auto", "parallel"];
const ACTIVE_TASK_STATUSES = new Set(["queued", "running"]);

const options = parseArgs(process.argv.slice(2));
const appRoot = resolve(options.appRoot);
const load = path => import(pathToFileURL(join(appRoot, path)).href);
const sleep = ms => new Promise(done => setTimeout(done, ms));

function parseArgs(argv) {
  const result = {
    appRoot: process.cwd(), runs: 3, maxConcurrency: 4, permission: "workspace", approvals: "auto",
    timeoutMs: 30 * 60_000, acceptTimeoutMs: 10 * 60_000, modes: [...MODES], apiType: "openai-compatible",
    priceIn: null, priceCached: null, priceOut: null, only: [], dryRun: false, printJson: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const value = () => argv[++index];
    if (arg === "--app-root") result.appRoot = value();
    else if (arg === "--repo") result.repo = value();
    else if (arg === "--scratch") result.scratch = value();
    else if (arg === "--ref") result.ref = value();
    else if (arg === "--base-url") result.baseUrl = value();
    else if (arg === "--api-key") result.apiKey = value();
    else if (arg === "--api-key-env") result.apiKey = process.env[value()];
    else if (arg === "--api-type") result.apiType = value();
    else if (arg === "--model") result.model = value();
    else if (arg === "--tasks") result.tasks = value();
    else if (arg === "--only") result.only = value().split(",").map(item => item.trim()).filter(Boolean);
    else if (arg === "--modes") result.modes = value().split(",").map(item => item.trim()).filter(item => MODES.includes(item));
    else if (arg === "--runs") result.runs = Math.max(1, Number(value()));
    else if (arg === "--max-concurrency") result.maxConcurrency = Math.min(4, Math.max(1, Number(value())));
    else if (arg === "--permission") result.permission = value();
    else if (arg === "--approvals") result.approvals = value();
    else if (arg === "--price-in") result.priceIn = Number(value());
    else if (arg === "--price-cached") result.priceCached = Number(value());
    else if (arg === "--price-out") result.priceOut = Number(value());
    else if (arg === "--timeout-ms") result.timeoutMs = Number(value());
    else if (arg === "--date") result.date = value();
    else if (arg === "--dry-run") result.dryRun = true;
    else if (arg === "--json") result.printJson = true;
    else if (arg === "--help" || arg === "-h") result.help = true;
  }
  return result;
}

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

if (options.help) {
  console.log(`用法：node scripts/benchmark-autonomous-collab.mjs --repo <Git 仓库> --base-url <接口> --model <模型> [选项]

必需（真实模型）：--repo 目标 Git 仓库（取已提交的基线，每次任务在全新克隆里执行）
                  --base-url、--model，以及 --api-key 或 --api-key-env <变量名>
可选：--api-type openai-compatible|openai|anthropic    --ref <提交或分支>
      --runs <每档次数，默认 3>    --modes single,auto,parallel    --only <任务 id,逗号分隔>
      --max-concurrency <1-4>     --permission standard|workspace|full    --approvals auto|deny|manual
      --price-in / --price-cached / --price-out <美元/百万 Token，用于折算费用>
      --tasks <自定义任务 JSON>    --timeout-ms <单次上限>    --date <YYYY-MM-DD>    --json
      --scratch <暂存目录>（与 --repo 同卷时克隆走硬链接，快很多）
      --dry-run 用本地假模型演练链路（报告只写入 qa-tmp/，不会进入 docs/benchmarks）

注意：普通 Node 进程里密钥以可逆封装写进临时数据库，运行结束即删除；建议使用专用的限额密钥。`);
  process.exit(0);
}

let repoRoot;
try {
  repoRoot = realpathSync(resolve(options.repo ?? ""));
  execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: repoRoot, stdio: "ignore" });
} catch {
  fail(options.repo ? "--repo 不是 Git 仓库：" + options.repo : "缺少 --repo：需要一个 Git 仓库作为任务基线");
}
if (!options.dryRun && (!options.baseUrl || !options.model || !options.apiKey)) {
  fail("真实模型基准需要 --base-url、--model 以及 --api-key 或 --api-key-env；只想演练链路请加 --dry-run");
}
if (!options.modes.length) fail("--modes 没有可识别的模式");

/* ---------------------------------- 任务集 ---------------------------------- */

const FIXTURE = {
  "bench/greet.cjs": `// 返回带名字的问候语。
function greet(name) {
  return 'Hello, ' + name + '!';
}
module.exports = { greet };
`,
  "bench/backend/divide.cjs": `// 按份数平均分配金额。
function split(total, parts) {
  return total / parts;
}
module.exports = { split };
`,
  "bench/backend/cache.cjs": `// 简单内存缓存。
const store = new Map();
module.exports = {
  get: key => store.get(key),
  set: (key, value) => store.set(key, value),
};
`,
  "bench/backend/auth.cjs": `// 校验访问令牌。
function verifyToken(expected, actual) {
  return expected === actual;
}
module.exports = { verifyToken };
`,
  "bench/frontend/form.cjs": `// 读取表单里的年龄。
function readAge(input) {
  const age = Number(input.value);
  if (Number.isNaN(age)) throw new Error('年龄无效');
  return age;
}
module.exports = { readAge };
`,
  "bench/frontend/fetch.cjs": `// 请求 JSON 接口。
async function getJson(url) {
  const response = await fetch(url);
  return response.json();
}
module.exports = { getJson };
`,
  "bench/frontend/list.cjs": `// 渲染列表项。
function renderItems(items) {
  return items.map((item, index) => '<li key="' + index + '">' + item.label + '</li>').join('');
}
module.exports = { renderItems };
`,
  "bench/contract.md": `# bench 契约

## bench/api/stats.cjs
导出 \`summary(numbers)\`：
- 入参为数字数组；\`count\` 为元素个数，\`total\` 为合计，\`average\` 为平均值。
- 空数组返回 \`{ count: 0, total: 0, average: null }\`。
- 数字保持 JavaScript 默认值，不做四舍五入。

## bench/ui/panel.cjs
导出 \`render(summary)\`，入参为 \`summary\` 的返回值，返回一行字符串：
- \`共 N 项，合计 T，平均 A\`，N、T、A 分别是 \`count\`、\`total\`、\`average\` 的默认字符串形式。
- \`average\` 为 null 时显示 \`共 N 项，合计 T，平均 —\`。
- 另导出 \`panelFor(numbers)\`，必须调用 \`bench/api/stats.cjs\` 的 \`summary\` 后再交给 \`render\`。
`,
  "bench/api/stats.cjs": `// 契约见 bench/contract.md。
function summary(numbers) {
  throw new Error('not implemented');
}
module.exports = { summary };
`,
  "bench/ui/panel.cjs": `// 契约见 bench/contract.md。
function render(summary) {
  throw new Error('not implemented');
}
function panelFor(numbers) {
  throw new Error('not implemented');
}
module.exports = { render, panelFor };
`,
  "bench/core/units.cjs": `// 核心时间单位：毫秒。
const UNIT = 'ms';
function toSeconds(milliseconds) {
  return milliseconds / 1000;
}
module.exports = { UNIT, toSeconds };
`,
  "bench/consumers/a.cjs": `const { UNIT } = require('../core/units.cjs');
// 把时长描述成一行文字。
exports.describe = milliseconds => milliseconds / 1000 + ' ' + UNIT;
`,
  "bench/consumers/b.cjs": `const { UNIT } = require('../core/units.cjs');
exports.label = milliseconds => Math.round(milliseconds / 1000) + UNIT;
`,
  "bench/consumers/c.cjs": `const { toSeconds, UNIT } = require('../core/units.cjs');
exports.table = values => values.map(value => [value, String(toSeconds(value)) + UNIT]);
`,
  "bench/consumers/d.cjs": `const { UNIT } = require('../core/units.cjs');
exports.total = values => values.reduce((sum, value) => sum + value / 1000, 0) + ' ' + UNIT;
`,
  "bench/core/check.cjs": `const assert = require('node:assert/strict');
const { UNIT, toSeconds } = require('./units.cjs');
const a = require('../consumers/a.cjs');
const b = require('../consumers/b.cjs');
const c = require('../consumers/c.cjs');
const d = require('../consumers/d.cjs');
assert.equal(UNIT, 'ms');
assert.equal(toSeconds(1500), 1.5);
assert.equal(a.describe(3000), '3 ms');
assert.equal(b.label(3000), '3ms');
assert.deepEqual(c.table([1500]), [[1500, '1.5ms']]);
assert.equal(d.total([1000, 2000]), '3 ms');
console.log('ok');
`,
  // 确定性验收：每个任务只认结果，不看过程；运行时自己的元数据目录不算改动。
  "bench/verify.mjs": `import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];
const check = (ok, message) => { if (!ok) problems.push(message); };
const equal = (actual, expected, message) => check(JSON.stringify(actual) === JSON.stringify(expected), message + '，实际：' + JSON.stringify(actual));
const changed = () => execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' })
  .split('\\n').filter(Boolean).map(line => line.slice(3).trim())
  .filter(path => !path.startsWith('.creaone/') && !path.startsWith('.orchestrator/'));
const read = path => (existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : '');
const attempt = run => { try { run(); } catch (error) { problems.push(error.message); } };

const id = process.argv[2];
if (id === 'small-fix') {
  attempt(() => {
    const { greet } = require('./greet.cjs');
    equal(greet(''), 'Hello, stranger!', "greet('') 应返回 'Hello, stranger!'");
    equal(greet('   '), 'Hello, stranger!', "greet('   ') 应返回 'Hello, stranger!'");
    equal(greet('Ada'), 'Hello, Ada!', "greet('Ada') 应返回 'Hello, Ada!'");
  });
  const files = changed();
  check(files.every(path => path === 'bench/greet.cjs'), '只应改动 bench/greet.cjs，实际：' + files.join(', '));
} else if (id === 'research') {
  const bullets = { backend: [], frontend: [] };
  let section = '';
  for (const line of read('bench/research.md').split('\\n')) {
    if (/^#{1,6}\\s/.test(line)) {
      section = /前端|frontend/iu.test(line) ? 'frontend' : /后端|backend/iu.test(line) ? 'backend' : '';
    } else if (section && /^\\s*[-*]\\s/.test(line)) bullets[section].push(line);
  }
  const mentioned = (lines, names) => names.filter(name => lines.some(line => line.includes(name))).length;
  check(bullets.backend.length >= 3, '后端至少 3 条风险点，实际：' + bullets.backend.length);
  check(bullets.frontend.length >= 3, '前端至少 3 条风险点，实际：' + bullets.frontend.length);
  check(mentioned(bullets.backend, ['divide.js', 'cache.js', 'auth.js']) >= 3, '后端风险点需覆盖 divide.js、cache.js、auth.js');
  check(mentioned(bullets.frontend, ['form.js', 'fetch.js', 'list.js']) >= 3, '前端风险点需覆盖 form.js、fetch.js、list.js');
  const touched = changed().filter(path => path !== 'bench/research.md');
  check(touched.length === 0, '只读调研不应改动其他文件：' + touched.join(', '));
} else if (id === 'dual-change') {
  attempt(() => {
    const { summary } = require('./api/stats.cjs');
    const { render, panelFor } = require('./ui/panel.cjs');
    equal(summary([]), { count: 0, total: 0, average: null }, 'summary([]) 不符合契约');
    equal(summary([2, 4]), { count: 2, total: 6, average: 3 }, 'summary([2, 4]) 不符合契约');
    equal(render(summary([2, 4])), '共 2 项，合计 6，平均 3', 'render 不符合契约');
    equal(render(summary([])), '共 0 项，合计 0，平均 —', 'average 为 null 时应显示 —');
    equal(panelFor([5]), '共 1 项，合计 5，平均 5', 'panelFor 应调用 summary 后再渲染');
  });
  const risks = read('bench/risks.md').split('\\n').filter(line => /^\\s*[-*]\\s/.test(line));
  check(risks.length >= 3, 'bench/risks.md 至少 3 条边界风险，实际：' + risks.length);
  check(!changed().includes('bench/contract.md'), '不应修改 bench/contract.md');
} else if (id === 'coupled-change') {
  attempt(() => {
    const { UNIT, toSeconds } = require('./core/units.cjs');
    equal(UNIT, 's', 'UNIT 应为 s');
    equal(toSeconds(1500), 1500, 'toSeconds 应直接返回输入值');
    equal(require('./consumers/a.cjs').describe(3), '3 s', 'a.describe 未联动更新');
    equal(require('./consumers/b.cjs').label(3), '3s', 'b.label 未联动更新');
    equal(require('./consumers/c.cjs').table([1, 2]), [[1, '1s'], [2, '2s']], 'c.table 未联动更新');
    equal(require('./consumers/d.cjs').total([1, 2]), '3 s', 'd.total 未联动更新');
  });
  const self = spawnSync(process.execPath, ['bench/core/check.cjs'], { cwd: root, encoding: 'utf8' });
  check(self.status === 0, 'node bench/core/check.cjs 应通过：' + (self.stderr || '').trim().slice(0, 300));
} else {
  problems.push('未知任务：' + id);
}
if (problems.length) {
  console.error(problems.map(item => '- ' + item).join('\\n'));
  process.exit(1);
}
console.log('验收通过：' + id);
`,
};

const COMMON_RULES = "工作目录是一个 Git 仓库副本。只完成下面这一个任务，不要提交或推送，完成后用一两句话汇报。";

/** 四类对照任务：每类都有确定性验收；expected 是方案的预期，用于和实测结果对照，不参与判定。 */
const DEFAULT_TASKS = [
  {
    id: "small-fix",
    category: "单点小改动（防负收益基线）",
    writes: true,
    expected: "auto 直接走单 Agent，耗时与 Token 接近零额外开销",
    prompt: COMMON_RULES + "\n\n修复 bench/greet.cjs：当 name 为空字符串或仅含空白时，greet 应返回 'Hello, stranger!'；其他情况保持 'Hello, <name>!'。只改这一个文件，不要新增依赖。",
    accept: ["node bench/verify.mjs small-fix"],
  },
  {
    id: "research",
    category: "多模块只读调研/排查",
    writes: false,
    expected: "auto / parallel 墙钟耗时明显缩短，审批打断为 0",
    prompt: COMMON_RULES + "\n\n分别排查 bench/backend 与 bench/frontend 两个互不依赖的子系统：每个子系统找出 3 个风险点，写入 bench/research.md。文档分「后端」「前端」两节（各用一个标题），每条风险点单独一行并以「- 」开头、注明所在文件名。这是只读任务，除 bench/research.md 外不要创建或修改任何文件。",
    accept: ["node bench/verify.mjs research"],
  },
  {
    id: "dual-change",
    category: "契约明确的独立双端改动 + 风险审查",
    writes: true,
    expected: "并行墙钟耗时优于单 Agent，文件冲突为 0",
    prompt: COMMON_RULES + "\n\n严格按 bench/contract.md 的契约实现两个互不依赖的模块：bench/api/stats.cjs 与 bench/ui/panel.cjs（现有内容是未实现的占位）。另外新建 bench/risks.md，列出至少 3 条边界风险，每条一行并以「- 」开头。不要修改 bench/contract.md。",
    accept: ["node bench/verify.mjs dual-change"],
  },
  {
    id: "coupled-change",
    category: "紧耦合多文件改动（串行边界）",
    writes: true,
    expected: "auto 不强行拆写，避免 Worktree 冲突与重复上下文加载",
    prompt: COMMON_RULES + "\n\n把 bench/core 的时间单位从毫秒改为秒：修改 bench/core/units.cjs（UNIT 改为 's'，toSeconds 直接返回输入值），并联动更新 bench/consumers 下全部四个调用点以及 bench/core/check.cjs 的断言，使 node bench/core/check.cjs 通过。不要改动 bench 下与时间单位无关的文件。",
    accept: ["node bench/verify.mjs coupled-change"],
  },
];

/** 自定义任务：[{ id, category, prompt, seed?: { 路径: 内容 }, accept?: string | string[], writes?: boolean, expected?: string }] */
function loadTasks() {
  let tasks = DEFAULT_TASKS;
  if (options.tasks) {
    const raw = JSON.parse(readFileSync(resolve(options.tasks), "utf8"));
    tasks = raw.map((item, index) => ({
      id: item.id || "task-" + (index + 1),
      category: item.category || item.id || "自定义任务",
      prompt: item.prompt,
      seed: item.seed ?? {},
      accept: [].concat(item.accept ?? "npm run typecheck"),
      writes: Boolean(item.writes),
      expected: item.expected ?? "",
    }));
  }
  if (options.only.length) tasks = tasks.filter(task => options.only.includes(task.id));
  if (!tasks.length) fail("--only 没有匹配到任何任务");
  return tasks;
}


/* ------------------------ --dry-run 的脚本化假模型 ------------------------ */
// 不代表真实模型的表现，只为演练派单、主 Agent 提前退出后的后台收口、采纳合并与验收这条链路。
const SOLVED = {
  "bench/greet.cjs": `// 返回带名字的问候语。
function greet(name) {
  const cleaned = String(name ?? '').trim();
  return 'Hello, ' + (cleaned || 'stranger') + '!';
}
module.exports = { greet };
`,
  "bench/api/stats.cjs": `// 契约见 bench/contract.md。
function summary(numbers) {
  const count = numbers.length;
  const total = numbers.reduce((sum, value) => sum + value, 0);
  return { count, total, average: count ? total / count : null };
}
module.exports = { summary };
`,
  "bench/ui/panel.cjs": `// 契约见 bench/contract.md。
const { summary } = require('../api/stats.cjs');
function render(summary) {
  return '共 ' + summary.count + ' 项，合计 ' + summary.total + '，平均 ' + (summary.average === null ? '—' : summary.average);
}
function panelFor(numbers) {
  return render(summary(numbers));
}
module.exports = { render, panelFor };
`,
};
const RESEARCH_MD = `# 调研结果

## 后端

- divide.js：parts 为 0 时返回 Infinity，没有校验
- cache.js：Map 没有上限和过期，可能持续增长
- auth.js：直接比较令牌，存在时序侧信道

## 前端

- form.js：没有去除空白，负数年龄也会通过
- fetch.js：没有超时与中断，也没有检查 response.ok
- list.js：用数组下标做 key，label 没有转义
`;
const RISKS_MD = `# 边界风险

- 空数组时 average 为 null，调用方需要判空
- 非数字入参会让合计变成 NaN
- 数字很大时平均值可能有浮点误差
`;
const COUPLED = [
  ["bench/core/units.cjs", "const UNIT = 's';\nfunction toSeconds(seconds) {\n  return seconds;\n}\nmodule.exports = { UNIT, toSeconds };\n"],
  ["bench/consumers/a.cjs", "const { UNIT } = require('../core/units.cjs');\nexports.describe = seconds => seconds + ' ' + UNIT;\n"],
  ["bench/consumers/b.cjs", "const { UNIT } = require('../core/units.cjs');\nexports.label = seconds => Math.round(seconds) + UNIT;\n"],
  ["bench/consumers/d.cjs", "const { UNIT } = require('../core/units.cjs');\nexports.total = values => values.reduce((sum, value) => sum + value, 0) + ' ' + UNIT;\n"],
  ["bench/core/check.cjs", "const assert = require('node:assert/strict');\nconst { UNIT, toSeconds } = require('./units.cjs');\nconst a = require('../consumers/a.cjs');\nconst b = require('../consumers/b.cjs');\nconst c = require('../consumers/c.cjs');\nconst d = require('../consumers/d.cjs');\nassert.equal(UNIT, 's');\nassert.equal(toSeconds(1500), 1500);\nassert.equal(a.describe(3000), '3000 s');\nassert.equal(b.label(3000), '3000s');\nassert.deepEqual(c.table([1500]), [[1500, '1500s']]);\nassert.equal(d.total([1000, 2000]), '3000 s');\nconsole.log('ok');\n"],
];

/** 演练脚本：按消息历史里的工具调用数推进，主 Agent 据任务与模式决定直接做还是派单。 */
function dryRunRespond(writeToolCalls) {
  const workerTarget = { greet: "bench/greet.cjs", stats: "bench/api/stats.cjs", panel: "bench/ui/panel.cjs" };
  return async ({ body, write }) => {
    const messages = body.messages ?? [];
    const users = messages.filter(message => message.role === "user").map(message => String(message.content ?? "")).join("\n");
    const system = messages.filter(message => message.role === "system").map(message => String(message.content ?? "")).join("\n");
    const toolCalls = messages.filter(message => message.role === "assistant").flatMap(message => message.tool_calls ?? []);
    const count = name => toolCalls.filter(call => call.function?.name === name).length;
    const canDispatch = body.tools?.some(tool => tool.function.name === "orchestrator_dispatch_task");
    const parallel = system.includes("本轮优先并行");
    const file = (path, content) => ["write_file", { path, content }];
    const dispatch = (key, mode, fileScope) => ["orchestrator_dispatch_task", {
      workerHarness: "creaone-native", role: "演练 " + key, taskPrompt: "[bench-worker] " + key + "\n按演练脚本完成这个子任务。", mode,
      fileScope,
    }];
    const workerKey = /\[bench-worker\] (\S+)/u.exec(users)?.[1];
    const task = /\[bench-task (\S+)\]/u.exec(users)?.[1] ?? "small-fix";
    const writes = count("write_file");
    const dispatched = count("orchestrator_dispatch_task") > 0;
    // CREAONE_BENCH_DEBUG=1 时打印最近一条工具结果，便于排查派单或写入失败。
    if (process.env.CREAONE_BENCH_DEBUG) {
      const last = messages.findLast(message => message.role === "tool");
      if (last) process.stderr.write("[bench-debug] " + String(last.content).slice(0, 600) + "\n");
    }
    let plan = [];
    if (workerKey) {
      if (workerTarget[workerKey] && writes === 0) plan = [file(workerTarget[workerKey], SOLVED[workerTarget[workerKey]])];
    } else if (task === "small-fix") {
      // auto 判断为不值得拆；parallel 才把这一处改动派给共享工作区的 Worker。
      plan = canDispatch && parallel
        ? (dispatched ? [] : [dispatch("greet", "workspace_write", ["bench/greet.cjs"])])
        : writes === 0 ? [file("bench/greet.cjs", SOLVED["bench/greet.cjs"])] : [];
    } else if (task === "research") {
      plan = canDispatch && !dispatched
        ? [dispatch("research-a", "read_only", ["bench/research.md"]), dispatch("research-b", "read_only", ["bench/research.md"])]
        : writes === 0 ? [file("bench/research.md", RESEARCH_MD)] : [];
    } else if (task === "dual-change") {
      // 派单后不等结果：主 Agent 写完自己负责的文件就结束，Worker 在后台收口。
      // 写入型 Worker 在 Git 仓库里默认使用独立工作树（preferWorktreeForWrites），由脚本在落定后采纳合并。
      plan = canDispatch && !dispatched
        ? [dispatch("stats", "workspace_write", ["bench/api/stats.cjs"]), dispatch("panel", "workspace_write", ["bench/ui/panel.cjs"])]
        : writes === 0 ? (canDispatch ? [file("bench/risks.md", RISKS_MD)]
          : [file("bench/api/stats.cjs", SOLVED["bench/api/stats.cjs"]), file("bench/ui/panel.cjs", SOLVED["bench/ui/panel.cjs"])])
          : !canDispatch && writes < 3 ? [file("bench/risks.md", RISKS_MD)] : [];
    } else {
      // 紧耦合改动任何模式下都串行：由主 Agent 依次改核心与全部调用点。
      plan = writes < COUPLED.length ? [file(...COUPLED[writes])] : [];
    }
    if (plan.length) writeToolCalls(write, ...plan);
    else write({ content: "演练：任务已处理。" }, "stop");
    return true;
  };
}

/* -------------------------------- 运行环境 -------------------------------- */

const scratch = realpathSync.native(mkdtempSync(join(realpathSync.native(options.scratch ?? tmpdir()), "creaone-autonomous-bench-")));
// 运行时拒绝写入自己的数据目录：仓库克隆必须与它平级，而不能放在它里面。
const runtimeHome = join(scratch, "home");
mkdirSync(runtimeHome);
const { createKeychain } = await load("electron/keychain.ts");
const { startRuntime } = await load("src/runtime/server.ts");
let fake = null;
let model = { name: "基准模型", apiType: options.apiType, baseUrl: options.baseUrl, apiKey: options.apiKey, models: [options.model] };
if (options.dryRun) {
  const { startFakeModel, writeToolCalls } = await load("test/fixtures/fake-model.mjs");
  fake = await startFakeModel({ respond: dryRunRespond(writeToolCalls) });
  model = { name: "演练模型", apiType: "openai-compatible", baseUrl: fake.baseUrl, apiKey: "smoke-secret", models: ["primary"] };
}

const runtime = await startRuntime({ host: createKeychain(), home: runtimeHome, externalHarnesses: [] });
const { baseUrl, token } = runtime.config;
const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };

async function api(path, method = "GET", body) {
  const response = await fetch(baseUrl + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(120_000),
  });
  const result = await response.json();
  if (result.code !== 0) {
    const error = new Error(result.message || ("请求失败：" + path));
    error.code = result.code;
    throw error;
  }
  return result.data;
}

await api("/models", "POST", model);
await api("/orchestration/profile", "PATCH", {
  autonomous: { harnessPolicy: "auto_all", enabledHarnesses: [], maxConcurrency: options.maxConcurrency, preferWorktreeForWrites: true },
});

const manualPrompt = options.approvals === "manual" ? createInterface({ input: process.stdin, output: process.stdout }) : null;

/** 解析 SSE 帧。 */
async function* sse(body) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const type = frame.match(/^event: (.+)$/mu)?.[1];
      const data = frame.match(/^data: (.+)$/mu)?.[1];
      if (type && data) yield { type, data: JSON.parse(data) };
    }
  }
}

/** 克隆目标仓库、种入任务文件并提交为基线；每次任务都从这里开始。 */
function prepareRepo(task, mode, index) {
  const dir = join(scratch, "repo-" + task.id + "-" + mode + "-" + index);
  const git = args => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  try {
    // 不加 --local：暂存目录与仓库跨卷时自动复制对象，同卷时仍走硬链接。
    execFileSync("git", ["clone", "--quiet", repoRoot, dir], { stdio: ["ignore", "ignore", "pipe"] });
  } catch (error) {
    throw new Error("克隆基线仓库失败：" + String(error.stderr || error.message).trim());
  }
  if (options.ref) git(["checkout", "--quiet", options.ref]);
  for (const [path, content] of Object.entries(options.tasks ? task.seed : FIXTURE)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git(["add", "--all"]);
  git(["-c", "user.name=creaone-bench", "-c", "user.email=bench@creaone.local", "commit", "--quiet", "-m", "bench: seed " + task.id]);
  return dir;
}

/** 时间区间并集（毫秒）：并行任务不叠加。 */
function unionMs(intervals) {
  const sorted = intervals.filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end >= start)
    .sort((left, right) => left[0] - right[0]);
  let total = 0;
  let current = null;
  for (const interval of sorted) {
    if (!current) current = [...interval];
    else if (interval[0] <= current[1]) current[1] = Math.max(current[1], interval[1]);
    else { total += current[1] - current[0]; current = [...interval]; }
  }
  return total + (current ? current[1] - current[0] : 0);
}

function costOf({ inputTokens, outputTokens, cachedInputTokens }) {
  if (options.priceIn == null || options.priceOut == null) return null;
  const cached = Math.min(cachedInputTokens, inputTokens);
  return +(((inputTokens - cached) * options.priceIn + cached * (options.priceCached ?? options.priceIn)
    + outputTokens * options.priceOut) / 1e6).toFixed(6);
}

/** 跑一次任务：发送 → 主 Agent 与全部 Worker 落定 → 采纳合并 → 验收。 */
async function runOnce(task, mode, index) {
  const repo = prepareRepo(task, mode, index);
  const label = `${task.id}/${mode}#${index + 1}`;
  try {
    const workspace = await api("/workspaces", "POST", { name: `bench ${task.id} ${mode} ${index + 1}`, kind: "coding", rootPath: repo });
    const session = await api("/sessions", "POST", { workspaceId: workspace.id, scene: "coding", permissionMode: options.permission, title: label });
    const route = "/sessions/" + session.id;
    const run = {
      mode, label, turnId: null, tasks: [], merges: [], approvals: [], outOfScopeEvents: [],
      subagents: { started: 0, completed: 0 }, timedOut: false,
      turn: { startedAt: 0, finishReason: null, awaitingWorkers: false, error: null },
    };
    // 每次任务都是全新会话：事件流里的轮次都属于这一次运行。
    const controller = new AbortController();
    const response = await fetch(baseUrl + route + "/stream", { headers, signal: controller.signal });
    if (response.status !== 200) throw new Error("无法订阅会话事件流：HTTP " + response.status);
    let terminalAt = null;
    let stats = null;
    const consume = (async () => {
      try {
        for await (const { type, data } of sse(response.body)) {
          if (run.turnId && data.turnId && data.turnId !== run.turnId) continue;
          if (type === "approval_required") {
            const approval = { toolName: data.toolName, at: Date.now(), applicants: data.applicants?.length ?? 0 };
            run.approvals.push(approval);
            let decision = "allow_once";
            if (options.approvals === "deny") decision = "reject";
            if (options.approvals === "manual") {
              const answer = await manualPrompt.question(`[${label}] 审批 ${data.toolName}：${data.title}（allow / reject）`);
              decision = answer.includes("reject") ? "reject" : "allow_once";
            }
            await api("/approvals/" + data.approvalId + "/resolve", "POST", { decision }).catch(() => {});
            approval.resolvedAfterMs = Date.now() - approval.at;
          } else if (type === "subagent_started") run.subagents.started += 1;
          else if (type === "subagent_completed") run.subagents.completed += 1;
          else if (type === "task_out_of_scope") run.outOfScopeEvents.push(data.taskId);
          else if (type === "turn_completed") {
            stats = data.stats ?? null;
            run.turn = { ...run.turn, finishReason: data.finishReason, awaitingWorkers: data.awaitingWorkers === true, error: null };
            terminalAt = Date.now();
          } else if (type === "turn_error") {
            run.turn = { ...run.turn, awaitingWorkers: false, error: data.message };
            terminalAt = Date.now();
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) run.turn.error = run.turn.error || ("事件流中断：" + error.message);
      }
    })();

    run.turn.startedAt = Date.now();
    const sent = await api(route + "/messages", "POST", {
      content: task.prompt + (options.dryRun ? "\n\n[bench-task " + task.id + "]" : ""), scene: "coding",
      permissionMode: options.permission, harnessId: "creaone-native", collaborationMode: mode,
    });
    run.turnId = sent.turnId;
    const deadline = run.turn.startedAt + options.timeoutMs;
    const own = item => item.parentTurnId === sent.turnId;
    // 以服务端任务记录为准：主 Agent 结束且没有排队或运行中的 Worker 才算落定。
    let tasks = [];
    for (;;) {
      if (terminalAt !== null) {
        tasks = await api(route + "/tasks");
        if (!tasks.some(item => own(item) && ACTIVE_TASK_STATUSES.has(item.status))) break;
      }
      if (Date.now() > deadline) { run.timedOut = true; break; }
      await sleep(terminalAt === null ? 200 : 20);
    }
    const settledAt = Date.now();
    controller.abort();
    await consume.catch(() => {});
    tasks = await api(route + "/tasks").catch(() => tasks);
    if (run.timedOut) {
      await api(route + "/abort", "POST", {}).catch(() => {});
      for (const item of tasks.filter(item => own(item) && ACTIVE_TASK_STATUSES.has(item.status))) {
        await api(route + "/tasks/" + item.id + "/cancel", "POST", {}).catch(() => {});
      }
    }
    run.tasks = tasks.filter(own);
    const usage = (await api(route + "/usage").catch(() => [])).find(item => item.turnId === sent.turnId) ?? null;

    // 采纳合并隔离工作树里的改动；冲突与越界如实记录，不强行覆盖。
    for (const item of run.tasks) {
      if (item.status !== "completed" || !item.worktreePath) continue;
      const merge = { taskId: item.id, outcome: "merged" };
      try {
        await api(route + "/tasks/" + item.id + "/merge", "POST", {});
      } catch (error) {
        merge.outcome = error.code === 40901 ? "conflict" : error.code === 40301 ? "blocked" : "error";
        merge.message = error.message;
      }
      run.merges.push(merge);
    }
    run.tasks = (await api(route + "/tasks").catch(() => run.tasks)).filter(own);

    const acceptStartedAt = Date.now();
    run.accept = { commands: task.accept, passed: !run.timedOut, output: "", exitCode: 0 };
    for (const command of task.accept) {
      const result = spawnSync("sh", ["-c", command], { cwd: repo, encoding: "utf8", timeout: options.acceptTimeoutMs });
      const output = ((result.stdout || "") + (result.stderr || "")).trim().slice(-1200);
      run.accept.output += "$ " + command + "\n" + output + "\n";
      if (result.status !== 0) { run.accept.passed = false; run.accept.exitCode = result.status; break; }
    }
    run.acceptMs = Date.now() - acceptStartedAt;

    /* 指标 */
    const ms = iso => (iso ? Date.parse(iso) : NaN);
    const workerIntervals = run.tasks
      .filter(item => item.status !== "queued" && Number.isFinite(ms(item.startedAt)))
      .map(item => [ms(item.startedAt), Number.isFinite(ms(item.finishedAt)) ? ms(item.finishedAt) : settledAt]);
    const sources = usage?.sources ?? {};
    const sourceList = Object.values(sources);
    const inputTokens = sourceList.reduce((total, item) => total + (item.inputTokens ?? 0), 0);
    const outputTokens = sourceList.reduce((total, item) => total + (item.outputTokens ?? 0), 0);
    const cachedInputTokens = (stats?.cachedInputTokens ?? 0)
      + run.tasks.reduce((total, item) => total + (item.usage?.cachedInputTokens ?? 0), 0);
    run.metrics = {
      wallClockMs: settledAt - run.turn.startedAt,
      acceptMs: run.acceptMs,
      activeMs: unionMs([[run.turn.startedAt, terminalAt ?? settledAt], ...workerIntervals]),
      workerActiveMs: unionMs(workerIntervals),
      workerSumMs: workerIntervals.reduce((total, [start, end]) => total + (end - start), 0),
      calls: sourceList.reduce((total, item) => total + (item.calls ?? 0), 0),
      inputTokens, outputTokens, cachedInputTokens,
      bySource: Object.fromEntries(Object.entries(sources).map(([key, item]) => [key, {
        calls: item.calls ?? 0, inputTokens: item.inputTokens ?? 0, outputTokens: item.outputTokens ?? 0,
      }])),
      costUsd: null,
    };
    run.metrics.costUsd = costOf(run.metrics);
    return run;
  } finally {
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/* --------------------------------- 汇总 --------------------------------- */

const median = values => {
  const sorted = values.filter(value => typeof value === "number").sort((left, right) => left - right);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const mean = values => (values.length ? values.reduce((total, value) => total + value, 0) / values.length : 0);
const pick = (runs, path) => runs.map(run => path.split(".").reduce((value, part) => value?.[part], run));

function summarize(runs) {
  if (!runs.length) return null;
  const workers = runs.flatMap(run => run.tasks);
  const merges = runs.flatMap(run => run.merges);
  const passes = runs.filter(run => run.accept.passed).length;
  return {
    runs: runs.length,
    wallClockMs: median(pick(runs, "metrics.wallClockMs")),
    activeMs: median(pick(runs, "metrics.activeMs")),
    workerActiveMs: median(pick(runs, "metrics.workerActiveMs")),
    acceptMs: median(pick(runs, "metrics.acceptMs")),
    inputTokens: median(pick(runs, "metrics.inputTokens")),
    outputTokens: median(pick(runs, "metrics.outputTokens")),
    cachedInputTokens: median(pick(runs, "metrics.cachedInputTokens")),
    calls: median(pick(runs, "metrics.calls")),
    costUsd: runs.every(run => run.metrics.costUsd != null) ? median(pick(runs, "metrics.costUsd")) : null,
    bySource: Object.fromEntries(["main", "subagent", "worker", "compaction"].map(source => [source, {
      calls: median(runs.map(run => run.metrics.bySource[source]?.calls ?? 0)),
      inputTokens: median(runs.map(run => run.metrics.bySource[source]?.inputTokens ?? 0)),
      outputTokens: median(runs.map(run => run.metrics.bySource[source]?.outputTokens ?? 0)),
    }])),
    approvals: {
      total: runs.reduce((total, run) => total + run.approvals.length, 0),
      interruptedRuns: runs.filter(run => run.approvals.length).length,
    },
    successRate: passes / runs.length,
    dispatchedRate: runs.filter(run => run.tasks.length || run.subagents.started).length / runs.length,
    subagentsPerRun: mean(pick(runs, "subagents.started")),
    workers: {
      perRun: mean(runs.map(run => run.tasks.length)),
      completed: workers.filter(item => item.status === "completed" || item.status === "merged").length,
      failed: workers.filter(item => item.status === "failed").length,
      outOfScope: workers.filter(item => Array.isArray(item.outOfScopeFiles) && item.outOfScopeFiles.length).length,
    },
    worktree: {
      tasks: workers.filter(item => item.worktreePath).length,
      merged: merges.filter(item => item.outcome === "merged").length,
      conflict: merges.filter(item => item.outcome === "conflict").length,
      blocked: merges.filter(item => item.outcome === "blocked").length,
    },
    turnErrors: runs.filter(run => run.turn.error).length,
    timedOut: runs.filter(run => run.timedOut).length,
    masterExitedEarly: runs.filter(run => run.turn.awaitingWorkers).length,
  };
}

/** 分流准则：parallel 相比 single 墙钟缩短不足 15%，或 Token/费用超过 2.5 倍且成功率没有提升 → 默认单 Agent。 */
function decideRouting(single, parallel) {
  if (!single || !parallel) return { routing: "inconclusive", reasons: ["缺少 single 或 parallel 的样本"] };
  const reasons = [];
  if (single.runs < MIN_RUNS || parallel.runs < MIN_RUNS) {
    reasons.push(`样本不足 ${MIN_RUNS} 次（single ${single.runs} / parallel ${parallel.runs}），结论仅供参考`);
  }
  const costName = single.costUsd != null && parallel.costUsd != null ? "费用" : "Token";
  const baseCost = costName === "费用" ? single.costUsd : single.inputTokens + single.outputTokens;
  const parallelCost = costName === "费用" ? parallel.costUsd : parallel.inputTokens + parallel.outputTokens;
  const costRatio = baseCost > 0 ? parallelCost / baseCost : null;
  const wallGain = single.wallClockMs > 0 ? (single.wallClockMs - parallel.wallClockMs) / single.wallClockMs : 0;
  const successImproved = parallel.successRate > single.successRate;
  let routing = "parallel";
  if (wallGain < WALL_CLOCK_GAIN_MIN) {
    routing = "single";
    reasons.push(`parallel 墙钟${wallGain < 0 ? "反而增加 " + percent(-wallGain) : "仅缩短 " + percent(wallGain)}（阈值 ${(WALL_CLOCK_GAIN_MIN * 100).toFixed(0)}%）`);
  }
  if (costRatio != null && costRatio > COST_RATIO_MAX && !successImproved) {
    routing = "single";
    reasons.push(`${costName} 增至 ${costRatio.toFixed(2)} 倍（阈值 ${COST_RATIO_MAX} 倍）且成功率没有提升`);
  }
  if (routing === "parallel") {
    reasons.push(`parallel 墙钟缩短 ${percent(wallGain)}，${costName}为 ${costRatio == null ? "—" : costRatio.toFixed(2) + " 倍"}`);
  }
  return { routing, wallGain, costRatio, successImproved, reasons };
}

const percent = ratio => (ratio * 100).toFixed(1) + "%";
const seconds = ms => (ms == null ? "—" : (ms / 1000).toFixed(1) + " 秒");
const count = value => (value == null ? "—" : Math.round(value).toLocaleString("en-US"));
const money = value => (value == null ? "—" : "$" + value.toFixed(4));
const routingLabel = routing => ({ single: "默认单 Agent", parallel: "适合并行派单", inconclusive: "样本不足，暂不下结论" })[routing];

function renderMarkdown(report) {
  const m = report.methodology;
  const lines = [`# 自主协同模式对照基准（${report.date}）${m.synthetic ? "· 演练" : ""}`, ""];
  lines.push("## 结论", "");
  lines.push("在相同仓库基线与验收命令下，每类任务分别以 `single`、`auto`、`parallel` 运行并取中位数；按「parallel 相比 single 墙钟缩短不足 15%，或 Token/费用超过 2.5 倍且成功率无提升 → 默认单 Agent」给出分流建议。", "");
  for (const item of report.tasks) {
    lines.push(`- **${item.category}**（\`${item.id}\`）：${routingLabel(item.routing.routing)}。${item.routing.reasons.join("；")}。`);
  }
  lines.push("", "## 版本与数据", "");
  lines.push(`- 基线仓库：\`${report.environment.repo}\` @ \`${report.environment.ref}\`；${report.environment.platform} ${report.environment.arch}，Node ${report.environment.node}。`);
  lines.push(`- 模型：\`${report.environment.model}\`（${report.environment.apiType}）；权限 \`${m.permission}\`，审批处理 \`${m.approvals}\`，最大并发 ${m.maxConcurrency}。`);
  lines.push(`- 共 ${report.totalRuns} 次任务（${report.tasks.length} 类 × ${m.modes.length} 档 × ${m.runs} 次）；每次都在仓库的全新克隆中执行，任务文件位于 \`bench/\`。`);
  if (m.synthetic) lines.push("- 本次为 `--dry-run` 演练：使用本地假模型，数字不代表真实模型表现，只说明脚本链路可用。");
  if (m.price) lines.push(`- 费用按假设单价折算：输入 $${m.price.in}/百万、缓存命中 $${m.price.cached}/百万、输出 $${m.price.out}/百万。`);
  else lines.push("- 未提供单价，费用一栏为空，增幅按 Token 总量计算。");
  lines.push("", "复现命令：", "", "```bash", report.environment.command, "```", "");
  lines.push("## 方法", "");
  lines.push("- 墙钟：从发送到主 Agent 结束且全部 Worker 落定（含间隔、依赖与审批等待），验收命令耗时单独记录。活跃耗时取主 Agent 与各 Worker 运行区间的并集，并行不叠加。");
  lines.push("- Token：按运行时记录的来源拆分（main / subagent / worker / compaction）；主 Agent 的缓存命中来自轮次统计，Worker 的来自任务记录。");
  lines.push("- 审批打断：运行期间弹出的审批次数；`auto` 策略立即放行，只计次数、不计等待。");
  lines.push("- 一次性成功：落定并采纳合并后，验收命令首次即通过。");
  lines.push("- Worktree 采纳：对已完成且带工作树的 Worker 逐个执行采纳合并，记录成功、冲突（40901）与越界阻断（40301）。");
  for (const item of report.tasks) {
    lines.push("", `## ${item.category}（\`${item.id}\`）`, "");
    if (item.expected) lines.push(`预期：${item.expected}。`, "");
    lines.push("| 模式 | 次数 | 墙钟中位数 | 活跃耗时 | 其中 Worker 活跃 | 输入 Token | 输出 Token | 缓存命中 | 费用 | 审批 | 一次性成功 | 派单率 |");
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const mode of m.modes) {
      const s = item.modes[mode];
      if (!s) { lines.push(`| ${mode} | 0 | — | — | — | — | — | — | — | — | — | — |`); continue; }
      lines.push(`| ${mode} | ${s.runs} | ${seconds(s.wallClockMs)} | ${seconds(s.activeMs)} | ${seconds(s.workerActiveMs)} | ${count(s.inputTokens)} | ${count(s.outputTokens)} | ${count(s.cachedInputTokens)} | ${money(s.costUsd)} | ${s.approvals.total}（${s.approvals.interruptedRuns} 次任务） | ${percent(s.successRate)} | ${percent(s.dispatchedRate)} |`);
    }
    lines.push("", `- 分流：${routingLabel(item.routing.routing)}。${item.routing.reasons.join("；")}。`);
    for (const mode of m.modes) {
      const s = item.modes[mode];
      if (!s) continue;
      const wt = s.worktree;
      lines.push(`- \`${mode}\`：Worker 平均 ${s.workers.perRun.toFixed(1)} 个（完成 ${s.workers.completed} / 失败 ${s.workers.failed} / 越界 ${s.workers.outOfScope}），内置子代理平均 ${s.subagentsPerRun.toFixed(1)} 个；工作树任务 ${wt.tasks} 个，采纳合并成功 ${wt.merged}、冲突 ${wt.conflict}、越界阻断 ${wt.blocked}${s.masterExitedEarly ? `；主 Agent 提前退出 ${s.masterExitedEarly} 次` : ""}${s.turnErrors || s.timedOut ? `；轮次异常 ${s.turnErrors} 次、超时 ${s.timedOut} 次` : ""}。`);
    }
    if (item.modes.auto) {
      const auto = item.modes.auto;
      const consistent = item.routing.routing === "inconclusive" ? null
        : (item.routing.routing === "parallel") === (auto.dispatchedRate >= 0.5);
      lines.push(`- \`auto\` 实际表现与分流建议${consistent == null ? "暂不对照" : consistent ? "一致" : "不一致"}（派单率 ${percent(auto.dispatchedRate)}）。`);
    }
  }
  lines.push("", "## 建议写入 auto 策略指令的句子", "");
  for (const item of report.tasks) {
    lines.push(item.routing.routing === "single" ? `- 「${item.category}」类任务默认单 Agent，不主动并行派单。`
      : item.routing.routing === "parallel" ? `- 「${item.category}」类任务存在可独立拆解的部分，优先并发派出 Worker。`
        : `- 「${item.category}」类任务样本不足，暂不调整。`);
  }
  lines.push("", `原始数据：\`${report.jsonPath}\`。`, "");
  return lines.join("\n");
}

/* --------------------------------- 主流程 --------------------------------- */

const tasks = loadTasks();
const date = options.date || new Date().toISOString().slice(0, 10);
let ref = options.ref || "HEAD";
try {
  ref = execFileSync("git", ["rev-parse", "--short", options.ref || "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
} catch { /* 保留调用方给出的引用 */ }

const results = [];
const total = tasks.length * options.runs * options.modes.length;
try {
  // 每一轮轮换三档模式的先后顺序，抵消模型服务随时间的漂移。
  for (let index = 0; index < options.runs; index++) {
    for (const task of tasks) {
      const order = options.modes.map((_, offset) => options.modes[(offset + index) % options.modes.length]);
      for (const mode of order) {
        process.stderr.write(`[${results.length + 1}/${total}] ${task.id} · ${mode} · 第 ${index + 1} 次\n`);
        let run;
        try {
          run = await runOnce(task, mode, index);
        } catch (error) {
          run = {
            mode, label: `${task.id}/${mode}#${index + 1}`, fatal: error.message, tasks: [], merges: [], approvals: [],
            outOfScopeEvents: [], subagents: { started: 0, completed: 0 }, timedOut: false,
            turn: { error: error.message }, accept: { passed: false, commands: task.accept },
            metrics: { wallClockMs: 0, inputTokens: 0, outputTokens: 0, bySource: {} },
          };
        }
        results.push(run);
        process.stderr.write(`    ${run.fatal ? "运行失败：" + run.fatal
          : `墙钟 ${seconds(run.metrics.wallClockMs)}，Worker ${run.tasks.length} 个，验收${run.accept.passed ? "通过" : "未通过"}${run.turn.error ? "，轮次异常：" + run.turn.error : ""}`}\n`);
      }
    }
  }

  const report = {
    date,
    synthetic: options.dryRun,
    environment: {
      repo: repoRoot, ref, platform: process.platform, arch: process.arch, node: process.version,
      model: options.dryRun ? "fake" : options.model, apiType: options.apiType,
      command: "node scripts/benchmark-autonomous-collab.mjs " + process.argv.slice(2).join(" ").replace(/--api-key \S+/u, "--api-key ***"),
    },
    methodology: {
      synthetic: options.dryRun, runs: options.runs, modes: options.modes, permission: options.permission, approvals: options.approvals,
      maxConcurrency: options.maxConcurrency, thresholds: { wallClockGainMin: WALL_CLOCK_GAIN_MIN, costRatioMax: COST_RATIO_MAX },
      price: options.priceIn != null && options.priceOut != null ? { in: options.priceIn, cached: options.priceCached ?? options.priceIn, out: options.priceOut } : null,
      note: "真实模型任务，结果受模型服务波动影响；每档至少 3 次取中位数，样本不足时不下结论。",
    },
    totalRuns: results.length,
    tasks: tasks.map(task => {
      const modes = Object.fromEntries(options.modes.map(mode => [mode, summarize(results.filter(run => run.label.startsWith(task.id + "/" + mode + "#")))]));
      return { id: task.id, category: task.category, expected: task.expected, writes: task.writes, modes, routing: decideRouting(modes.single, modes.parallel) };
    }),
    runs: results.map(run => ({
      label: run.label, fatal: run.fatal, turn: run.turn, timedOut: run.timedOut, metrics: run.metrics, approvals: run.approvals.length,
      accept: run.accept, subagents: run.subagents, merges: run.merges, outOfScopeEvents: run.outOfScopeEvents,
      tasks: run.tasks.map(item => ({
        id: item.id, role: item.role, status: item.status, workerHarness: item.workerHarness, modelId: item.modelId, mode: item.mode,
        worktree: Boolean(item.worktreePath), usage: item.usage ?? null, approvalCount: item.approvalCount ?? 0,
        outOfScopeFiles: item.outOfScopeFiles ?? [], denialReason: item.denialReason ?? null,
        startedAt: item.startedAt, finishedAt: item.finishedAt,
      })),
    })),
  };

  // 演练只写 qa-tmp；真实对照的 Markdown 进 docs/benchmarks，原始 JSON 留在被忽略的 qa-tmp/reports。
  const stem = options.dryRun ? "autonomous-collab-dry-run" : "autonomous-collab-" + date;
  const markdownPath = join(appRoot, options.dryRun ? "qa-tmp/reports" : "docs/benchmarks", stem + ".md");
  const jsonPath = join(appRoot, "qa-tmp", "reports", stem + ".json");
  mkdirSync(dirname(markdownPath), { recursive: true });
  mkdirSync(dirname(jsonPath), { recursive: true });
  writeFileSync(jsonPath, JSON.stringify(report, null, 2));
  const markdown = renderMarkdown({ ...report, jsonPath });
  writeFileSync(markdownPath, markdown);
  if (options.printJson) console.log(JSON.stringify(report, null, 2));
  else console.log(markdown);
  process.stderr.write("报告已写入：" + markdownPath + "\n");
} finally {
  manualPrompt?.close();
  await runtime.close();
  await fake?.close();
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
