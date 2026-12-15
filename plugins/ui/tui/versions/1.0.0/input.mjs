// 输入控制器（M1e TUI）：纯状态机，不依赖终端；按键处理与绘制分离。
// state = {chars: string[]（按 code point）, cursor: number}；文本最多 maxLength 字符。
export function createInputState(text = '') {
  return { chars: Array.from(String(text)), cursor: Array.from(String(text)).length };
}

export function inputText(state) {
  return state.chars.join('');
}

export function setInputText(state, text) {
  const chars = Array.from(String(text ?? ''));
  return { chars, cursor: chars.length };
}

/** 粘贴（括号粘贴）：换行归一为 \n，控制字符剔除。 */
export function pasteText(state, text, maxLength = 20000) {
  const clean = Array.from(String(text ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ''));
  const next = [...state.chars.slice(0, state.cursor), ...clean, ...state.chars.slice(state.cursor)];
  const chars = next.slice(0, maxLength);
  const cursor = Math.min(state.cursor + clean.length, chars.length);
  return { chars, cursor };
}

/** 应用一个按键 token；返回新 state。不改变输入框以外的东西。 */
export function applyInputKey(state, key, maxLength = 20000) {
  const s = { chars: state.chars.slice(), cursor: state.cursor };
  const insert = (text) => {
    const ins = Array.from(String(text));
    const room = Math.max(0, maxLength - s.chars.length);
    const arr = ins.slice(0, room);
    s.chars.splice(s.cursor, 0, ...arr);
    s.cursor += arr.length;
  };
  if (key === 'Backspace') {
    if (s.cursor > 0) {
      s.chars.splice(s.cursor - 1, 1);
      s.cursor -= 1;
    }
    return s;
  }
  if (key === 'Delete') {
    if (s.cursor < s.chars.length) s.chars.splice(s.cursor, 1);
    return s;
  }
  if (key === 'Left' || key === 'ArrowLeft') {
    s.cursor = Math.max(0, s.cursor - 1);
    return s;
  }
  if (key === 'Right' || key === 'ArrowRight') {
    s.cursor = Math.min(s.chars.length, s.cursor + 1);
    return s;
  }
  if (key === 'Ctrl+Left' || key === 'Ctrl+ArrowLeft') {
    // 按词左移：跳过左侧空白，再跳过左侧词尾。
    let i = s.cursor;
    while (i > 0 && /\s/.test(s.chars[i - 1])) i -= 1;
    while (i > 0 && !/\s/.test(s.chars[i - 1])) i -= 1;
    s.cursor = i;
    return s;
  }
  if (key === 'Ctrl+Right' || key === 'Ctrl+ArrowRight') {
    let i = s.cursor;
    while (i < s.chars.length && /\s/.test(s.chars[i])) i += 1;
    while (i < s.chars.length && !/\s/.test(s.chars[i])) i += 1;
    s.cursor = i;
    return s;
  }
  if (key === 'Home' || key === 'Ctrl+A') {
    s.cursor = 0;
    return s;
  }
  if (key === 'End' || key === 'Ctrl+E') {
    s.cursor = s.chars.length;
    return s;
  }
  if (key === 'Ctrl+U') {
    s.chars = s.chars.slice(s.cursor);
    s.cursor = 0;
    return s;
  }
  if (key === 'Ctrl+W') {
    let i = s.cursor;
    while (i > 0 && /\s/.test(s.chars[i - 1])) i -= 1;
    while (i > 0 && !/\s/.test(s.chars[i - 1])) i -= 1;
    s.chars.splice(i, s.cursor - i);
    s.cursor = i;
    return s;
  }
  if (key === 'Ctrl+J') {
    insert('\n');
    return s;
  }
  // 功能键/未知 token 一律不得落到可打印文本分支（ArrowUp 插入字面量 bug 的根因）。
  if (
    typeof key !== 'string' ||
    key.length === 0 ||
    /^(Enter|Return|Alt\+Enter|Tab|Shift\+Tab|Escape|Esc|Ctrl\+|Alt\+|Shift\+|Backspace|Delete|Left|Right|ArrowLeft|ArrowRight|Up|Down|ArrowUp|ArrowDown|Home|End|PgUp|PgDn|PageUp|PageDown|F\d+)/.test(
      key,
    )
  ) {
    return s;
  }
  // 可打印文本（含多字符粘贴）；剔除以 ESC 开头的控制序列。可打印字符不触发单键快捷键。
  const text = key.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');
  if (!/^[\u0000-\u001f\u007f]/.test(text) && !text.startsWith('\u001b')) insert(text);
  return s;
}

/** 多行输入中上下移动光标；单行或已到边界返回 moved:false（交给历史翻阅）。 */
export function moveInputVertical(state, dir) {
  const chars = state.chars;
  const cursor = state.cursor;
  let start = cursor;
  while (start > 0 && chars[start - 1] !== '\n') start -= 1;
  let end = cursor;
  while (end < chars.length && chars[end] !== '\n') end += 1;
  const col = cursor - start;
  if (dir < 0) {
    if (start === 0) return { state, moved: false };
    const pEnd = start - 1;
    let pStart = pEnd;
    while (pStart > 0 && chars[pStart - 1] !== '\n') pStart -= 1;
    const newCursor = pStart + Math.min(col, pEnd - pStart);
    return { state: { ...state, cursor: newCursor }, moved: true };
  }
  if (end === chars.length) return { state, moved: false };
  const nStart = end + 1;
  let nEnd = nStart;
  while (nEnd < chars.length && chars[nEnd] !== '\n') nEnd += 1;
  const newCursor = nStart + Math.min(col, nEnd - nStart);
  return { state: { ...state, cursor: newCursor }, moved: true };
}

/**
 * 处理输入框按键。返回 {state, action}：
 * action = null | {type:'submit', delivery:'steer'|'followup', text} | {type:'newline'} | {type:'cancel'}
 */
export function handleInputKey(state, key) {
  if (key === 'Enter' || key === 'Return') {
    const text = inputText(state);
    if (text.trim() === '') return { state, action: null };
    return { state, action: { type: 'submit', delivery: 'steer', text } };
  }
  if (key === 'Alt+Enter') {
    const text = inputText(state);
    if (text.trim() === '') return { state, action: null };
    return { state, action: { type: 'submit', delivery: 'followup', text } };
  }
  if (key === 'Escape' || key === 'Esc') return { state, action: { type: 'cancel' } };
  if (key === 'Tab' || key === 'Shift+Tab') return { state, action: { type: 'focus' } };
  return { state: applyInputKey(state, key), action: null };
}

/** 把草稿退回输入框（abort 时 pi 语义：未注入消息按顺序回退）。返回新 state。 */
export function restoreDraft(state, texts) {
  const list = (Array.isArray(texts) ? texts : [texts]).filter((t) => typeof t === 'string' && t.length > 0);
  if (list.length === 0) return state;
  const prefix = list.join('\n');
  const cur = inputText(state);
  return setInputText(state, cur.trim() === '' ? prefix : `${prefix}\n${cur}`);
}
