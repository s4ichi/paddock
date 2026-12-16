// 詳細（details）用の小さな Markdown 描画。見出し・入れ子のリスト（字下げした継続行は同じ項目の中で改行）・段落・
// コードブロック・インラインコード・太字・http(s) のリンクだけ。文字は全部 esc を通してからタグを足す。
export function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');
}

function inline(s) {
  return s.split('`').map((part, n) => {
    if (n % 2) return '<code>' + esc(part) + '</code>';
    return esc(part)
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  }).join('');
}

export function md(src) {
  const out = [], lists = [];
  let para = false, code = null;
  const closeLists = (to) => { while (lists.length && lists[lists.length - 1].indent > to) out.push('</li></' + lists.pop().tag + '>'); };
  const closePara = () => { if (para) { out.push('</p>'); para = false; } };
  for (const line of String(src).replace(/\r/g, '').split('\n')) {
    if (line.trim().startsWith('```')) {
      if (code) { out.push('<pre><code>' + esc(code.join('\n')) + '</code></pre>'); code = null; }
      else { closePara(); closeLists(-1); code = []; }
      continue;
    }
    if (code) { code.push(line); continue; }
    if (!line.trim()) { closePara(); closeLists(-1); continue; }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) { closePara(); closeLists(-1); out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); continue; }
    const li = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(line);
    if (li) {
      closePara();
      const indent = li[1].length, tag = /\d/.test(li[2]) ? 'ol' : 'ul';
      closeLists(indent);
      const top = lists[lists.length - 1];
      if (top && top.indent === indent) out.push('</li><li>');
      else { lists.push({ indent, tag }); out.push('<' + tag + '><li>'); }
      out.push(inline(li[3]));
      continue;
    }
    const lead = /^\s*/.exec(line)[0].length;
    if (lists.length && lead > 0) { // 項目の継続行。入れ子のリストが閉じた直後なら改行は足さない
      closeLists(lead - 1);
      out.push((/<\/[uo]l>$/.test(out[out.length - 1]) ? '' : '<br>') + inline(line.trim()));
      continue;
    }
    closeLists(-1);
    out.push(para ? '<br>' : '<p>');
    para = true;
    out.push(inline(line.trim()));
  }
  if (code) out.push('<pre><code>' + esc(code.join('\n')) + '</code></pre>');
  closePara(); closeLists(-1);
  return out.join('');
}
