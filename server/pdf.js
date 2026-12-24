// Pembuat PDF kecil tanpa dependensi (A4, font standar Helvetica, gambar PNG/JPEG) untuk dokumen resmi
// seperti Surat Persetujuan S&K. Teks memakai WinAnsi: huruf di luar Latin-1 diganti padanan ASCII.
import zlib from 'node:zlib';

export const A4 = { w: 595.28, h: 841.89 };

// Lebar glyph Helvetica / Helvetica-Bold (per 1000 unit) untuk karakter 32..126 (AFM standar Adobe).
const W_REG = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const W_BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];

const ASCII_MAP = { '\u2018': "'", '\u2019': "'", '\u201c': '"', '\u201d': '"', '\u2013': '-', '\u2014': '-', '\u2022': '-', '\u2026': '...', '\u00a0': ' ', '\u2192': '->', '\u2265': '>=', '\u2264': '<=' };
/** Teks aman untuk WinAnsi: hanya ASCII cetak (huruf beraksen dibuang aksennya). */
export function pdfSafe(s) {
  return String(s ?? '').replace(/[\u2018\u2019\u201c\u201d\u2013\u2014\u2022\u2026\u00a0\u2192\u2265\u2264]/g, (c) => ASCII_MAP[c])
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/\t/g, '  ').replace(/[^\x20-\x7e\n]/g, '?');
}
const esc = (s) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
export function textWidth(s, size, bold = false) {
  const W = bold ? W_BOLD : W_REG;
  let n = 0;
  for (const ch of pdfSafe(s)) { const c = ch.charCodeAt(0); n += c >= 32 && c <= 126 ? W[c - 32] : 556; }
  return (n * size) / 1000;
}
/** Bungkus teks menjadi baris selebar maxW (baris baru di teks dipertahankan). */
export function wrap(text, size, maxW, bold = false) {
  const out = [];
  for (const para of pdfSafe(text).split('\n')) {
    const words = para.split(/ +/);
    let line = '';
    for (const w of words) {
      const t = line ? `${line} ${w}` : w;
      if (textWidth(t, size, bold) <= maxW || !line) {
        if (textWidth(t, size, bold) > maxW && !line) { // satu kata terlalu panjang: potong per karakter
          let cur = '';
          for (const ch of w) { if (textWidth(cur + ch, size, bold) > maxW) { out.push(cur); cur = ''; } cur += ch; }
          line = cur;
        } else line = t;
      } else { out.push(line); line = w; }
    }
    out.push(line);
  }
  return out;
}

