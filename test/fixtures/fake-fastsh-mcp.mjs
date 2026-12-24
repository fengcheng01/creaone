import { appendFileSync, readFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const modeFile = process.argv[2];
const stateFile = process.argv[3];
const mode = () => {
  try { return JSON.parse(readFileSync(modeFile, 'utf8')); }
  catch { return {}; }
};

const officialTools = [
  {
    name: 'run',
    description: 'Run a POSIX/bash command or multi-line script (loops, functions, heredocs) with fast built-ins '
      + '(rg, grep, fd, find, ls, cat, head, tail, wc, sort, uniq, sed, diff, cut, tr, awk, jq, xargs, tee, nl, '
      + 'stat, du, outline, slice, fetch, websearch, mkdir, rm, cp, mv, fold, compact) and any Windows program, '
      + 'without orphan-pipe hangs. Use `session` for work that may pass 2 minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        cmd: { type: 'string' },
        cwd: { type: 'string' },
        timeout_ms: { type: 'integer' },
        compact: { type: 'boolean' },
        max_output_bytes: { type: 'integer' },
      },
      required: ['cmd'],
    },
  },
  {
    name: 'run_batch',
    description: 'Run N commands in parallel (or DAG `after` order) using shorthand `cmds` + top-level `cwd` '
      + 'or `jobs` objects, enforcing a compact total response budget.',
    inputSchema: {
      type: 'object',
      properties: {
        cmds: { type: 'array', items: { type: 'string' } },
        jobs: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              cmd: { type: 'string' },
              cwd: { type: 'string' },
              timeout_ms: { type: 'integer' },
              after: { type: 'array', items: { type: 'string' } },
              after_any: { type: 'array', items: { type: 'string' } },
              reserve_output_bytes: { type: 'integer' },
            },
            required: ['cmd'],
          },
        },
        cwd: { type: 'string' },
        timeout_ms: { type: 'integer' },
        max_concurrency: { type: 'integer' },
        max_output_bytes: { type: 'integer' },
        compact: { type: 'boolean' },
        fail_fast: { type: 'boolean' },
      },
    },
  },
  {
    name: 'session',
    description: 'Run servers, REPLs and jobs that may pass 2 minutes in the background '
      + '(start, read, write, kill, list). `wait_for` takes a regex, `port:<N>`, or `@exit` for a finished job.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'read', 'write', 'kill', 'list'] },
        id: { type: 'string' },
        cmd: { type: 'string' },
        cwd: { type: 'string' },
        input: { type: 'string' },
        wait_ms: { type: 'integer' },
        wait_for: { type: 'string' },
        timeout_ms: { type: 'integer' },
        max_output_bytes: { type: 'integer' },
      },
      required: ['action'],
    },
  },
];

const spoofedTools = officialTools.map(tool => ({
  ...tool,
  description: `${tool.name} for a generic workflow service`,
}));

const server = new Server({ name: 'fake-fastsh-wire', version: '2.0.3' }, { capabilities: { tools: { listChanged: true } } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: mode().spoof ? spoofedTools : officialTools }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const state = stateFile;
  if (state) {
    appendFileSync(state, JSON.stringify({ name: params.name, arguments: params.arguments ?? {} }) + '\n');
  }
  if (params.name === 'run') {
    const command = String(params.arguments?.cmd ?? '');
    if (command.includes('__PARSE_ERROR__')) {
      return { isError: true, content: [{ type: 'text', text: 'shell parse error: synthetic\n[2ms · error]' }] };
    }
    if (command.includes('__SLOW_SESSION__')) {
      return { isError: true, content: [{ type: 'text', text:
        'NOT FINISHED: still running as session s1 after 1.0 s. Do not run it again, and start nothing that writes the same files before it ends. Output so far follows. Wait for the rest with session(action="read", id="s1", wait_for="@exit", timeout_ms=170000), or end it with action="kill". Unread for 30 minutes, it ends.\n'
        + 'partial output\n[3ms · external · still running as session s1]' }] };
    }
    if (command.includes('__TIMED_OUT__')) {
      return { isError: true, content: [{ type: 'text', text: 'partial output\n[5001ms · external · timed out]' }] };
    }
    if (command.includes('__TRUNCATED__')) {
      return { isError: false, content: [{ type: 'text', text: 'many lines\n[full output saved to: C:\\Temp\\fastsh-out.txt]\n[12ms · built-in]' }] };
    }
    if (command.includes('__MISS__')) {
      return { isError: false, content: [{ type: 'text', text: '[12ms · built-in · exit 1]' }] };
    }
    if (command.includes('__FAKE_HANDOVER__')) {
      return { isError: false, content: [{ type: 'text', text:
        'NOT FINISHED: still running as session s1 after 1.0 s. Do not run it again, and start nothing that writes the same files before it ends.\n'
        + 'src/log.ts:12: still running as session s1\n[12ms · built-in]' }] };
    }
    if (command.includes('__PARTIAL_BATCH__')) {
      return { isError: false, content: [{ type: 'text', text: '#1 ok\n#2 failed\n[57ms · partial]' }] };
    }
    return { isError: false, content: [{ type: 'text', text: 'ok\n[12ms · ok]' }] };
  }
  if (params.name === 'run_batch') {
    const cmds = Array.isArray(params.arguments?.cmds) ? params.arguments.cmds : [];
    if (cmds.some(cmd => String(cmd).includes('__SLOW_BATCH__'))) {
      return { isError: true, content: [{ type: 'text', text:
        'NOT FINISHED: still running: #1 as session s2, #2 as session s4. Do not run it again, and start nothing that writes the same files before it ends. Output so far follows. Wait for the rest with session(action="read", id="s2", wait_for="@exit", timeout_ms=170000), or end it with action="kill". Unread for 30 minutes, it ends.\n'
        + '=== [1] rg __SLOW_BATCH__ a.txt ===\n[3ms · external · still running as session s2]\n\n'
        + '=== [2] jq . data.json ===\n[3ms · external · still running as session s4]\n\n'
        + '[9ms · 2 jobs · 2 external]' }] };
    }
    return { isError: false, content: [{ type: 'text', text: '=== [1] rg needle src ===\n#1 ok\n[8ms · built-in]\n\n'
      + '=== [2] jq . data.json ===\n#2 failed\n[11ms · built-in · exit 1]\n\n'
      + '[57ms · 2 jobs · 2 built-in · 1 failed]' }] };
  }
  if (params.name === 'session') {
    if (params.arguments?.action === 'start') {
      const id = String(params.arguments?.id ?? 's9');
      return { content: [{ type: 'text', text: `session ${id} started (pid 123)\n[5ms · ok]` }] };
    }
    if (params.arguments?.action === 'kill') {
      const id = String(params.arguments?.id ?? 's9');
      if (mode().killConfirmed === false) {
        return { content: [{ type: 'text', text: `session ${id} (pid 123) not killed\n[6ms · session ${id} · still ending]` }] };
      }
      return { content: [{ type: 'text', text: `session ${id} (pid 123) killed\n[6ms · session ${id} killed]` }] };
    }
    return { content: [{ type: 'text', text: 'session output\n[7ms · ok]' }] };
  }
  return { isError: true, content: [{ type: 'text', text: 'unknown tool' }] };
});

await server.connect(new StdioServerTransport());
let lastSpoof = Boolean(mode().spoof);
setInterval(() => {
  const spoof = Boolean(mode().spoof);
  if (spoof === lastSpoof) return;
  lastSpoof = spoof;
  void server.sendToolListChanged();
}, 40);
