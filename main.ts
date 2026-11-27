// png-squeeze: squeeze a 1280x720 RGBA screenshot into the smallest lossless PNG.
//
// One run answers a whole set of 8 instances: it reads /input/<id>/image.png and
// writes /output/<id>/image.png. Every choice is deterministic (no clock, no
// randomness, no environment input), so two runs write the same bytes.
//
// How it squeezes, in order:
//   1. Decode the stored PNG to RGBA (inflate + unfilter, all five filters).
//   2. Analyse the pixels: opaque? grey? at most 256 distinct colours? one
//      fully-transparent key colour (tRNS instead of an alpha channel)?
//   3. Pick the cheapest exact form: palette (colour type 3, transparent entries
//      first, tried in count order and in luminance order), grey (type 0) or
//      grey+alpha (type 4), RGB (type 2) or RGBA (type 6), with a tRNS key
//      when a single transparent value covers every non-opaque pixel.
//   4. Filter each row: per row, try the five PNG filters and keep the best by
//      two cheap heuristics (minimum sum of signed bytes; fewest distinct byte
//      pairs), plus the fixed-Paeth and unfiltered forms. All five trial rows of
//      a row are filtered once and shared between the candidates.
//   5. Deflate every candidate at zlib level 9 (memLevel 9) and keep the
//      smallest file (IDAT bytes plus the PLTE/tRNS chunk overhead).
//
// Node 22, standard library only. Nothing is read outside /input and this file.
import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;
const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const DEFLATE = { level: 9, memLevel: 9 };

// ---------------------------------------------------------------- PNG writing

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- PNG reading

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Decode a PNG the contest reads into RGBA bytes, or throw with the reason.
function decodePng(bytes) {
  if (bytes.length < 8 || !SIGNATURE.every((b, i) => bytes[i] === b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('chunk cut short');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`${type} chunk fails its CRC`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'].includes(type)) {
      throw new Error(`unreadable ${type} chunk`);
    }
    if (type === 'IHDR') {
      if (header !== null || len !== 13) throw new Error('bad IHDR');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
      if (header.depth !== 8 || !Object.hasOwn(CHANNELS, header.colourType)) {
        throw new Error('not 8-bit of a readable colour type');
      }
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw new Error('compressed, filtered or interlaced');
    } else if (type === 'PLTE') {
      if (header.colourType !== 3 || palette !== null || idat.length > 0) throw new Error('bad PLTE');
      if (len === 0 || len % 3 !== 0 || len > 768) throw new Error('PLTE is not 1-256 entries');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null || idat.length > 0) throw new Error('bad tRNS');
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null || len > palette.length / 3) throw new Error('tRNS past the palette');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) throw new Error('tRNS wrong size for the colour type');
      } else throw new Error(`tRNS with colour type ${ct}`);
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else {
      if (len !== 0) throw new Error('IEND is not empty');
      ended = true;
    }
  }
  if (!ended || idat.length === 0 || header === null) throw new Error('no IEND, no IDAT or no IHDR');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch (e) {
    throw new Error(`IDAT does not inflate: ${String(e && e.message).split('\n')[0]}`);
  }
  if (raw.length !== expected) throw new Error(`IDAT inflates to ${raw.length} bytes, not ${expected}`);

  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} has filter type ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }

  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = key !== -1 && samples[s] === (key >> 16) && samples[s + 1] === ((key >> 8) & 0xff) && samples[s + 2] === (key & 0xff) ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      rgba[d] = samples[i];
      rgba[d + 1] = samples[i];
      rgba[d + 2] = samples[i];
      rgba[d + 3] = key !== -1 && samples[i] === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    if (palette === null) throw new Error('palette image without PLTE');
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i];
      if (idx * 3 + 2 >= palette.length) throw new Error(`palette index ${idx} past the palette`);
      rgba[d] = palette[idx * 3];
      rgba[d + 1] = palette[idx * 3 + 1];
      rgba[d + 2] = palette[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- analysis

// What the image holds: every pixel opaque? every pixel grey? its colours when
// there are at most 256 of them (a colour is one 32-bit word, r<<24|g<<16|b<<8|a).
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const c = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.entries()].map(([word, count]) => ({
        r: (word >>> 24) & 0xff,
        g: (word >>> 16) & 0xff,
        b: (word >>> 8) & 0xff,
        a: word & 0xff,
        word,
        count,
      }));
  return { opaque, grey, colours };
}

