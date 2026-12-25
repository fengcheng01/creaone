import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const FUNCTIONS = new Set([
  'contains', 'startsWith', 'endsWith', 'format', 'join', 'toJSON', 'fromJSON',
  'hashFiles', 'always', 'success', 'failure', 'cancelled',
]);

function tokenize(source) {
  const tokens = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (/\s/u.test(char)) {
      index += 1;
      continue;
    }
    if (char === "'") {
      index += 1;
      let value = '';
      let closed = false;
      while (index < source.length) {
        if (source[index] === "'") {
          if (source[index + 1] === "'") {
            value += "'";
            index += 2;
          } else {
            index += 1;
            closed = true;
            break;
          }
        } else {
          value += source[index++];
        }
      }
      if (!closed) throw new Error(`未闭合字符串：${source}`);
      tokens.push({ type: 'string', value });
      continue;
    }
    const numberMatch = /^\d+(?:\.\d+)?/u.exec(source.slice(index));
    if (numberMatch) {
      tokens.push({ type: 'number', value: Number(numberMatch[0]) });
      index += numberMatch[0].length;
      continue;
    }
    const identMatch = /^[A-Za-z_][A-Za-z0-9_-]*/u.exec(source.slice(index));
    if (identMatch) {
      const word = identMatch[0];
      if (word === 'true' || word === 'false' || word === 'null') {
        tokens.push({ type: 'literal', value: word === 'null' ? null : word === 'true' });
      } else {
        tokens.push({ type: 'ident', value: word });
      }
      index += word.length;
      continue;
    }
    const two = source.slice(index, index + 2);
    if (two === '==' || two === '!=' || two === '&&' || two === '||') {
      tokens.push({ type: 'op', value: two });
      index += 2;
      continue;
    }
    if (char === '(' || char === ')' || char === '[' || char === ']' || char === '.' || char === ',') {
      tokens.push({ type: char, value: char });
      index += 1;
      continue;
    }
    throw new Error(`非法字符 "${char}"：${source}`);
  }
  tokens.push({ type: 'eof', value: null });
  return tokens;
}

