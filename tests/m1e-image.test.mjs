import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeTempDir, removeTempDir, CLI_PATH, REPO_ROOT } from './helpers.mjs';
import { executeReadImage, loadImageDeps, READ_IMAGE_TOOL_SCHEMA, outcomeForImageFailure } from '../src/kernel/image.mjs';
import { runAgent, normalizeConfig } from '../src/kernel/loop.mjs';
import { createScriptedModel } from '../src/kernel/model.mjs';
import { assembleRunMessages } from '../src/kernel/context.mjs';
import { inspectLedger } from '../src/kernel/ledger.mjs';
import { eventsOf, ofType } from './m1e-helpers.mjs';
import { getCapabilities } from '../src/providers/capabilities.mjs';

const IMAGE_CFG = { maxOriginalBytes: 20971520, maxPixels: 40000000, maxLongEdge: 2048, maxOutputBytes: 3145728 };
const SHARP_AVAILABLE = (await (async () => {
  try {
    await import('sharp');
    await import('file-type');
    return true;
  } catch {
    return false;
  }
})());

async function makeImage(dir, name, opts = {}) {
  const { default: sharp } = await import('sharp');
  const { width = 300, height = 200, format = 'png', ...rest } = opts;
  let img = sharp({ create: { width, height, channels: 3, background: { r: 60, g: 140, b: 200 } } });
  if (format === 'gif') {
    // 两帧 GIF（sharp 用 animated 输出）
    const frames = await sharp({ create: { width, height, channels: 3, background: '#3399cc' } }).png().toBuffer();
    const frames2 = await sharp({ create: { width, height, channels: 3, background: '#cc3333' } }).png().toBuffer();
    await sharp([frames, frames2], { join: { animated: true } }).gif().toFile(path.join(dir, name));
    return;
  }
  if (format === 'jpeg') img = img.jpeg({ quality: 90 });
  else if (format === 'webp') img = img.webp({ quality: 90 });
  else img = img.png();
  if (opts.orientation) img = img.withMetadata({ orientation: opts.orientation });
  await img.toFile(path.join(dir, name));
  if (format === 'bmp') {
    // sharp 不支持编码 BMP；手工写一个最小 24-bit BMP（文件头 + 像素）。
    const w = 4;
    const h = 4;
    const rowSize = Math.ceil((w * 3) / 4) * 4;
    const pixelBytes = rowSize * h;
    const buf = Buffer.alloc(54 + pixelBytes);
    buf.write('BM', 0);
    buf.writeUInt32LE(54 + pixelBytes, 2);
    buf.writeUInt32LE(54, 10);
    buf.writeUInt32LE(40, 14);
    buf.writeInt32LE(w, 18);
    buf.writeInt32LE(h, 22);
    buf.writeUInt16LE(1, 26);
    buf.writeUInt16LE(24, 28);
    buf.writeUInt32LE(pixelBytes, 34);
    for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) {
      const off = 54 + y * rowSize + x * 3;
      buf[off] = 60; buf[off + 1] = 140; buf[off + 2] = 200;
    }
    fs.writeFileSync(path.join(dir, name), buf);
  }
}

