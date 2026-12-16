import { format, styleText } from 'node:util';

const LEVELS = { info: ['INFO ', 'green'], error: ['ERROR', 'red'] };
const pad = (n) => String(n).padStart(2, '0');
const stamp = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

/**
 * log(level, source, ...args) を返す。1 行 = 時刻 レベル source 本文。
 * 色は stream が TTY のときだけ付く（launchd のログファイルには付かない。NO_COLOR / FORCE_COLOR も効く）。
 */
export function createLog(stream = process.stderr, now = () => new Date()) {
  // 書式は 1 つずつ渡す。Node 22.13 は配列で渡すと stream を見ずに色を付ける
  const paint = (style, text) => styleText(style, text, { stream });
  return (level, source, ...args) => {
    const [label, color] = LEVELS[level];
    stream.write(`${paint('dim', stamp(now()))} ${paint(color, paint('bold', label))} ${paint('cyan', source.padEnd(10))} ${format(...args)}\n`);
  };
}
