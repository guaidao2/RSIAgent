// TUI 主题 token（M1e）：颜色永不承载唯一信息（同时有文字/符号）。color=never 时全部为恒等函数。
const TOKENS = {
  text: { true: '230;232;236', 256: '252' },
  muted: { true: '140;148;160', 256: '244' },
  border: { true: '92;100;112', 256: '240' },
  accent: { true: '95;215;200', 256: '79' }, // #5fd7c8 青绿
  accent2: { true: '224;178;90', 256: '179' }, // #e0b25a 琥珀
  ok: { true: '126;211;138', 256: '77' },
  warn: { true: '224;178;90', 256: '178' },
  error: { true: '232;121;127', 256: '203' },
  focus: { true: '125;232;220', 256: '87' },
};

export function colorEnabled(colorMode, env = process.env, stdoutIsTTY = false) {
  if (colorMode === 'never') return false;
  if (colorMode === 'always') return true;
  if (env.NO_COLOR && String(env.NO_COLOR).length > 0) return false;
  if (String(env.TERM ?? '').toLowerCase() === 'dumb') return false;
  return Boolean(stdoutIsTTY);
}

export function createTheme({ color = 'never', env = process.env, stdoutIsTTY = false } = {}) {
  const enabled = colorEnabled(color, env, stdoutIsTTY);
  const truecolor = /truecolor|24bit/i.test(String(env.COLORTERM ?? '')) || /kitty|wezterm|iterm/i.test(String(env.TERM_PROGRAM ?? ''));
  const wrap = (name, bold = false) => {
    if (!enabled) return (s) => String(s);
    const tok = TOKENS[name] ?? TOKENS.text;
    const code = truecolor ? `38;2;${tok.true}` : `38;5;${tok[256]}`;
    const prefix = bold ? `\u001b[1m\u001b[${code}m` : `\u001b[${code}m`;
    return (s) => `${prefix}${String(s)}\u001b[0m`;
  };
  return {
    enabled,
    truecolor,
    text: wrap('text'),
    muted: wrap('muted'),
    border: wrap('border'),
    accent: wrap('accent', true),
    accent2: wrap('accent2', true),
    ok: wrap('ok'),
    warn: wrap('warn'),
    error: wrap('error'),
    focus: wrap('focus', true),
    bold: (s) => (enabled ? `\u001b[1m${String(s)}\u001b[0m` : String(s)),
    dim: (s) => (enabled ? `\u001b[2m${String(s)}\u001b[0m` : String(s)),
    reset: '\u001b[0m',
  };
}

export const THEME_TOKENS = Object.freeze(Object.keys(TOKENS));
