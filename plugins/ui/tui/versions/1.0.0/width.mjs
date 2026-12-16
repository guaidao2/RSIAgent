// 终端显示宽度（M1e TUI）：CJK/全角计 2 列、组合字符 0 列、tab 展开为 4 空格；截断不拆宽字符。
export function charWidth(cp) {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  // 组合字符 / 零宽
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x0483 && cp <= 0x0489) ||
    (cp >= 0x0591 && cp <= 0x05bd) ||
    (cp >= 0x0610 && cp <= 0x061a) ||
    (cp >= 0x064b && cp <= 0x065f) ||
    (cp >= 0x0e31 && cp <= 0x0e3a) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x2064) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  ) {
    return 0;
  }
  // 东亚宽字符
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2329 && cp <= 0x232a) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function stringWidth(str) {
  let w = 0;
  for (const ch of String(str ?? '')) {
    if (ch === '\t') {
      w += 4;
      continue;
    }
    w += charWidth(ch.codePointAt(0));
  }
  return w;
}

// ANSI 转义序列：CSI（SGR 颜色等）、OSC、以及两字节 ESC 序列（用于剥离/保留内部着色）。
const ANSI_ESC_RE = /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-9;?]*[ -\/]*[@-~]|[@-Z\\-_])/g;
const ANSI_CSI_SPLIT_RE = /(\u001b\[[0-9;?]*[ -\/]*[@-~])/g;

/** 去掉 ANSI 转义序列（不改变其余字符）；用于宽度计算与「是否残留控制序列」校验。 */
export function stripAnsi(str) {
  return String(str ?? '').replace(ANSI_ESC_RE, '');
}

/** 是否含 CSI 控制序列。 */
export function hasAnsi(str) {
  return /\u001b\[[0-9;?]*[ -\/]*[@-~]/.test(String(str ?? ''));
}

/** 含 ANSI 着色行的可见宽度（转义序列占 0 列）。 */
export function ansiStringWidth(str) {
  return stringWidth(stripAnsi(str));
}

/**
 * 截断到可见宽度 ≤ maxWidth 并保留 SGR 颜色（截断处补 reset，再补省略号）。
 * 只用于已受信任的内部着色行；普通/外部内容走 truncateToWidth（会剥掉 ESC，防止终端注入）。
 */
export function truncateAnsiToWidth(str, maxWidth, ellipsis = '…') {
  const raw = String(str ?? '');
  if (maxWidth <= 0) return '';
  const parts = raw.split(ANSI_CSI_SPLIT_RE);
  const isEsc = (p) => p.length > 1 && p.charCodeAt(0) === 0x1b && p.charCodeAt(1) === 0x5b; // ESC [
  const sgrOnly = (p) => (p.endsWith('m') ? p : '');
  let total = 0;
  for (const p of parts) total += isEsc(p) ? 0 : stringWidth(sanitizeText(p));
  if (total <= maxWidth) return parts.map((p) => (isEsc(p) ? sgrOnly(p) : sanitizeText(p))).join('');
  const ellW = stringWidth(ellipsis);
  const budget = Math.max(0, maxWidth - ellW);
  let out = '';
  let w = 0;
  let sgrOpen = false;
  let cut = false;
  for (const p of parts) {
    if (isEsc(p)) {
      if (!p.endsWith('m')) continue;
      out += p;
      sgrOpen = p !== '\u001b[0m' && p !== '\u001b[m';
      continue;
    }
    for (const ch of sanitizeText(p)) {
      const cw = charWidth(ch.codePointAt(0));
      if (w + cw > budget) {
        cut = true;
        break;
      }
      out += ch;
      w += cw;
    }
    if (cut) break;
  }
  if (sgrOpen) out += '\u001b[0m';
  return `${out}${ellipsis}`;
}

/** 含 ANSI 行的左/右/居中补齐（超长先按可见宽度截断；补齐不算错位）。 */
export function padAnsiToWidth(str, width, align = 'left') {
  const s = truncateAnsiToWidth(str, width);
  const pad = Math.max(0, width - ansiStringWidth(s));
  if (align === 'right') return `${' '.repeat(pad)}${s}`;
  if (align === 'center') {
    const left = Math.floor(pad / 2);
    return `${' '.repeat(left)}${s}${' '.repeat(pad - left)}`;
  }
  return `${s}${' '.repeat(pad)}`;
}

/** 清理控制字符（保留普通文本），tab 展开为 4 个空格，换行替换为 ⏎ 由调用方决定。 */
export function sanitizeText(str) {
  return String(str ?? '')
    .replace(/\t/g, '    ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}

/** 截断到显示宽度 ≤ maxWidth；超长结尾加省略号（不拆宽字符）。 */
export function truncateToWidth(str, maxWidth, ellipsis = '…') {
  const s = sanitizeText(str);
  if (maxWidth <= 0) return '';
  if (stringWidth(s) <= maxWidth) return s;
  const ellW = stringWidth(ellipsis);
  const budget = Math.max(0, maxWidth - ellW);
  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = ch === '\t' ? 4 : charWidth(ch.codePointAt(0));
    if (w + cw > budget) break;
    out += ch;
    w += cw;
  }
  return `${out}${ellipsis}`;
}

/** 左对齐补空格到指定显示宽度（超长先截断）；不产生行尾无关空白之外的字符。 */
export function padToWidth(str, width, align = 'left') {
  const s = truncateToWidth(str, width);
  const pad = Math.max(0, width - stringWidth(s));
  if (align === 'right') return `${' '.repeat(pad)}${s}`;
  if (align === 'center') {
    const left = Math.floor(pad / 2);
    return `${' '.repeat(left)}${s}${' '.repeat(pad - left)}`;
  }
  return `${s}${' '.repeat(pad)}`;
}

/** 按显示宽度折行（保留宽字符完整；用于输入框多行等）。 */
export function wrapToWidth(str, width) {
  const out = [];
  for (const rawLine of String(str ?? '').split('\n')) {
    let line = '';
    let w = 0;
    for (const ch of sanitizeText(rawLine)) {
      const cw = ch === '\t' ? 4 : charWidth(ch.codePointAt(0));
      if (cw > 0 && w + cw > width) {
        out.push(line);
        line = '';
        w = 0;
      }
      line += ch;
      w += cw;
    }
    out.push(line);
  }
  return out;
}
