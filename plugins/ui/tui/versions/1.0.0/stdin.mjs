// 原始 stdin 解析器（M1e TUI）：不使用 readline.emitKeypressEvents。
// 统一在字节层消费键盘、括号粘贴与鼠标报告（SGR 1006 + X10）。关键保证：
//   - `ESC[<b;x;yM` / `ESC[<...m` 以及 `ESC[M...` 即使被拆成多个 chunk，也会在解析层被完整吞掉；
//     数字/分号/字母绝不会作为可打印按键进入输入框。
//   - 光标键、Home/End/PgUp/PgDn/Delete/Backspace/Tab/Shift+Tab/Escape/Alt+Enter/Ctrl 键与括号粘贴保持可用。
// 解析器不触碰终端，只通过 onKey/onMouse/onPaste 回调输出规范化事件。
import { StringDecoder } from 'node:string_decoder';
import { parseMouseSgr } from './mouse.mjs';

const ESC = 0x1b;
const PASTE_START = Buffer.from('\u001b[200~', 'latin1');
const PASTE_END = Buffer.from('\u001b[201~', 'latin1');

const CSI_KEYS = new Map([
  ['\u001b[A', 'Up'],
  ['\u001b[B', 'Down'],
  ['\u001b[C', 'Right'],
  ['\u001b[D', 'Left'],
  ['\u001b[H', 'Home'],
  ['\u001b[F', 'End'],
  ['\u001b[Z', 'Shift+Tab'],
  ['\u001b[1~', 'Home'],
  ['\u001b[4~', 'End'],
  ['\u001b[7~', 'Home'],
  ['\u001b[8~', 'End'],
  ['\u001b[3~', 'Delete'],
  ['\u001b[5~', 'PgUp'],
  ['\u001b[6~', 'PgDn'],
  ['\u001bOA', 'Up'],
  ['\u001bOB', 'Down'],
  ['\u001bOC', 'Right'],
  ['\u001bOD', 'Left'],
  ['\u001bOH', 'Home'],
  ['\u001bOF', 'End'],
]);

function startsWithBuf(pending, prefix) {
  return pending.length >= prefix.length && pending.subarray(0, prefix.length).equals(prefix);
}

function mouseEventFromCode(cb, col, row) {
  const shift = (cb & 4) !== 0;
  const alt = (cb & 8) !== 0;
  const ctrl = (cb & 16) !== 0;
  const base = cb & ~(4 | 8 | 16);
  let wheel = null;
  if (base === 64) wheel = 'up';
  else if (base === 65) wheel = 'down';
  return { button: base, base, col, row, action: 'press', wheel, shift, alt, ctrl };
}

function ctrlToken(ch) {
  if (ch === '\r' || ch === '\n') return 'Enter';
  if (ch === '\t') return 'Tab';
  if (ch === '\u007f' || ch === '\b') return 'Backspace';
  if (ch === '\u0001') return 'Ctrl+A';
  if (ch === '\u0003') return 'Ctrl+C';
  if (ch === '\u0004') return 'Ctrl+D';
  if (ch === '\u0005') return 'Ctrl+E';
  if (ch === '\u000c') return 'Ctrl+L';
  if (ch === '\u0015') return 'Ctrl+U';
  if (ch === '\u0017') return 'Ctrl+W';
  return null;
}

/**
 * 创建 stdin 解析器。push 可接收 Buffer 或字符串（任意 chunk 边界）。
 * 返回 { push, flush, dispose, pendingBytes }。
 */
