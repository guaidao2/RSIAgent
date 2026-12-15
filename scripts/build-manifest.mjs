#!/usr/bin/env node
// 发版/合入后重算内核清单 manifest.json：node scripts/build-manifest.mjs
// 等价终端命令：rsi verify --write-manifest（动作内退出 2）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildKernelManifest } from '../src/kernel/integrity.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const manifest = buildKernelManifest(root);
const dest = path.join(root, 'manifest.json');
const tmp = path.join(root, `.manifest.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
const fd = fs.openSync(tmp, 'w');
try {
  fs.writeFileSync(fd, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.fsyncSync(fd);
} finally {
  fs.closeSync(fd);
}
fs.renameSync(tmp, dest);
process.stdout.write(`${JSON.stringify({ ok: true, manifestSha: manifest.manifestSha, files: manifest.files.length })}\n`);
