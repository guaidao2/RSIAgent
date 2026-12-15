// TUI 按键归一化（M1e 改版）：功能键→内部 token；未知控制序列绝不落入可打印文本。
export function normalizeKey(str, key) {
  if (!key) return null;
  if (key.ctrl) {
    const name = key.name ?? str;
    if (name === 'c') return 'Ctrl+C';
    if (name === 'a') return 'Ctrl+A';
    if (name === 'e') return 'Ctrl+E';
    if (name === 'u') return 'Ctrl+U';
    if (name === 'w') return 'Ctrl+W';
    if (name === 'j') return 'Ctrl+J';
    if (name === 'l') return 'Ctrl+L';
    if (name === 'd') return 'Ctrl+D';
    if (name === 'left') return 'Ctrl+Left';
    if (name === 'right') return 'Ctrl+Right';
    if (name === 'home') return 'Ctrl+A';
    if (name === 'end') return 'Ctrl+E';
    return null;
  }
  if (key.meta && (key.name === 'return' || key.name === 'enter')) return 'Alt+Enter';
  switch (key.name) {
    case 'return':
    case 'enter':
      return 'Enter';
    case 'escape':
      return 'Escape';
    case 'tab':
      return 'Tab';
    case 'backtab':
      return 'Shift+Tab';
    case 'backspace':
      return 'Backspace';
    case 'delete':
      return 'Delete';
    case 'left':
      return 'Left';
    case 'right':
      return 'Right';
    case 'home':
      return 'Home';
    case 'end':
      return 'End';
    case 'pageup':
      return 'PgUp';
    case 'pagedown':
      return 'PgDn';
    case 'up':
      return 'Up';
    case 'down':
      return 'Down';
    case 'space':
      return ' ';
    default:
      break;
  }
  if (typeof str === 'string' && str.length > 0) {
    if (str === '\u001b') return 'Escape';
    if (str === '\r' || str === '\n') return 'Enter';
    if (str === '\t') return 'Tab';
    // 未知功能键/控制序列绝不当作可打印文本（避免 ArrowUp 之类字面量进入输入框）。
    if (str.startsWith('\u001b')) return null;
    if (Array.from(str).length === 1 && !/^[\u0000-\u001f\u007f]$/.test(str) && !key.shift && !key.meta) return str;
    return null;
  }
  return null;
}


export { normalizeKey as default };
