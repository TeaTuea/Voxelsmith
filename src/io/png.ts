import { BinWriter, crc32, deflate, inflate } from './bin';

/** Minimal PNG encoder (RGBA 8-bit) and decoder (8-bit RGB/RGBA/indexed, non-interlaced). */
export async function encodePNG(width: number, height: number, rgba: Uint8Array): Promise<Uint8Array> {
  const raw = new Uint8Array((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  }
  const idat = await deflate(raw);
  const w = new BinWriter();
  w.bytes(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
  const chunk = (type: string, data: Uint8Array) => {
    w.u32be(data.length);
    const start = w.pos;
    w.ascii(type);
    w.bytes(data);
    const all = w.result();
    w.u32be(crc32(all, start, w.pos));
  };
  const ihdr = new BinWriter();
  ihdr.u32be(width); ihdr.u32be(height);
  ihdr.u8(8); ihdr.u8(6); ihdr.u8(0); ihdr.u8(0); ihdr.u8(0);
  chunk('IHDR', ihdr.result());
  chunk('IDAT', idat);
  chunk('IEND', new Uint8Array(0));
  return w.result();
}

export async function decodePNG(data: Uint8Array): Promise<{ width: number; height: number; rgba: Uint8Array }> {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let p = 8;
  let width = 0, height = 0, depth = 0, ctype = 0, interlace = 0;
  let plte: Uint8Array | null = null, trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (p < data.length) {
    const len = v.getUint32(p);
    const type = String.fromCharCode(...data.subarray(p + 4, p + 8));
    const body = data.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      width = v.getUint32(p + 8); height = v.getUint32(p + 12);
      depth = body[8]; ctype = body[9]; interlace = body[12];
    } else if (type === 'PLTE') plte = body;
    else if (type === 'tRNS') trns = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  if (depth !== 8 || interlace) throw new Error('Only 8-bit non-interlaced PNGs are supported');
  const chans = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[ctype];
  if (!chans) throw new Error('Unsupported PNG colour type');
  const total = idat.reduce((a, b) => a + b.length, 0);
  const comp = new Uint8Array(total);
  let o = 0;
  for (const b of idat) { comp.set(b, o); o += b.length; }
  const raw = await inflate(comp);
  const stride = width * chans;
  const out = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride), cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= chans ? cur[i - chans] : 0, b = prev[i], c = i >= chans ? prev[i - chans] : 0;
      let x = line[i];
      if (f === 1) x += a;
      else if (f === 2) x += b;
      else if (f === 3) x += (a + b) >> 1;
      else if (f === 4) {
        const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
        x += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[i] = x & 255;
    }
    for (let xx = 0; xx < width; xx++) {
      const d = (y * width + xx) * 4, s = xx * chans;
      if (ctype === 6) { out[d] = cur[s]; out[d + 1] = cur[s + 1]; out[d + 2] = cur[s + 2]; out[d + 3] = cur[s + 3]; }
      else if (ctype === 2) { out[d] = cur[s]; out[d + 1] = cur[s + 1]; out[d + 2] = cur[s + 2]; out[d + 3] = 255; }
      else if (ctype === 0) { out[d] = out[d + 1] = out[d + 2] = cur[s]; out[d + 3] = 255; }
      else if (ctype === 4) { out[d] = out[d + 1] = out[d + 2] = cur[s]; out[d + 3] = cur[s + 1]; }
      else {
        const idx = cur[s];
        out[d] = plte![idx * 3]; out[d + 1] = plte![idx * 3 + 1]; out[d + 2] = plte![idx * 3 + 2];
        out[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    prev.set(cur);
  }
  return { width, height, rgba: out };
}
