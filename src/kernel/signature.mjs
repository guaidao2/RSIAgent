// 错误签名归一化（docs/m1a-contract.md §6.5）。
import { sha256Tag } from './ledger.mjs';

const ANSI_CSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const HEX_RUN_RE = /[0-9a-fA-F]{8,}/g;
const DIGIT_RUN_RE = /\d+/g;

/** 把文本归一为单行错误签名材料；空文本返回 ''。 */
export function normalizeErrorLine(text, { workspace = '' } = {}) {
  let s = String(text ?? '');
  s = s.replace(ANSI_CSI_RE, '');
  // 第一个非空行
  let line = '';
  for (const raw of s.split(/\r?\n/)) {
    if (raw.trim() !== '') {
      line = raw;
      break;
    }
  }
  if (!line) return '';
  if (typeof workspace === 'string' && workspace.length > 0) {
    const abs = workspace;
    const posix = abs.replace(/\\/g, '/');
    const variants = new Set([abs, posix]);
    // 排序：长串优先，避免前缀替换后残留
    for (const v of [...variants].sort((a, b) => b.length - a.length)) {
      if (v.length > 1) line = line.split(v).join('<ws>');
    }
    // 去掉可能残留的工作区前缀变体（Windows 大小写不敏感）
    if (process.platform === 'win32') {
      const lowerLine = line.toLowerCase();
      const lowerPosix = posix.toLowerCase();
      let idx = lowerLine.indexOf(lowerPosix);
      while (idx !== -1) {
        line = `${line.slice(0, idx)}<ws>${line.slice(idx + posix.length)}`;
        idx = line.toLowerCase().indexOf(lowerPosix);
      }
    }
  }
  line = line.replace(/\s+/g, ' ').trim();
  line = line.replace(HEX_RUN_RE, '<hex>');
  line = line.replace(DIGIT_RUN_RE, '<n>');
  const chars = Array.from(line);
  if (chars.length > 200) line = chars.slice(0, 200).join('');
  return line;
}

/** 完整 errorSig：sha256:<64hex>。normalized 来自 normalizeErrorLine。 */
export function errorSigFor({ tool, outcome, exitCode = null, normalized }) {
  const exit = exitCode === null || exitCode === undefined ? '' : String(exitCode);
  return sha256Tag(`${tool}\n${outcome}\n${exit}\n${normalized ?? ''}`);
}

/** 动作的 errorSig（bash）：总是返回哈希（即使 stderr 为空）。 */
export function actionErrorSig({ stderrText, workspace, outcome, exitCode }) {
  const normalized = normalizeErrorLine(stderrText, { workspace });
  return errorSigFor({ tool: 'bash', outcome, exitCode, normalized });
}

/**
 * runner 对工具子进程的 errorSig：成功或无 stderr 非空行返回 null。
 * success 由调用方判定（outcome completed 且 exitCode===0）。
 */
export function toolErrorSig({ tool, stderrText, workspace, outcome, exitCode, success }) {
  if (success) return null;
  const normalized = normalizeErrorLine(stderrText, { workspace });
  if (!normalized) return null;
  return errorSigFor({ tool, outcome, exitCode, normalized });
}