export function parseWorkflowExpression(expression) {
  const tokens = tokenize(expression.trim());
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];
  const expect = type => {
    const token = next();
    if (token.type !== type) throw new Error(`期望 ${type}，实际为 ${token.type} (${token.value})：${expression}`);
    return token;
  };

  function parsePrimary() {
    const token = next();
    if (token.type === 'string' || token.type === 'number' || token.type === 'literal') {
      return { kind: 'literal', value: token.value };
    }
    if (token.type === '(') {
      const inner = parseOr();
      expect(')');
      return inner;
    }
    if (token.type === 'ident') {
      if (peek().type === '(') {
        next();
        const args = [];
        if (peek().type !== ')') {
          args.push(parseOr());
          while (peek().type === ',') {
            next();
            args.push(parseOr());
          }
        }
        expect(')');
        if (!FUNCTIONS.has(token.value)) throw new Error(`未知函数 ${token.value}：${expression}`);
        return { kind: 'call', name: token.value, args };
      }
      const segments = [token.value];
      while (peek().type === '.') {
        next();
        segments.push(expect('ident').value);
      }
      return { kind: 'path', segments };
    }
    throw new Error(`意外的 token "${token.value}"：${expression}`);
  }

  function parsePostfix(node) {
    let current = node;
    while (peek().type === '.' || peek().type === '[') {
      if (next().type === '.') {
        current = { kind: 'member', target: current, key: expect('ident').value };
      } else {
        const key = parseOr();
        expect(']');
        current = { kind: 'indexExpr', target: current, key };
      }
    }
    return current;
  }

  function parseEquality() {
    let left = parsePostfix(parsePrimary());
    while (peek().type === 'op' && (peek().value === '==' || peek().value === '!=')) {
      const op = next().value;
      if (op !== '==' && op !== '!=') throw new Error(`非法相等运算符 ${op}`);
      const right = parsePostfix(parsePrimary());
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  function parseAnd() {
    let left = parseEquality();
    while ((peek().type === 'op' && peek().value === '&&') || (peek().type === 'ident' && peek().value === 'and')) {
      next();
      left = { kind: 'binary', op: '&&', left, right: parseEquality() };
    }
    return left;
  }

  function parseOr() {
    let left = parseAnd();
    while ((peek().type === 'op' && peek().value === '||') || (peek().type === 'ident' && peek().value === 'or')) {
      next();
      left = { kind: 'binary', op: '||', left, right: parseAnd() };
    }
    return left;
  }

  const ast = parseOr();
  expect('eof');
  return ast;
}

function readPath(object, segments) {
  let current = object;
  for (const segment of segments) {
    current = current == null ? undefined : current[segment];
  }
  return current;
}

export function evaluateWorkflowExpression(expression, context = {}) {
  const ast = typeof expression === 'string' ? parseWorkflowExpression(expression) : expression;
  const status = context.status || 'success';
  const evalNode = node => {
    switch (node.kind) {
      case 'literal': return node.value;
      case 'path': return readPath(context, node.segments);
      case 'member': return readPath(evalNode(node.target), [node.key]);
      case 'indexExpr': return evalNode(node.target)?.[evalNode(node.key)];
      case 'binary': {
        if (node.op === '==') return evalNode(node.left) === evalNode(node.right);
        if (node.op === '!=') return evalNode(node.left) !== evalNode(node.right);
        if (node.op === '&&') return evalNode(node.left) && evalNode(node.right);
        return evalNode(node.left) || evalNode(node.right);
      }
      case 'call': {
        const args = node.args.map(evalNode);
        switch (node.name) {
          case 'contains': return Array.isArray(args[0]) ? args[0].includes(args[1]) : String(args[0]).includes(String(args[1]));
          case 'startsWith': return String(args[0]).startsWith(String(args[1]));
          case 'endsWith': return String(args[0]).endsWith(String(args[1]));
          case 'fromJSON': return JSON.parse(args[0]);
          case 'toJSON': return JSON.stringify(args[0]);
          case 'always': return true;
          case 'success': return status === 'success';
          case 'failure': return status === 'failure';
          case 'cancelled': return status === 'cancelled';
          default: throw new Error(`未实现函数 ${node.name}`);
        }
      }
      default: throw new Error(`未知 AST 节点 ${node.kind}`);
    }
  };
  return evalNode(ast);
}

function extractExpressions(raw) {
  const text = String(raw).trim();
  const wrapped = /^\$\{\{\s*([\s\S]*?)\s*\}\}$/u.exec(text);
  if (wrapped) return [wrapped[1]];
  return [...text.matchAll(/\$\{\{([\s\S]*?)\}\}/gu)].map(match => match[1]);
}

export function verifyWorkflowFileExpressions(filePath) {
  const workflow = parse(readFileSync(filePath, 'utf8'));
  let checked = 0;
  const check = (raw, label, isCondition = false) => {
    if (raw === undefined || raw === null || typeof raw === 'boolean') return;
    const text = String(raw);
    if (!isCondition && !text.includes('${{')) return;
    try {
      for (const expr of extractExpressions(text)) {
        parseWorkflowExpression(expr);
        checked += 1;
      }
    } catch (error) {
      throw new Error(`${filePath} ${label} 表达式非法（${raw}）：${error.message}`, { cause: error });
    }
  };
  for (const [jobName, job] of Object.entries(workflow.jobs || {})) {
    check(job.if, `${jobName}.if`, true);
    check(job['runs-on'], `${jobName}.runs-on`);
    for (const [envKey, value] of Object.entries(job.env || {})) check(value, `${jobName}.env.${envKey}`);
    for (const [index, step] of (job.steps || []).entries()) {
      check(step.if, `${jobName}.steps[${index}].if`, true);
      for (const [envKey, value] of Object.entries(step.env || {})) check(value, `${jobName}.steps[${index}].env.${envKey}`);
    }
  }
  return checked;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.argv[2] || '.github/workflows';
  let total = 0;
  for (const name of readdirSync(dir).filter(item => /\.ya?ml$/u.test(item)).sort()) {
    total += verifyWorkflowFileExpressions(join(dir, name));
  }
  process.stdout.write(`工作流表达式语法校验通过：共 ${total} 处\n`);
}