test('read_image 成功路径：PNG/JPEG/WebP/GIF(多帧)/BMP，返回 [text,image]，长边≤2048，元数据与 blob 哈希一致', { skip: !SHARP_AVAILABLE && 'sharp/file-type 可选依赖未安装' }, async () => {
  const ws = makeTempDir('m1e-img-ok');
  try {
    await makeImage(ws, 'a.png', { width: 3000, height: 2000, format: 'png' });
    await makeImage(ws, 'b.jpg', { width: 640, height: 480, format: 'jpeg' });
    await makeImage(ws, 'c.webp', { width: 400, height: 300, format: 'webp' });
    await makeImage(ws, 'd.gif', { width: 120, height: 80, format: 'gif' });
    await makeImage(ws, 'e.bmp', { width: 100, height: 80, format: 'bmp' });
    for (const [file, expectFormat, expectFrames] of [
      ['a.png', 'png', 1],
      ['b.jpg', 'jpeg', 1],
      ['c.webp', 'webp', 1],
      ['d.gif', 'png', 2],
      ['e.bmp', 'png', 1],
    ]) {
      const r = await executeReadImage({ workspace: ws, args: { path: file }, imageConfig: IMAGE_CFG });
      assert.equal(r.ok, true, `${file}: ${r.contentBlocks?.[0]?.text}`);
      assert.equal(r.contentBlocks.length, 2);
      assert.equal(r.contentBlocks[0].type, 'text');
      assert.equal(r.contentBlocks[1].type, 'image');
      const meta = JSON.parse(r.contentBlocks[0].text);
      assert.equal(meta.path, file);
      assert.equal(meta.format, expectFormat, file);
      assert.equal(meta.frames, expectFrames, file);
      assert.ok(meta.width <= 2048 && meta.height <= 2048, '长边 ≤ 2048');
      assert.ok(meta.returnedBytes <= IMAGE_CFG.maxOutputBytes);
      assert.equal(meta.originalBytes, fs.statSync(path.join(ws, file)).size);
      assert.equal(Buffer.from(r.contentBlocks[1].dataBase64, 'base64').length, meta.returnedBytes, 'base64 可解码且字节数一致');
      assert.equal(r.contentBlocks[1].width, meta.width);
      assert.equal(r.contentBlocks[1].mimeType, meta.mimeType);
      assert.match(meta.sha256, /^[0-9a-f]{64}$/);
      assert.match(meta.resizedSha256, /^[0-9a-f]{64}$/);
    }
    // maxWidth/maxHeight 生效且不放大
    const small = await executeReadImage({ workspace: ws, args: { path: 'b.jpg', maxWidth: 200 }, imageConfig: IMAGE_CFG });
    assert.equal(small.ok, true);
    assert.ok(small.meta.width <= 200 && small.meta.height <= 480);
    const notBigger = await executeReadImage({ workspace: ws, args: { path: 'b.jpg', maxWidth: 4000 }, imageConfig: IMAGE_CFG });
    assert.ok(notBigger.ok === false, 'maxWidth 超过 image.maxLongEdge 走 invalid_args');
    assert.equal(notBigger.errorKind, 'invalid_args');
    assert.equal(outcomeForImageFailure(notBigger), 'completed');
    // 不给 maxWidth：不放大
    const orig = await executeReadImage({ workspace: ws, args: { path: 'b.jpg' }, imageConfig: IMAGE_CFG });
    assert.ok(orig.meta.width <= 640 && orig.meta.height <= 480);
  } finally {
    removeTempDir(ws);
  }
});

