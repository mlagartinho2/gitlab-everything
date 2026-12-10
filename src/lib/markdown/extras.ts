import hljs from 'highlight.js/lib/common';
import katex from 'katex';
import { esc } from '../format';

export const EMOJI: Record<string, string> = {
  smile: '😄', grinning: '😀', joy: '😂', wink: '😉', thinking: '🤔', thumbsup: '👍', '+1': '👍', thumbsdown: '👎', '-1': '👎', ok_hand: '👌',
  clap: '👏', wave: '👋', pray: '🙏', muscle: '💪', eyes: '👀', heart: '❤️', tada: '🎉', rocket: '🚀', fire: '🔥', sparkles: '✨', star: '⭐',
  zap: '⚡', boom: '💥', bulb: '💡', warning: '⚠️', rotating_light: '🚨', no_entry: '⛔', stop_sign: '🛑', x: '❌', white_check_mark: '✅',
  heavy_check_mark: '✔️', question: '❓', exclamation: '❗', information_source: 'ℹ️', bug: '🐛', construction: '🚧', wrench: '🔧', hammer: '🔨',
  gear: '⚙️', lock: '🔒', unlock: '🔓', key: '🔑', link: '🔗', memo: '📝', pencil2: '✏️', book: '📖', books: '📚', bookmark: '🔖', pushpin: '📌',
  paperclip: '📎', calendar: '📅', hourglass: '⌛', chart_with_upwards_trend: '📈', chart_with_downwards_trend: '📉', bar_chart: '📊', package: '📦',
  mag: '🔍', inbox_tray: '📥', outbox_tray: '📤', recycle: '♻️', arrow_right: '➡️', arrow_left: '⬅️', arrow_up: '⬆️', arrow_down: '⬇️', '100': '💯',
  coffee: '☕', cloud: '☁️', computer: '💻', robot: '🤖', test_tube: '🧪', shield: '🛡️', speech_balloon: '💬', mega: '📣', bell: '🔔', trophy: '🏆',
  dart: '🎯', checkered_flag: '🏁',
};

/** Syntax highlighting for fenced code blocks (highlight.js common languages). */
export function highlight(code: string, lang: string): string {
  const alias: Record<string, string> = { sh: 'bash', shell: 'bash', yml: 'yaml', js: 'javascript', ts: 'typescript', };
  const l = alias[lang] || lang;
  if (l && hljs.getLanguage(l)) {
    try { return hljs.highlight(code, { language: l, ignoreIllegals: true }).value; } catch { /* fall through */ }
  }
  return esc(code);
}

/** LaTeX to MathML, which browsers render without any extra CSS or fonts. */
export function renderMath(tex: string, display: boolean): string {
  try {
    return katex.renderToString(tex, { displayMode: display, output: 'mathml', throwOnError: false, strict: 'ignore', trust: false });
  } catch {
    return `<code class="math-raw">${esc(tex)}</code>`;
  }
}