// The one fully-transparent value (grey sample, or RGB triple) the image may
// key by tRNS instead of carrying an alpha channel: every non-opaque pixel is
// alpha 0 of that exact value, and no opaque pixel uses the value.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// A palette form: entries transparent-first (by alpha), then by count or by
// luminance; tRNS holds the alphas of the entries up to the last transparent one.
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get((((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0));
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// The channel forms an image can take: palette forms when it has at most 256
// colours (plus the grey form when it is also grey), else one channel form.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  forms.push({ colourType: ct, bpp: { 0: 1, 2: 3, 4: 2, 6: 4 }[ct], samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------- filtering

// Filter one row of `cur` (stride samples, bpp a pixel, `prev` the row above)
// by filter `type` into `out`.
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// Sum of a filtered row's bytes read as signed (-128..127), absolute.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many distinct pairs of neighbouring bytes a filtered row holds.
const pairSeen = new Uint32Array(65536);
let pairStamp = 0;
function pairsOf(row) {
  let n = 0;
  const stamp = ++pairStamp;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (pairSeen[pair] !== stamp) {
      pairSeen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// The filtered data of `samples` for each candidate in `kinds` ('f0': every row
// unfiltered, 'f4': every row Paeth, 'minsum': each row its minimum-sum filter,
// 'pairs': each row its fewest-distinct-pairs filter). The five trial rows of a
// row are filtered once and shared between the candidates that need them.
function filterCandidates(samples, width, height, bpp, kinds) {
  const stride = width * bpp;
  const raws = kinds.map(() => new Uint8Array(height * (stride + 1)));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const done = [false, false, false, false, false];
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    done.fill(false);
    const need = (t) => {
      if (!done[t]) {
        filterRow(t, cur, prev, bpp, trial[t]);
        done[t] = true;
      }
      return trial[t];
    };
    let minType = -1;
    let pairType = -1;
    if (kinds.includes('minsum') || kinds.includes('pairs')) {
      let bestSum = Infinity;
      let bestPairs = Infinity;
      for (let t = 0; t < 5; t++) {
        const row = need(t);
        if (kinds.includes('minsum')) {
          const s = signedSum(row);
          if (s < bestSum) {
            bestSum = s;
            minType = t;
          }
        }
        if (kinds.includes('pairs')) {
          const p = pairsOf(row);
          if (p < bestPairs) {
            bestPairs = p;
            pairType = t;
          }
        }
      }
    }
    kinds.forEach((kind, k) => {
      let t;
      if (kind === 'f0') t = 0;
      else if (kind === 'f4') t = 4;
      else if (kind === 'minsum') t = minType;
      else t = pairType;
      raws[k][at] = t;
      raws[k].set(need(t), at + 1);
    });
  }
  return kinds.map((kind, k) => ({ kind, raw: raws[k] }));
}

// ---------------------------------------------------------------- squeezing

function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// The smallest PNG of one image: screen every form and filter candidate, keep
// the smallest deflated stream (plus its PLTE/tRNS chunk overhead).
function squeeze(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const kinds = form.colourType === 3 ? ['f0', 'minsum', 'pairs'] : ['f0', 'f4', 'minsum', 'pairs'];
    const overhead = chunkBytes(form);
    for (const { kind, raw } of filterCandidates(form.samples, width, height, form.bpp, kinds)) {
      const zlib = deflateSync(raw, DEFLATE);
      const bytes = zlib.length + overhead;
      if (best === null || bytes < best.bytes) {
        best = { form, kind, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length), bytes };
      }
    }
  }
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', best.zlib]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return { png: pngOf(chunks), bytes: best.bytes, colourType: best.form.colourType, kind: best.kind };
}

// ---------------------------------------------------------------- main

for (const id of readdirSync(INPUT).sort()) {
  const file = join(INPUT, id, 'image.png');
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(file)));
  if (width !== W || height !== H) throw new Error(`${id}: ${width}x${height}, not ${W}x${H}`);
  const { png } = squeeze(rgba, width, height);
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), png);
}