test('read_image EXIF 方向校正与失败分类：越界/不存在/目录/非图片/过大/像素过多/依赖缺失', { skip: !SHARP_AVAILABLE && 'sharp/file-type 可选依赖未安装' }, async () => {
  const ws = makeTempDir('m1e-img-fail');
  const outside = makeTempDir('m1e-img-outside');
  try {
    await makeImage(ws, 'rot.jpg', { width: 300, height: 200, format: 'jpeg', orientation: 6 });
    const rot = await executeReadImage({ workspace: ws, args: { path: 'rot.jpg' }, imageConfig: IMAGE_CFG });
    assert.equal(rot.ok, true, rot.contentBlocks?.[0]?.text);
    assert.equal(rot.meta.originalWidth, 200, 'orientation=6 时宽高交换');
    assert.equal(rot.meta.originalHeight, 300);
    assert.ok(rot.meta.width <= 300);

    fs.writeFileSync(path.join(ws, 'text.png'), 'this is not an image at all', 'utf8');
    fs.writeFileSync(path.join(ws, 'empty.png'), '');
    fs.mkdirSync(path.join(ws, 'adir'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.png'), 'x', 'utf8');
    const cases = [
      [{ path: '../outside.png' }, 'path_outside_workspace'],
      [{ path: path.join(outside, 'secret.png') }, 'path_outside_workspace'],
      [{ path: 'nope.png' }, 'not_found'],
      [{ path: 'adir' }, 'not_regular_file'],
      [{ path: 'text.png' }, 'unsupported_media_type'],
      [{ path: 'empty.png' }, 'unsupported_media_type'],
      [{ path: 'x.png', extra: 1 }, 'invalid_args'],
      [{ path: '' }, 'invalid_args'],
      [{ path: 'text.png', maxWidth: 10 }, 'invalid_args'],
    ];
    for (const [args, expectKind] of cases) {
      const r = await executeReadImage({ workspace: ws, args, imageConfig: IMAGE_CFG });
      assert.equal(r.ok, false, JSON.stringify(args));
      assert.equal(r.errorKind, expectKind, JSON.stringify(args));
      assert.equal(r.contentBlocks.length, 1);
      assert.ok(r.contentBlocks[0].text.startsWith(`read_image 失败（${expectKind}）`));
      assert.equal(outcomeForImageFailure(r), 'completed');
    }
    // 原始字节上限：不解码
    await makeImage(ws, 'big.png', { width: 800, height: 800, format: 'png' });
    const bigBytes = fs.statSync(path.join(ws, 'big.png')).size;
    const tooLarge = await executeReadImage({ workspace: ws, args: { path: 'big.png' }, imageConfig: { ...IMAGE_CFG, maxOriginalBytes: bigBytes - 1 } });
    assert.equal(tooLarge.errorKind, 'too_large');
    // 像素上限：不解码全图
    await makeImage(ws, 'pixels.png', { width: 1400, height: 1400, format: 'png' });
    const tooMany = await executeReadImage({ workspace: ws, args: { path: 'pixels.png' }, imageConfig: { ...IMAGE_CFG, maxPixels: 1_000_000 } });
    assert.equal(tooMany.errorKind, 'too_many_pixels');
    // 依赖缺失
    const noDeps = await executeReadImage({ workspace: ws, args: { path: 'rot.jpg' }, imageConfig: IMAGE_CFG, deps: { available: false, error: 'mock' } });
    assert.equal(noDeps.errorKind, 'image_dependency_missing');
    // 符号链接逃逸（POSIX / Windows 可创建 symlink 时）
    try {
      fs.symlinkSync(path.join(outside, 'secret.png'), path.join(ws, 'link.png'), 'file');
      const link = await executeReadImage({ workspace: ws, args: { path: 'link.png' }, imageConfig: IMAGE_CFG });
      assert.equal(link.errorKind, 'path_outside_workspace');
    } catch {
      /* 无权限创建符号链接时跳过该分支（Windows 普通用户） */
    }
    // schema 只含 path/maxWidth/maxHeight
    assert.deepEqual(Object.keys(READ_IMAGE_TOOL_SCHEMA.inputSchema.properties).sort(), ['maxHeight', 'maxWidth', 'path']);
    assert.deepEqual(READ_IMAGE_TOOL_SCHEMA.inputSchema.required, ['path']);
  } finally {
    removeTempDir(ws);
    removeTempDir(outside);
  }
});

test('read_image 全模型暴露：vision=false 仍暴露但强制调用写 action.rejected(vision_unsupported 明确文案)；vision=true 落 evidence/action.executed/image，无 base64 进账本', { skip: !SHARP_AVAILABLE && 'sharp/file-type 可选依赖未安装' }, async () => {
  const ws = makeTempDir('m1e-img-run');
  try {
    await makeImage(ws, 'pic.png', { width: 320, height: 240, format: 'png' });
    // non-vision
    {
      const model = createScriptedModel([{ text: '不应该调用' }]);
      const res = await runAgent({ workspace: ws, config: normalizeConfig({ model: { provider: 'openai-compatible', model: 'scripted', baseUrl: 'http://127.0.0.1:9/v1', vision: false } }), model, goal: 'nonvision' });
      assert.equal(res.status, 'idle');
      assert.ok(model.calls[0].tools.some((t) => t.name === 'read_image'), '非视觉也暴露 read_image schema');
      assert.deepEqual(model.calls[0].tools.map((t) => t.name), ['bash', 'read_image']);
      const ws2 = makeTempDir('m1e-img-nonvis');
      try {
        const m2 = createScriptedModel([{ toolCalls: [{ callId: 'c1', name: 'read_image', arguments: { path: 'pic.png' } }] }, { text: 'ok' }]);
        const r2 = await runAgent({ workspace: ws2, config: normalizeConfig({ model: { provider: 'openai-compatible', model: 'scripted', baseUrl: 'http://127.0.0.1:9/v1', vision: false } }), model: m2, goal: 'nonvision-call' });
        assert.equal(r2.status, 'idle');
        const rejected = ofType(eventsOf(ws2), 'action.rejected');
        assert.equal(rejected.length, 1);
        assert.match(rejected[0].data.reason, /^vision_unsupported：/);
        assert.match(rejected[0].data.reason, /当前模型\/厂商不支持读图（model\.vision=false）/);
        assert.match(rejected[0].data.reason, /可换支持视觉的模型或显式开启 model\.vision/);
        assert.equal(ofType(eventsOf(ws2), 'evidence.recorded').length, 0);
        assert.ok(!JSON.stringify(m2.calls[1].messages).includes('"type":"image"'));
      } finally {
        removeTempDir(ws2);
      }
    }
    // vision=true
    const model = createScriptedModel([
      { toolCalls: [{ callId: 'img1', name: 'read_image', arguments: { path: 'pic.png' } }] },
      { text: '已查看图片' },
    ]);
    const res = await runAgent({
      workspace: ws,
      config: normalizeConfig({ model: { provider: 'openai-compatible', model: 'scripted', baseUrl: 'http://127.0.0.1:9/v1', vision: true } }),
      model,
      goal: '查看图片',
    });
    assert.equal(res.status, 'idle', res.reason);
    assert.equal(model.calls[0].tools.length, 2);
    assert.ok(model.calls[0].tools.some((t) => t.name === 'read_image'));
    const events = eventsOf(ws);
    const types = events.map((e) => e.type);
    const regIdx = types.indexOf('action.registered');
    assert.ok(regIdx > 0);
    assert.equal(events[regIdx].data.tool, 'read_image');
    assert.deepEqual(events[regIdx].data.args, { path: 'pic.png' });
    const evIdx = events.findIndex((e) => e.type === 'evidence.recorded' && e.data.kind === 'image');
    const execIdx = events.findIndex((e) => e.type === 'action.executed' && e.data.tool === 'read_image');
    const evalIdx = events.findIndex((e) => e.type === 'expectation.evaluated' && e.data.actionId === events[execIdx].data.actionId);
    assert.ok(regIdx < evIdx && evIdx < execIdx && execIdx < evalIdx, '写序 registered → evidence → executed → evaluated');
    const ev = events[evIdx];
    assert.equal(ev.data.sourcePath, 'pic.png');
    assert.match(ev.data.sha256, /^sha256:[0-9a-f]{64}$/);
    assert.ok(ev.data.image && ev.data.image.format === 'png');
    const ex = events[execIdx];
    assert.equal(ex.data.outcome, 'completed');
    assert.equal(ex.data.exitCode, null);
    assert.equal(ex.data.argv, null);
    assert.equal(ex.data.stdout, null);
    assert.equal(ex.data.stderr, null);
    assert.equal(ex.data.preview, null);
    assert.deepEqual(ex.data.evidenceIds, [ev.data.evidenceId]);
    assert.ok(ex.data.image && ex.data.image.width === 320);
    const evaluated = events[evalIdx];
    assert.equal(evaluated.data.verdict, 'unjudged');
    assert.equal(evaluated.data.reason, 'read-only-tool');
    assert.ok(!JSON.stringify(events).includes('"dataBase64"'), 'base64 不进账本');
    // evidence blob 内容寻址且哈希匹配
    const shaHex = ev.data.image.resizedSha256;
    const blob = path.join(ws, '.rsi', 'blobs', shaHex.slice(0, 2), `${shaHex}.bin`);
    assert.ok(fs.existsSync(blob), '内核在证据阶段写返回图 blob');
    assert.equal(events[evIdx].data.image.resizedSha256, shaHex);
    // 从账本重建 messages：tool 消息保留文本 + image block
    const sessionId = res.sessionId;
    const runId = res.runId;
    const eventsAll = eventsOf(ws);
    const msgs = assembleRunMessages(eventsAll, { runId, sessionId, config: normalizeConfig({ model: { provider: 'openai-compatible', model: 'scripted', baseUrl: 'http://127.0.0.1:9/v1', vision: true } }), workspace: ws, vision: true });
    const toolMsg = msgs.find((m) => m.role === 'tool');
    assert.ok(Array.isArray(toolMsg.content), 'tool 消息 content 为 ContentBlock[]');
    assert.equal(toolMsg.content[0].type, 'text');
    assert.equal(toolMsg.content[1].type, 'image');
    assert.equal(toolMsg.content[1].mimeType, 'image/png');
    assert.ok(toolMsg.content[1].dataBase64.length > 100);
    // 模型第二次调用看到图像块
    const secondCallTool = model.calls[1].messages.find((m) => m.role === 'tool');
    assert.ok(Array.isArray(secondCallTool.content) && secondCallTool.content.some((b) => b.type === 'image'));
    // 非视觉重建：只文本 + 说明
    const msgsNoVis = assembleRunMessages(eventsAll, { runId, sessionId, config: normalizeConfig({ model: { provider: 'openai-compatible', model: 'scripted', baseUrl: 'http://127.0.0.1:9/v1', vision: false } }), workspace: ws, vision: false });
    const toolNoVis = msgsNoVis.find((m) => m.role === 'tool');
    assert.equal(typeof toolNoVis.content, 'string');
    assert.match(toolNoVis.content, /图像未附加/);
    // blob 缺失：文本退化不抛错
    fs.rmSync(blob, { force: true });
    const msgsMissing = assembleRunMessages(eventsAll, { runId, sessionId, config: normalizeConfig({ model: { provider: 'openai-compatible', model: 'scripted', baseUrl: 'http://127.0.0.1:9/v1', vision: true } }), workspace: ws, vision: true });
    const toolMissing = msgsMissing.find((m) => m.role === 'tool');
    assert.equal(typeof toolMissing.content, 'string');
    assert.match(toolMissing.content, /blob 缺失/);
  } finally {
    removeTempDir(ws);
  }
});

test('依赖与静态边界：sharp/file-type 精确版本在 optionalDependencies；主循环/账本/评估器/bash 不静态 import 图像依赖', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['@anthropic-ai/sdk', 'openai']);
  assert.equal(pkg.optionalDependencies.sharp, '0.35.6');
  assert.equal(pkg.optionalDependencies['file-type'], '22.3.0');
  assert.equal(pkg.optionalDependencies.yaml, '2.9.1');
  assert.ok(pkg.engines.node.includes('22.20.0'));
  for (const rel of ['src/kernel/loop.mjs', 'src/kernel/context.mjs', 'src/kernel/ledger.mjs', 'src/kernel/eval.mjs', 'src/kernel/bash.mjs', 'src/cli/rsi.mjs']) {
    const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(!/from ['"](?:sharp|file-type)['"]/.test(text), `${rel} 不得静态 import sharp/file-type`);
    assert.ok(!/import\(['"]sharp['"]\)/.test(text), `${rel} 的 sharp import 只允许在 image.mjs`);
  }
  const img = fs.readFileSync(path.join(REPO_ROOT, 'src/kernel/image.mjs'), 'utf8');
  assert.match(img, /import\('sharp'\)/);
  assert.match(img, /import\('file-type'\)/);
});

test('loadImageDeps：可选依赖可用时返回 sharp/file-type；read_image schema 无多余字段', { skip: !SHARP_AVAILABLE && 'sharp/file-type 可选依赖未安装' }, async () => {
  const d = await loadImageDeps();
  assert.equal(d.available, true);
  assert.equal(typeof d.sharp, 'function');
  assert.equal(typeof d.fileTypeFromBuffer, 'function');
  assert.equal(READ_IMAGE_TOOL_SCHEMA.name, 'read_image');
  assert.equal(READ_IMAGE_TOOL_SCHEMA.inputSchema.additionalProperties, false);
  // CLI 文件存在（read_image 由内核暴露，不存在独立 CLI 工具）
  assert.ok(fs.existsSync(CLI_PATH));
  void pathToFileURL;
});

test('能力表：deepseek-flash 是已知视觉模型；未知模型保持保守默认', () => {
  const flash = getCapabilities('deepseek-flash', 'openai-compatible');
  assert.equal(flash.capability, 'known');
  assert.equal(flash.vision, true);
  assert.equal(flash.contextWindow, 1_000_000);
  assert.equal(flash.maxTokens, 64_000);
  assert.equal(flash.reasoning, false);
  assert.equal(flash.usage.cacheRead, false);
  assert.equal(flash.usage.cacheWrite, false);
  const unknown = getCapabilities('totally-unknown-model-xyz', 'openai-compatible');
  assert.equal(unknown.capability, 'unknown');
  assert.equal(unknown.vision, false);
});

test('deepseek-flash 配置推断 vision=true；未知模型也暴露 read_image schema', async () => {
  const ws = makeTempDir('m1e-img-unknown');
  try {
    const flashCfg = normalizeConfig({ model: { provider: 'openai-compatible', model: 'deepseek-flash', baseUrl: 'http://127.0.0.1:9/v1' } });
    assert.equal(flashCfg.model.vision, true, 'deepseek-flash 应推断为视觉模型');
    const unknownModel = createScriptedModel([{ text: 'ok' }]);
    const r = await runAgent({
      workspace: ws,
      config: normalizeConfig({ model: { provider: 'openai-compatible', model: 'totally-unknown-model-xyz', baseUrl: 'http://127.0.0.1:9/v1' } }),
      model: unknownModel,
      goal: '未知模型工具表',
    });
    assert.equal(r.status, 'idle');
    assert.ok(unknownModel.calls[0].tools.some((t) => t.name === 'read_image'), '未知模型也暴露 read_image schema');
    assert.deepEqual(unknownModel.calls[0].tools.map((t) => t.name), ['bash', 'read_image']);
  } finally {
    removeTempDir(ws);
  }
});

test('依赖缺失：read_image schema 仍暴露，调用返回明确 image_dependency_missing 文本且不崩', async () => {
  const ws = makeTempDir('m1e-img-nodeps');
  try {
    const model = createScriptedModel([{ toolCalls: [{ callId: 'c1', name: 'read_image', arguments: { path: 'pic.png' } }] }, { text: 'ok' }]);
    const r = await runAgent({
      workspace: ws,
      config: normalizeConfig({ model: { provider: 'openai-compatible', model: 'scripted', baseUrl: 'http://127.0.0.1:9/v1', vision: true } }),
      model,
      goal: '缺依赖调用',
      imageDepsOverride: { available: false, error: 'mock-missing' },
    });
    assert.equal(r.status, 'idle');
    assert.ok(model.calls[0].tools.some((t) => t.name === 'read_image'), '缺依赖不隐藏 schema');
    const rejected = ofType(eventsOf(ws), 'action.rejected');
    assert.equal(rejected.length, 1);
    assert.match(rejected[0].data.reason, /^image_dependency_missing：/);
    assert.match(rejected[0].data.reason, /sharp\/file-type/);
    assert.equal(ofType(eventsOf(ws), 'evidence.recorded').length, 0);
  } finally {
    removeTempDir(ws);
  }
});

test('C4 BMP 像素上限：在解码/分配像素内存前按 DIB 尺寸检查（伪造超大 DIB 尺寸 → too_many_pixels）', { skip: !SHARP_AVAILABLE && 'sharp/file-type 可选依赖未安装' }, async () => {
  const ws = makeTempDir('m1e-c4-bmp');
  try {
    await makeImage(ws, 'huge.bmp', { format: 'bmp' });
    const file = path.join(ws, 'huge.bmp');
    const buf = fs.readFileSync(file);
    buf.writeInt32LE(100000, 18);
    buf.writeInt32LE(100000, 22);
    fs.writeFileSync(file, buf);
    const r = await executeReadImage({ workspace: ws, args: { path: 'huge.bmp' }, imageConfig: { ...IMAGE_CFG, maxPixels: 1000 } });
    assert.equal(r.ok, false);
    assert.equal(r.errorKind, 'too_many_pixels');
  } finally {
    removeTempDir(ws);
  }
});
