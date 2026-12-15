// 交互输入驱动（M1e TUI）：把原始 stdin 解析器（stdin.mjs）接到 controller / render hits。
// 按键、括号粘贴、鼠标滚轮/点击全部在这里串行处理；main.mjs 只负责终端读写与生命周期。
// 这样 SGR 鼠标序列（含跨 chunk 拆分）在进入 controller 之前就被完整消费，绝不会变成输入框文本。
import { createStdinParser } from './stdin.mjs';
import { hitTest } from './mouse.mjs';
import { pasteText } from './input.mjs';

/**
 * @param {object} opts
 * @param {object} opts.controller createController() 返回值
 * @param {() => Array} [opts.getHits] 最近一帧的点击区域
 * @param {() => void} [opts.draw] 重绘回调
 * @param {(code:number)=>void} [opts.finish] 退出回调
 * @param {() => boolean} [opts.isClosed]
 */
export function createInputDriver({ controller, getHits = () => [], draw = () => {}, finish = () => {}, isClosed = () => false } = {}) {
  let chain = Promise.resolve();
  const flashError = (text) => {
    try {
      controller.state.flash = { text, kind: 'error', at: Date.now() };
    } catch {
      /* controller 不可用 */
    }
  };
  const enqueue = (fn) => {
    chain = chain
      .then(fn)
      .catch((err) => {
        flashError(`处理输入失败：${err?.message ?? err}`);
        try {
          draw();
        } catch {
          /* ignore */
        }
      });
    return chain;
  };

  const parser = createStdinParser({
    onKey: (token) => {
      enqueue(async () => {
        if (isClosed()) return;
        const beforeTab = controller.state.tab;
        const beforeOverlay = controller.state.overlay?.type ?? null;
        try {
          await controller.handleKey(token);
        } catch (err) {
          flashError(`处理按键失败：${err?.message ?? err}`);
        }
        if (controller.state.tab !== beforeTab || (controller.state.overlay?.type ?? null) !== beforeOverlay) {
          controller.state.scrollFromBottom = 0;
        }
        draw();
        if (controller.state.exitRequested) finish(controller.state.exitCode);
      });
    },
    onPaste: (text) => {
      enqueue(async () => {
        if (isClosed()) return;
        // 括号粘贴：一次性插入当前光标处（保留换行，不把换行当 Enter 提交）。
        controller.state.input = pasteText(controller.state.input, text);
        draw();
      });
    },
    onMouse: (ev) => {
      enqueue(async () => {
        if (isClosed() || !ev || ev.shift) return; // Shift+拖拽交给终端本地选择复制
        if (ev.wheel === 'up') {
          controller.state.scrollFromBottom = (controller.state.scrollFromBottom || 0) + 3;
          draw();
          return;
        }
        if (ev.wheel === 'down') {
          controller.state.scrollFromBottom = Math.max(0, (controller.state.scrollFromBottom || 0) - 3);
          draw();
          return;
        }
        if (ev.action !== 'press' || ev.base !== 0) return; // 左键点击（SGR 1000 base 0）
        const hit = hitTest(getHits(), ev.col, ev.row);
        try {
          await controller.handleMouseClick(hit?.action ?? null);
        } catch (err) {
          flashError(`处理点击失败：${err?.message ?? err}`);
        }
        draw();
      });
    },
  });

  return {
    parser,
    push(chunk) {
      parser.push(chunk);
      return chain;
    },
    flush() {
      parser.flush();
      return chain;
    },
    dispose() {
      parser.dispose();
    },
    get settled() {
      return chain;
    },
  };
}