// ---------- gambar ----------
/** PNG 8-bit (RGB/RGBA/abu-abu/palet) -> { w, h, rgb: Buffer, alpha: Buffer|null }. */
export function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('Bukan file PNG');
  let p = 8, w = 0, h = 0, depth = 0, type = 0, interlace = 0, palette = null, trns = null;
  const idat = [];
  while (p + 8 <= buf.length) {
    const len = buf.readUInt32BE(p), kind = buf.toString('latin1', p + 4, p + 8), data = buf.subarray(p + 8, p + 8 + len);
    if (kind === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); depth = data[8]; type = data[9]; interlace = data[12]; }
    else if (kind === 'PLTE') palette = data;
    else if (kind === 'tRNS') trns = data;
    else if (kind === 'IDAT') idat.push(data);
    else if (kind === 'IEND') break;
    p += 12 + len;
  }
  if (depth !== 8 || interlace) throw new Error('PNG harus 8-bit tanpa interlace');
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
  if (!ch || !w || !h || w > 8000 || h > 8000) throw new Error('Format PNG tidak didukung');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * ch, px = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? px[dst + x - ch] : 0, b = y ? px[dst - stride + x] : 0, c = x >= ch && y ? px[dst - stride + x - ch] : 0;
      let v = raw[src + x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[dst + x] = v & 255;
    }
  }
  const rgb = Buffer.alloc(w * h * 3);
  const alpha = type === 4 || type === 6 || (type === 3 && trns) ? Buffer.alloc(w * h) : null;
  for (let i = 0; i < w * h; i++) {
    if (type === 3) {
      const k = px[i];
      rgb[i * 3] = palette[k * 3]; rgb[i * 3 + 1] = palette[k * 3 + 1]; rgb[i * 3 + 2] = palette[k * 3 + 2];
      if (alpha) alpha[i] = k < trns.length ? trns[k] : 255;
    } else if (type === 0 || type === 4) {
      const g = px[i * ch]; rgb[i * 3] = rgb[i * 3 + 1] = rgb[i * 3 + 2] = g;
      if (alpha) alpha[i] = px[i * ch + 1];
    } else {
      rgb[i * 3] = px[i * ch]; rgb[i * 3 + 1] = px[i * ch + 1]; rgb[i * 3 + 2] = px[i * ch + 2];
      if (alpha) alpha[i] = px[i * ch + 3];
    }
  }
  return { w, h, rgb, alpha: alpha && alpha.some((v) => v !== 255) ? alpha : null };
}
/** Ukuran JPEG dari penanda SOF. -> { w, h, comps } */
export function jpegInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error('Bukan file JPEG');
  let p = 2;
  while (p + 9 < buf.length) {
    if (buf[p] !== 0xff) { p++; continue; }
    const m = buf[p + 1], len = buf.readUInt16BE(p + 2);
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { h: buf.readUInt16BE(p + 5), w: buf.readUInt16BE(p + 7), comps: buf[p + 9] };
    p += 2 + len;
  }
  throw new Error('JPEG rusak');
}
/** Jenis gambar dari isi file: 'png' | 'jpeg' | null. */
export const imageKind = (buf) => (buf?.[0] === 0x89 && buf?.[1] === 0x50 ? 'png' : buf?.[0] === 0xff && buf?.[1] === 0xd8 ? 'jpeg' : null);
/** Lebar & tinggi gambar (piksel). */
export function imageSize(buf) {
  const k = imageKind(buf);
  if (k === 'png') return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  if (k === 'jpeg') { const i = jpegInfo(buf); return { w: i.w, h: i.h }; }
  throw new Error('Gambar harus PNG atau JPG');
}

// ---------- dokumen ----------
/**
 * Dokumen PDF sederhana. Koordinat dari kiri-atas (y ke bawah), satuan pt.
 * doc.text(x, y, s, {size, bold, color}) | doc.rect(x, y, w, h, {fill, stroke}) | doc.line(x1, y1, x2, y2, {color, width})
 * doc.image(buf, x, y, w, h) | doc.addPage() | doc.toBuffer()
 */
