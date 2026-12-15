import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { validateExpect, evaluate, ASSERTION_TYPES } from '../src/kernel/eval.mjs';
import { makeTempDir, removeTempDir, sha256Hex } from './helpers.mjs';

let root;
let ws;

before(() => {
  root = makeTempDir('eval');
  ws = path.join(root, 'ws');
  fs.mkdirSync(path.join(ws, 'dir'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'note.txt'), '你好，世界\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'dir', 'sub.txt'), 'sub-content\n', 'utf8');
});
after(() => removeTempDir(root));

function makeObs({ outcome = 'completed', exitCode = 0, stdout = '', stderr = '' } = {}) {
  const blobs = new Map();
  const outSha = sha256Hex(Buffer.from(stdout, 'utf8'));
  const errSha = sha256Hex(Buffer.from(stderr, 'utf8'));
  blobs.set(outSha, stdout);
  blobs.set(errSha, stderr);
  const obs = {
    outcome,
    exitCode,
    stdout: { sha256: outSha, bytes: Buffer.byteLength(stdout, 'utf8') },
    stderr: { sha256: errSha, bytes: Buffer.byteLength(stderr, 'utf8') },
  };
  const readBlobText = (sha) => {
    if (!blobs.has(sha)) throw new Error(`blob 不存在：${sha}`);
    return blobs.get(sha);
  };
  return { obs, readBlobText };
}

const baseExpect = (assertions) => ({ statement: '预期', assertions });

test('validateExpect：合法样例全部通过，且支持全部断言类型', () => {
  assert.deepEqual(ASSERTION_TYPES, ['exit_eq', 'stdout_contains', 'stdout_regex', 'stderr_contains', 'file_exists', 'file_contains']);
  assert.equal(validateExpect({ statement: '只是预期' }).ok, true);
  assert.equal(
    validateExpect({
      statement: '全量',
      confidence: 0.5,
      assertions: [
        { type: 'exit_eq', value: 0 },
        { type: 'stdout_contains', value: 'x' },
        { type: 'stdout_regex', pattern: 'a+' },
        { type: 'stderr_contains', value: 'y' },
        { type: 'file_exists', path: 'note.txt' },
        { type: 'file_contains', path: 'dir/sub.txt', value: 'sub' },
      ],
    }).ok,
    true,
  );
  assert.equal(validateExpect({ statement: 'x', assertions: [{ type: 'stdout_regex', pattern: '(' }] }).ok, true);
  assert.equal(validateExpect({ statement: 'x', assertions: [{ type: 'stdout_regex', pattern: 'a'.repeat(2001) }] }).ok, false);
});

test('validateExpect：非法结构/未知类型/字段缺失/字段多余/路径越界都失败', () => {
  const bad = [
    [null, /对象/],
    [[], /对象/],
    [{}, /statement/],
    [{ statement: '' }, /statement/],
    [{ statement: '   ' }, /statement/],
    [{ statement: 42 }, /statement/],
    [{ statement: 'x', confidence: 2 }, /confidence/],
    [{ statement: 'x', confidence: 'high' }, /confidence/],
    [{ statement: 'x', assertions: 'nope' }, /assertions 必须是数组/],
    [{ statement: 'x', assertions: [null] }, /必须是对象/],
    [{ statement: 'x', assertions: [{ type: 'nope' }] }, /未知/],
    [{ statement: 'x', assertions: [{}] }, /type 未知/],
    [{ statement: 'x', assertions: [{ type: 'exit_eq' }] }, /缺少字段：value/],
    [{ statement: 'x', assertions: [{ type: 'exit_eq', value: 1.5 }] }, /整数/],
    [{ statement: 'x', assertions: [{ type: 'exit_eq', value: '0' }] }, /整数/],
    [{ statement: 'x', assertions: [{ type: 'stdout_contains' }] }, /缺少字段：value/],
    [{ statement: 'x', assertions: [{ type: 'stdout_contains', value: 1 }] }, /字符串/],
    [{ statement: 'x', assertions: [{ type: 'stdout_contains', value: 'a', extra: 1 }] }, /未知字段/],
    [{ statement: 'x', assertions: [{ type: 'stderr_contains', value: null }] }, /字符串/],
    [{ statement: 'x', assertions: [{ type: 'stdout_regex' }] }, /缺少字段：pattern/],
    [{ statement: 'x', assertions: [{ type: 'stdout_regex', pattern: '' }] }, /pattern/],
    [{ statement: 'x', assertions: [{ type: 'stdout_regex', pattern: 'a', flags: 'i' }] }, /未知字段/],
    [{ statement: 'x', assertions: [{ type: 'file_exists' }] }, /缺少字段：path/],
    [{ statement: 'x', assertions: [{ type: 'file_exists', path: '/etc/passwd' }] }, /绝对路径|盘符/],
    [{ statement: 'x', assertions: [{ type: 'file_exists', path: '../outside.txt' }] }, /\.\./],
    [{ statement: 'x', assertions: [{ type: 'file_exists', path: 'dir/../../outside.txt' }] }, /\.\./],
    [{ statement: 'x', assertions: [{ type: 'file_exists', path: '..\\outside.txt' }] }, /\.\./],
    [{ statement: 'x', assertions: [{ type: 'file_exists', path: 'C:\\Windows\\win.ini' }] }, /盘符|绝对路径/],
    [{ statement: 'x', assertions: [{ type: 'file_contains', path: 'note.txt' }] }, /缺少字段：value/],
    [{ statement: 'x', assertions: [{ type: 'file_contains', path: '../x', value: 'a' }] }, /\.\./],
    [{ statement: 'x', assertions: [{ type: 'file_contains', path: 'note.txt', value: 'a', bogus: true }] }, /未知字段/],
    [{ statement: 'x', surprise: 1 }, /未知字段/],
  ];
  for (const [expect, re] of bad) {
    const r = validateExpect(expect);
    assert.equal(r.ok, false, `应校验失败：${JSON.stringify(expect)}`);
    assert.ok(r.errors.length > 0);
    assert.ok(r.errors.some((e) => re.test(e)), `错误应匹配 ${re}：${JSON.stringify(r.errors)}`);
  }
});

test('无 assertions / outcome 非 completed → unjudged（不读 blob）', () => {
  const { obs } = makeObs({ stdout: 'x' });
  const r = evaluate({ statement: '自然语言' }, obs, {
    workspace: ws,
    readBlobText: () => {
      throw new Error('不应读取 blob');
    },
  });
  assert.equal(r.verdict, 'unjudged');
  assert.deepEqual(r.matched, []);
  assert.deepEqual(r.unmatched, []);
  assert.ok(r.reason);
  for (const outcome of ['timeout', 'cancelled', 'output_limit', 'spawn_error', 'unknown']) {
    const o = makeObs({ outcome, stdout: 'hello' });
    const rr = evaluate(baseExpect([{ type: 'exit_eq', value: 0 }, { type: 'stdout_contains', value: 'nope' }]), o.obs, {
      workspace: ws,
      readBlobText: () => {
        throw new Error('outcome 非 completed 时不应读取 blob');
      },
    });
    assert.equal(rr.verdict, 'unjudged', `outcome=${outcome}`);
    assert.ok(rr.reason.includes(outcome));
  }
});

test('met / violated：断言结果与 matched/unmatched 划分', () => {
  const { obs, readBlobText } = makeObs({ exitCode: 2, stdout: 'hello 世界\nsecond line\n', stderr: 'warn: 注意\n' });
  const r = evaluate(
    {
      statement: '全量',
      assertions: [
        { type: 'exit_eq', value: 0 },
        { type: 'stdout_contains', value: '世界' },
        { type: 'stdout_regex', pattern: '^hello\\s+世界' },
        { type: 'stderr_contains', value: 'warn' },
        { type: 'file_exists', path: 'note.txt' },
        { type: 'file_contains', path: 'note.txt', value: '你好' },
        { type: 'stdout_contains', value: 'missing' },
      ],
    },
    obs,
    { readBlobText, workspace: ws },
  );
  assert.equal(r.verdict, 'violated');
  assert.equal(r.matched.length, 5);
  assert.equal(r.unmatched.length, 2);
  assert.deepEqual(r.unmatched[0], { type: 'exit_eq', value: 0, ok: false });
  assert.deepEqual(r.unmatched[1], { type: 'stdout_contains', value: 'missing', ok: false });
  assert.equal(evaluate(baseExpect([{ type: 'stdout_regex', pattern: '^nomatch$' }]), obs, { readBlobText, workspace: ws }).verdict, 'violated');
});

test('文件不存在/目录 → 断言 false（violated）；文件断言越界 → unjudged', () => {
  const { obs, readBlobText } = makeObs({ stdout: '' });
  const r = evaluate(
    baseExpect([
      { type: 'file_exists', path: 'missing.txt' },
      { type: 'file_contains', path: 'missing.txt', value: 'x' },
    ]),
    obs,
    { readBlobText, workspace: ws },
  );
  assert.equal(r.verdict, 'violated');
  assert.equal(r.unmatched.length, 2);
  assert.equal(evaluate(baseExpect([{ type: 'file_exists', path: 'dir' }]), obs, { readBlobText, workspace: ws }).verdict, 'violated');
  const outside = path.join(root, 'outside.txt');
  fs.writeFileSync(outside, 'secret', 'utf8');
  for (const p of ['../outside.txt', outside]) {
    const rr = evaluate(baseExpect([{ type: 'file_contains', path: p, value: 'secret' }]), obs, { readBlobText, workspace: ws });
    assert.equal(rr.verdict, 'unjudged', `越界路径不得判 met：${p}`);
    assert.match(rr.reason, /path/);
  }
});

test('stdout/stderr 断言针对完整文本（远超预览大小也能匹配）', () => {
  const big = `${'x'.repeat(30000)}TAIL-MARKER`;
  const { obs, readBlobText } = makeObs({ stdout: big, stderr: 'ERR-TAIL' });
  const r = evaluate(
    baseExpect([
      { type: 'stdout_contains', value: 'TAIL-MARKER' },
      { type: 'stdout_regex', pattern: 'TAIL-MARKER$' },
      { type: 'stderr_contains', value: 'ERR-TAIL' },
    ]),
    obs,
    { readBlobText, workspace: ws },
  );
  assert.equal(r.verdict, 'met');
});

test('scanLimitBytes：超过上限且前缀未命中 → unjudged；前缀命中仍 met', () => {
  const { obs } = makeObs({ stdout: `${'x'.repeat(100)}TAIL`, stderr: '' });
  const limit = 10;
  const readBlobText = (_sha, maxBytes) => {
    const raw = `${'x'.repeat(100)}TAIL`;
    return raw.slice(0, maxBytes ?? raw.length);
  };
  const miss = evaluate(baseExpect([{ type: 'stdout_contains', value: 'TAIL' }]), obs, { readBlobText, workspace: ws, scanLimitBytes: limit });
  assert.equal(miss.verdict, 'unjudged');
  assert.match(miss.reason, /扫描上限/);
  const hit = evaluate(baseExpect([{ type: 'stdout_contains', value: 'xxx' }]), obs, { readBlobText, workspace: ws, scanLimitBytes: limit });
  assert.equal(hit.verdict, 'met');
  // 有 false 时 false 优先 → violated
  const falseAndMiss = evaluate(
    baseExpect([{ type: 'exit_eq', value: 1 }, { type: 'stdout_contains', value: 'TAIL' }]),
    { ...obs, exitCode: 0 },
    { readBlobText, workspace: ws, scanLimitBytes: limit },
  );
  assert.equal(falseAndMiss.verdict, 'violated');
});

test('正则非法 → unjudged；灾难性回溯正则在限时内被判 unjudged（不拖死内核）', () => {
  const { obs, readBlobText } = makeObs({ stdout: 'abc' });
  const r = evaluate(baseExpect([{ type: 'stdout_regex', pattern: '([' }]), obs, { readBlobText, workspace: ws });
  assert.equal(r.verdict, 'unjudged');
  assert.match(r.reason, /正则/);
  assert.equal(r.unmatched.length, 1);
  assert.ok(r.unmatched[0].error);

  const evil = makeObs({ stdout: `${'a'.repeat(40)}!` });
  const t0 = Date.now();
  const rr = evaluate(baseExpect([{ type: 'stdout_regex', pattern: '(a+)+$' }]), evil.obs, {
    readBlobText: evil.readBlobText,
    workspace: ws,
    regexTimeoutMs: 250,
  });
  assert.equal(rr.verdict, 'unjudged');
  assert.match(rr.reason, /超时|回溯/);
  assert.ok(Date.now() - t0 < 5000, '正则求值必须有界');
});

test('求值异常（blob 丢失）→ unjudged；只做 exit_eq 时不读 blob', () => {
  const { obs } = makeObs({ stdout: 'x' });
  const broken = { ...obs, stdout: { sha256: 'f'.repeat(64), bytes: 1 } };
  const r = evaluate(baseExpect([{ type: 'stdout_contains', value: 'x' }]), broken, {
    workspace: ws,
    readBlobText: () => {
      throw new Error('blob 不存在');
    },
  });
  assert.equal(r.verdict, 'unjudged');
  assert.match(r.reason, /blob 不存在/);
  const r2 = evaluate(baseExpect([{ type: 'exit_eq', value: 0 }]), obs, {
    workspace: ws,
    readBlobText: () => {
      throw new Error('不应读取 blob');
    },
  });
  assert.equal(r2.verdict, 'met');
});

test('expect 不合法或缺少 workspace 时 evaluate 返回 unjudged', () => {
  const { obs, readBlobText } = makeObs({ stdout: 'x' });
  assert.equal(evaluate(null, obs, { readBlobText, workspace: ws }).verdict, 'unjudged');
  assert.equal(evaluate({ statement: 'x', assertions: [{ type: 'unknown' }] }, obs, { readBlobText, workspace: ws }).verdict, 'unjudged');
  assert.equal(evaluate({ statement: 'x' }, null, { readBlobText, workspace: ws }).verdict, 'unjudged');
  const r = evaluate(baseExpect([{ type: 'file_exists', path: 'note.txt' }]), obs, { readBlobText, workspace: '' });
  assert.equal(r.verdict, 'unjudged');
  assert.match(r.reason, /workspace/);
});

test('工作区内指向外部的符号链接不能用于文件断言', () => {
  const { obs, readBlobText } = makeObs({ stdout: '' });
  const outside = path.join(root, 'outside-symlink-dir');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'symlink-secret', 'utf8');
  const link = path.join(ws, 'link-out-dir');
  fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const r = evaluate(baseExpect([{ type: 'file_contains', path: 'link-out-dir/secret.txt', value: 'symlink-secret' }]), obs, { readBlobText, workspace: ws });
    assert.equal(r.verdict, 'unjudged');
    assert.match(r.reason, /越界|符号链接/);
  } finally {
    try {
      fs.unlinkSync(link);
    } catch {
      /* ignore */
    }
  }
});
