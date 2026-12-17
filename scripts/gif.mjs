// gif([{ png, delay }]) → 繰り返し再生する GIF。png は同じ大きさの 8 bit RGB / RGBA、delay は 1/100 秒
// 色はすべてのコマで一つの 256 色。多い色（背景・文字）はそのまま入れ、残りはメディアンカットで分ける
import { inflateSync } from 'node:zlib';

const EXACT_COLORS = 96;

function decodePng(buf) {
  let width, height, color;
  const idat = [];
  for (let o = 8; o < buf.length;) {
    const len = buf.readUInt32BE(o), type = buf.toString('ascii', o + 4, o + 8), data = buf.subarray(o + 8, o + 8 + len);
    if (type === 'IHDR') {
      [width, height, color] = [data.readUInt32BE(0), data.readUInt32BE(4), data[9]];
      if (data[8] !== 8 || data[12] !== 0 || (color !== 2 && color !== 6)) throw new Error('gif: 8 bit の RGB / RGBA で、インターレースでない PNG だけを読む');
    }
    if (type === 'IDAT') idat.push(data);
    o += 12 + len;
  }
  const bpp = color === 6 ? 4 : 3, stride = width * bpp, raw = inflateSync(Buffer.concat(idat)), px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[dst + x - bpp] : 0, b = y ? px[dst + x - stride] : 0, c = x >= bpp && y ? px[dst + x - bpp - stride] : 0;
      let v = raw[src + x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[dst + x] = v;
    }
  }
  const rgb = new Uint32Array(width * height);
  for (let i = 0; i < rgb.length; i++) rgb[i] = (px[i * bpp] << 16) | (px[i * bpp + 1] << 8) | px[i * bpp + 2];
  return { width, height, rgb };
}

const channel = (c, i) => (c >> (16 - 8 * i)) & 255;

function palette(hist) {
  const byCount = [...hist].sort((a, b) => b[1] - a[1]);
  const pal = byCount.slice(0, EXACT_COLORS).map(([c]) => c);
  const boxes = byCount.length > EXACT_COLORS ? [byCount.slice(EXACT_COLORS)] : [];
  while (pal.length + boxes.length < 256) {
    let best = null, range = 0, ch = 0;
    for (const box of boxes) for (let i = 0; i < 3 && box.length > 1; i++) {
      let lo = 255, hi = 0;
      for (const [c] of box) { const v = channel(c, i); lo = Math.min(lo, v); hi = Math.max(hi, v); }
      if (hi - lo > range) [best, range, ch] = [box, hi - lo, i];
    }
    if (!best) break;
    best.sort((a, b) => channel(a[0], ch) - channel(b[0], ch));
    const half = best.reduce((s, [, n]) => s + n, 0) / 2;
    let cut = 1;
    for (let acc = best[0][1]; cut < best.length - 1 && acc < half; cut++) acc += best[cut][1];
    boxes.splice(boxes.indexOf(best), 1, best.slice(0, cut), best.slice(cut));
  }
  for (const box of boxes) {
    const sum = [0, 0, 0];
    let n = 0;
    for (const [c, k] of box) { for (let i = 0; i < 3; i++) sum[i] += channel(c, i) * k; n += k; }
    pal.push((Math.round(sum[0] / n) << 16) | (Math.round(sum[1] / n) << 8) | Math.round(sum[2] / n));
  }
  while (pal.length < 256) pal.push(0);
  return pal;
}

function lzw(indices) {
  const MIN = 8, CLEAR = 256, EOI = 257, out = [];
  let size = MIN + 1, next = EOI + 1, table = new Map(), acc = 0, bits = 0;
  const emit = (code) => { acc |= code << bits; bits += size; for (; bits >= 8; bits -= 8) { out.push(acc & 255); acc >>>= 8; } };
  emit(CLEAR);
  let cur = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const key = cur * 256 + indices[i], hit = table.get(key);
    if (hit !== undefined) { cur = hit; continue; }
    emit(cur);
    if (next === 4096) { emit(CLEAR); table = new Map(); next = EOI + 1; size = MIN + 1; }
    else { if (next >= 1 << size) size++; table.set(key, next++); }
    cur = indices[i];
  }
  emit(cur);
  emit(EOI);
  if (bits) out.push(acc & 255);
  const blocks = [MIN];
  for (let i = 0; i < out.length; i += 255) { const part = out.slice(i, i + 255); blocks.push(part.length, ...part); }
  blocks.push(0);
  return Buffer.from(blocks);
}

export function gif(frames) {
  const images = frames.map((f) => decodePng(f.png));
  const { width, height } = images[0];
  if (images.some((im) => im.width !== width || im.height !== height)) throw new Error('gif: コマの大きさがそろっていない');
  const hist = new Map();
  for (const im of images) for (const c of im.rgb) hist.set(c, (hist.get(c) ?? 0) + 1);
  const pal = palette(hist);
  const nearest = new Map();
  const indexOf = (c) => {
    let best = nearest.get(c);
    if (best !== undefined) return best;
    let bestDist = Infinity;
    for (let i = 0; i < pal.length; i++) {
      const dr = channel(c, 0) - channel(pal[i], 0), dg = channel(c, 1) - channel(pal[i], 1), db = channel(c, 2) - channel(pal[i], 2);
      const dist = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
      if (dist < bestDist) [bestDist, best] = [dist, i];
    }
    nearest.set(c, best);
    return best;
  };
  const u16 = (n) => [n & 255, n >> 8];
  const parts = [
    Buffer.from('GIF89a', 'ascii'), Buffer.from([...u16(width), ...u16(height), 0xf7, 0, 0]),
    Buffer.from(pal.flatMap((c) => [channel(c, 0), channel(c, 1), channel(c, 2)])),
    Buffer.from([0x21, 0xff, 11, ...Buffer.from('NETSCAPE2.0', 'ascii'), 3, 1, 0, 0, 0]),
  ];
  images.forEach((im, n) => {
    const idx = new Uint8Array(im.rgb.length);
    for (let i = 0; i < idx.length; i++) idx[i] = indexOf(im.rgb[i]);
    parts.push(Buffer.from([0x21, 0xf9, 4, 0x04, ...u16(frames[n].delay), 0, 0]));
    parts.push(Buffer.from([0x2c, 0, 0, 0, 0, ...u16(width), ...u16(height), 0]), lzw(idx));
  });
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}