export function createPdf({ title = '', author = '' } = {}) {
  const pages = [];
  const images = [];
  let cur = null;
  const col = (c) => (Array.isArray(c) ? c : [0, 0, 0]).map((v) => (v / 255).toFixed(3)).join(' ');
  const Y = (y) => (A4.h - y).toFixed(2);
  const doc = {
    addPage() { cur = []; pages.push(cur); return doc; },
    text(x, y, s, { size = 10, bold = false, color = null } = {}) {
      cur.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${col(color)} rg ${x.toFixed(2)} ${Y(y)} Td (${esc(pdfSafe(s))}) Tj ET`);
      return doc;
    },
    rect(x, y, w, h, { fill = null, stroke = null, width = 0.8 } = {}) {
      const path = `${x.toFixed(2)} ${(A4.h - y - h).toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re`;
      if (fill) cur.push(`${col(fill)} rg ${path} f`);
      if (stroke) cur.push(`${width} w ${col(stroke)} RG ${path} S`);
      return doc;
    },
    line(x1, y1, x2, y2, { color = [0, 0, 0], width = 0.8 } = {}) {
      cur.push(`${width} w ${col(color)} RG ${x1.toFixed(2)} ${Y(y1)} m ${x2.toFixed(2)} ${Y(y2)} l S`);
      return doc;
    },
    image(buf, x, y, w, h) {
      const kind = imageKind(buf);
      let img;
      if (kind === 'jpeg') { const i = jpegInfo(buf); img = { w: i.w, h: i.h, filter: 'DCTDecode', data: buf, cs: i.comps === 1 ? 'DeviceGray' : i.comps === 4 ? 'DeviceCMYK' : 'DeviceRGB' }; }
      else if (kind === 'png') { const p = decodePng(buf); img = { w: p.w, h: p.h, filter: 'FlateDecode', data: zlib.deflateSync(p.rgb), cs: 'DeviceRGB', alpha: p.alpha ? zlib.deflateSync(p.alpha) : null }; }
      else throw new Error('Gambar harus PNG atau JPG');
      images.push(img);
      cur.push(`q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${x.toFixed(2)} ${(A4.h - y - h).toFixed(2)} cm /Im${images.length} Do Q`);
      return doc;
    },
    toBuffer() {
      const objs = []; // isi objek (Buffer), nomor = indeks + 1
      const add = (b) => { objs.push(Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1')); return objs.length; };
      const stream = (dict, data) => Buffer.concat([Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream', 'latin1')]);
      const catalog = add(''), pagesObj = add('');
      const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
      const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
      const imgRefs = images.map((im) => {
        const smask = im.alpha ? add(stream(`/Type /XObject /Subtype /Image /Width ${im.w} /Height ${im.h} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`, im.alpha)) : 0;
        return add(stream(`/Type /XObject /Subtype /Image /Width ${im.w} /Height ${im.h} /ColorSpace /${im.cs} /BitsPerComponent 8 /Filter /${im.filter}${smask ? ` /SMask ${smask} 0 R` : ''}`, im.data));
      });
      const xo = imgRefs.map((r, i) => `/Im${i + 1} ${r} 0 R`).join(' ');
      const kids = pages.map((ops) => {
        const content = add(stream('/Filter /FlateDecode', zlib.deflateSync(Buffer.from(ops.join('\n'), 'latin1'))));
        return add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${A4.w} ${A4.h}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >>${xo ? ` /XObject << ${xo} >>` : ''} >> /Contents ${content} 0 R >>`);
      });
      objs[catalog - 1] = Buffer.from(`<< /Type /Catalog /Pages ${pagesObj} 0 R >>`, 'latin1');
      objs[pagesObj - 1] = Buffer.from(`<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`, 'latin1');
      const info = add(`<< /Title (${esc(pdfSafe(title))}) /Author (${esc(pdfSafe(author))}) /Producer (Acesio) >>`);
      const parts = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
      const offsets = [];
      let len = parts[0].length;
      objs.forEach((b, i) => {
        offsets.push(len);
        const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), b, Buffer.from('\nendobj\n', 'latin1')]);
        parts.push(chunk); len += chunk.length;
      });
      const xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
      parts.push(Buffer.from(`${xref}trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${len}\n%%EOF\n`, 'latin1'));
      return Buffer.concat(parts);
    },
  };
  return doc;
}

// ---------- file Word (.docx): ambil gambar kop ----------
/** Isi file dalam ZIP (tanpa dependensi). -> Map(nama -> Buffer) untuk nama yang lolos filter. */
export function unzip(buf, want = () => true) {
  const out = new Map();
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('Bukan file Word (.docx) yang valid');
  const count = buf.readUInt16LE(e + 10);
  let p = buf.readUInt32LE(e + 16);
  for (let i = 0; i < count && p + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    p += 46 + nlen + xlen + clen;
    if (!want(name)) continue;
    const ln = buf.readUInt16LE(local + 26), lx = buf.readUInt16LE(local + 28);
    const data = buf.subarray(local + 30 + ln + lx, local + 30 + ln + lx + csize);
    if (method === 0) out.set(name, Buffer.from(data));
    else if (method === 8) out.set(name, zlib.inflateRawSync(data));
  }
  return out;
}
/**
 * Gambar kop dari file Word: gambar di header (header*.xml), atau gambar terbesar di dokumen.
 * Kop yang dibuat dari teks/bentuk Word (bukan gambar) tidak bisa diambil -> galat dengan petunjuk.
 */
export function letterheadFromDocx(buf) {
  const files = unzip(buf, (n) => /^word\/(media\/|_rels\/header\d*\.xml\.rels$)/.test(n));
  const media = [...files].filter(([n, b]) => n.startsWith('word/media/') && imageKind(b));
  if (!media.length) throw new Error('File Word ini tidak berisi gambar kop. Simpan kop sebagai gambar (PNG/JPG) lalu unggah gambarnya.');
  const inHeader = new Set();
  for (const [n, b] of files) if (n.includes('_rels/header')) for (const m of b.toString('utf8').matchAll(/Target="media\/([^"]+)"/g)) inHeader.add(`word/media/${m[1]}`);
  const pool = media.filter(([n]) => inHeader.has(n));
  const [, best] = (pool.length ? pool : media).sort((a, b) => b[1].length - a[1].length)[0];
  return best;
}
