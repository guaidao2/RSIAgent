// 终端鼠标报告（M1e TUI）：SGR 1006 + 1000（点击/滚轮；不启用移动追踪 1002，减少干扰）。
// 进入时开启，退出/异常/what-is 时关闭；Shift+拖拽由终端本地选择/复制（xterm 约定），
// 应用只处理滚轮（以及可选的左键），不吞普通键盘/Ctrl-C/粘贴输入。
export const MOUSE_ENABLE = '\u001b[?1000h\u001b[?1006h';
export const MOUSE_DISABLE = '\u001b[?1006l\u001b[?1000l';

/**
 * 解析单个 SGR 鼠标序列：ESC [ < button ; col ; row (M|m)。
 * 返回 {button, base, col, row, action, wheel, shift, alt, ctrl} 或 null。
 */
export function parseMouseSgr(seq) {
  const m = /^\u001b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(String(seq ?? ''));
  if (!m) return null;
  const code = Number(m[1]);
  const col = Number(m[2]);
  const row = Number(m[3]);
  const shift = (code & 4) !== 0;
  const alt = (code & 8) !== 0;
  const ctrl = (code & 16) !== 0;
  const base = code & ~(4 | 8 | 16);
  let wheel = null;
  if (base === 64) wheel = 'up';
  else if (base === 65) wheel = 'down';
  return { button: base, base, col, row, action: m[4] === 'M' ? 'press' : 'release', wheel, shift, alt, ctrl };
}

/** 从一个数据块中提取所有完整的 SGR 鼠标序列；返回事件数组（忽略不完整/非鼠标片段）。 */
export function extractMouseEvents(text) {
  const out = [];
  const re = /\u001b\[<(\d+);(\d+);(\d+)([Mm])/g;
  let m;
  while ((m = re.exec(String(text ?? ''))) !== null) {
    const ev = parseMouseSgr(m[0]);
    if (ev) out.push(ev);
  }
  return out;
}

/**
 * 把 1 基终端鼠标列/行（col/row）映射到渲染帧给出的点击区域 hits。
 * hit 形如 { x0, y0, w, h, action }，x0/y0 为 0 基显示列/行；宽字符按显示宽度计算。
 * 命中返回 hit，否则 null。后绘制的区域优先（hits 数组末尾优先）。
 */
export function hitTest(hits, col, row) {
  const x = Number(col) - 1;
  const y = Number(row) - 1;
  if (!Array.isArray(hits) || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  for (let i = hits.length - 1; i >= 0; i -= 1) {
    const h = hits[i];
    if (!h || typeof h.action !== 'string') continue;
    const w = Number(h.w ?? 0);
    const hh = Number(h.h ?? 1);
    const y0 = Number(h.y0 ?? h.y);
    if (!Number.isFinite(y0)) continue;
    if (x >= h.x0 && x < h.x0 + w && y >= y0 && y < y0 + hh) return h;
  }
  return null;
}