export function createStdinParser({ onKey = null, onMouse = null, onPaste = null, escapeTimeoutMs = 60 } = {}) {
  const decoder = new StringDecoder('utf8');
  let pending = Buffer.alloc(0);
  let pasting = null; // Buffer：括号粘贴进行中的原始字节
  let timer = null;
  let disposed = false;

  const emitKey = (token) => {
    if (token && !disposed) onKey?.(token);
  };
  const emitMouse = (ev) => {
    if (ev && !disposed) onMouse?.(ev);
  };
  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const armTimer = () => {
    if (timer || disposed) return;
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, Math.max(1, Number(escapeTimeoutMs) || 60));
    if (typeof timer.unref === 'function') timer.unref();
  };

  const handleText = (text) => {
    for (const ch of Array.from(text)) {
      const token = ctrlToken(ch);
      if (token) {
        emitKey(token);
        continue;
      }
      const cp = ch.codePointAt(0);
      if (cp < 0x20 || cp === 0x7f) continue;
      emitKey(ch);
    }
  };

  // 返回 'consumed' | 'need-more'。只处理 pending 起始的 ESC 序列。
  const handleEscape = () => {
    if (pending.length < 2) return 'need-more';
    const b1 = pending[1];
    if (b1 === 0x5b) {
      // CSI：ESC [
      if (pending.length < 3) return 'need-more';
      const b2 = pending[2];
      if (b2 === 0x3c) {
        // SGR 鼠标：ESC [ < params M/m。找到终止符即完整消费；任何片段都不得漏成文本。
        let end = -1;
        for (let i = 3; i < pending.length; i += 1) {
          const b = pending[i];
          if (b === 0x4d || b === 0x6d) {
            end = i;
            break;
          }
        }
        if (end === -1) {
          if (pending.length > 64) {
            pending = Buffer.alloc(0);
            return 'consumed';
          }
          return 'need-more';
        }
        const seq = pending.subarray(0, end + 1).toString('latin1');
        const ev = parseMouseSgr(seq);
        if (ev) emitMouse(ev);
        pending = pending.subarray(end + 1);
        return 'consumed';
      }
      if (b2 === 0x4d) {
        // X10 鼠标：ESC [ M Cb Cx Cy（3 个原始字节，可能是高位字节）。
        if (pending.length < 6) return 'need-more';
        const cb = pending[3] - 32;
        const col = pending[4] - 32;
        const row = pending[5] - 32;
        emitMouse(mouseEventFromCode(cb, col, row));
        pending = pending.subarray(6);
        return 'consumed';
      }
      if (startsWithBuf(pending, PASTE_START)) {
        pending = pending.subarray(PASTE_START.length);
        pasting = Buffer.alloc(0);
        return 'consumed';
      }
      // 通用 CSI：参数字节 0x20-0x3f，终止字节 0x40-0x7e；未知序列整体忽略。
      let i = 2;
      while (i < pending.length) {
        const b = pending[i];
        if (b >= 0x40 && b <= 0x7e) break;
        if (b < 0x20 || b > 0x3f) {
          // 非法/不完整 CSI：吞掉 ESC [ 后重试，期间不会把参数当文本。
          pending = pending.subarray(2);
          return 'consumed';
        }
        i += 1;
      }
      if (i >= pending.length) {
        if (pending.length > 64) {
          pending = Buffer.alloc(0);
          return 'consumed';
        }
        return 'need-more';
      }
      const seq = pending.subarray(0, i + 1).toString('latin1');
      pending = pending.subarray(i + 1);
      const token = CSI_KEYS.get(seq);
      if (token) emitKey(token);
      return 'consumed';
    }
    if (b1 === 0x4f) {
      // SS3：ESC O X
      if (pending.length < 3) return 'need-more';
      const seq = pending.subarray(0, 3).toString('latin1');
      pending = pending.subarray(3);
      const token = CSI_KEYS.get(seq);
      if (token) emitKey(token);
      return 'consumed';
    }
    if (b1 === 0x5d || b1 === 0x50 || b1 === 0x5f) {
      // OSC / DCS / APC：消费到 BEL 或 ST（ESC \），忽略内容。
      let end = -1;
      let len = 0;
      for (let i = 2; i < pending.length; i += 1) {
        if (pending[i] === 0x07) {
          end = i;
          len = 1;
          break;
        }
        if (pending[i] === ESC && pending[i + 1] === 0x5c) {
          end = i;
          len = 2;
          break;
        }
      }
      if (end === -1) {
        if (pending.length > 512) {
          pending = Buffer.alloc(0);
          return 'consumed';
        }
        return 'need-more';
      }
      pending = pending.subarray(end + len);
      return 'consumed';
    }
    if (b1 === 0x0d || b1 === 0x0a) {
      pending = pending.subarray(2);
      emitKey('Alt+Enter');
      return 'consumed';
    }
    if (b1 === ESC) {
      pending = pending.subarray(1);
      emitKey('Escape');
      return 'consumed';
    }
    if (b1 >= 0x20 && b1 !== 0x7f) {
      // Alt+可打印字符：当前 UI 不使用，忽略（绝不能把字面量插入输入框）。
      pending = pending.subarray(2);
      return 'consumed';
    }
    // ESC + 其它控制字符：先当作 Escape，剩余字节重新解析。
    pending = pending.subarray(1);
    emitKey('Escape');
    return 'consumed';
  };

  const parse = () => {
    clearTimer();
    for (;;) {
      if (pasting !== null) {
        const endIdx = pending.indexOf(PASTE_END);
        if (endIdx === -1) {
          const keep = Math.min(pending.length, PASTE_END.length - 1);
          const safe = pending.length - keep;
          if (safe > 0) {
            pasting = Buffer.concat([pasting, pending.subarray(0, safe)]);
            pending = pending.subarray(safe);
          }
          break;
        }
        const all = Buffer.concat([pasting, pending.subarray(0, endIdx)]);
        pasting = null;
        pending = pending.subarray(endIdx + PASTE_END.length);
        onPaste?.(new TextDecoder('utf-8').decode(all));
        continue;
      }
      if (pending.length === 0) break;
      if (pending[0] !== ESC) {
        const escIdx = pending.indexOf(ESC);
        const end = escIdx === -1 ? pending.length : escIdx;
        const chunk = pending.subarray(0, end);
        pending = pending.subarray(end);
        handleText(decoder.write(chunk));
        continue;
      }
      const step = handleEscape();
      if (step === 'need-more') break;
    }
    if (pasting === null && pending.length > 0) armTimer();
  };

  // 超时：单独的 ESC → Escape；不完整的 ESC/鼠标/CSI → 丢弃（绝不漏成可打印文本）。
  const flush = () => {
    if (disposed) return;
    clearTimer();
    if (pasting !== null) return;
    if (pending.length === 0) return;
    if (pending.length === 1 && pending[0] === ESC) {
      pending = Buffer.alloc(0);
      emitKey('Escape');
      return;
    }
    if (pending[0] === ESC) {
      pending = Buffer.alloc(0);
      return;
    }
    parse();
  };

  return {
    push(chunk) {
      if (disposed) return;
      if (chunk !== undefined && chunk !== null) {
        if (Buffer.isBuffer(chunk)) pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
        else pending = pending.length === 0 ? Buffer.from(String(chunk), 'utf8') : Buffer.concat([pending, Buffer.from(String(chunk), 'utf8')]);
      }
      parse();
    },
    flush,
    dispose() {
      disposed = true;
      clearTimer();
      pending = Buffer.alloc(0);
      pasting = null;
    },
    get pendingBytes() {
      return pending.length;
    },
  };
}

export { PASTE_START, PASTE_END };
