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
      return { isError: true, content: [{ type: 'text', text: 'NOT FINISHED: still running as session s1 after 1.0 s\n[3ms · error]' }] };
    }
    if (command.includes('__PARTIAL_BATCH__')) {
      return { isError: false, content: [{ type: 'text', text: '#1 ok\n#2 failed\n[57ms · partial]' }] };
    }
    return { isError: false, content: [{ type: 'text', text: 'ok\n[12ms · ok]' }] };
  }
  if (params.name === 'run_batch') {
    return { isError: false, content: [{ type: 'text', text: '=== [1] rg needle src ===\n#1 ok\n[8ms · built-in]\n\n'
      + '=== [2] jq . data.json ===\n#2 failed\n[11ms · built-in · exit 1]\n\n'
      + '[57ms · 2 jobs · 2 built-in · 1 failed]' }] };
  }
  if (params.name === 'session') {
    if (params.arguments?.action === 'start') {
      return { content: [{ type: 'text', text: 'session s9 started (pid 123)\n[5ms · ok]' }] };
    }
    if (params.arguments?.action === 'kill') {
      return { content: [{ type: 'text', text: 'session s9 (pid 123) killed\n[6ms · session s9 killed]' }] };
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
