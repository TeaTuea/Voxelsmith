/** Radiance .hdr (RGBE) reader → linear float RGB, downsized to at most maxW wide. */
export function readHDR(bytes: Uint8Array, maxW = 2048): { w: number; h: number; data: Float32Array } {
  let p = 0;
  const line = () => { let s = ''; while (p < bytes.length && bytes[p] !== 10) s += String.fromCharCode(bytes[p++]); p++; return s; };
  if (!line().startsWith('#?')) throw new Error('Not a Radiance HDR file');
  for (;;) { const l = line(); if (l === '' || p >= bytes.length) break; }
  const res = line().trim().split(/\s+/);
  if (res.length < 4) throw new Error('Bad HDR size');
  const h = +res[1], w = +res[3];
  const flipY = res[0] === '+Y';
  const rgbe = new Uint8Array(w * h * 4);
  const scan = new Uint8Array(w * 4);
  for (let y = 0; y < h; y++) {
    if (w >= 8 && w < 32768 && bytes[p] === 2 && bytes[p + 1] === 2 && !(bytes[p + 2] & 0x80)) {
      p += 4;
      for (let c = 0; c < 4; c++) {
        let x = 0;
        while (x < w) {
          let n = bytes[p++];
          if (n > 128) { n -= 128; const v = bytes[p++]; while (n--) scan[(x++) * 4 + c] = v; }
          else while (n--) scan[(x++) * 4 + c] = bytes[p++];
        }
      }
    } else {
      for (let x = 0; x < w; x++) { scan.set(bytes.subarray(p, p + 4), x * 4); p += 4; }
    }
    rgbe.set(scan, (flipY ? h - 1 - y : y) * w * 4);
  }
  const step = Math.max(1, Math.ceil(w / maxW));
  const ow = Math.floor(w / step), oh = Math.floor(h / step);
  const data = new Float32Array(ow * oh * 4);
  for (let y = 0; y < oh; y++) for (let x = 0; x < ow; x++) {
    let r = 0, g = 0, b = 0;
    for (let j = 0; j < step; j++) for (let i = 0; i < step; i++) {
      const k = ((y * step + j) * w + x * step + i) * 4;
      const e = rgbe[k + 3];
      if (!e) continue;
      const f = Math.pow(2, e - 136);
      r += rgbe[k] * f; g += rgbe[k + 1] * f; b += rgbe[k + 2] * f;
    }
    const n = step * step, o = (y * ow + x) * 4;
    data[o] = r / n; data[o + 1] = g / n; data[o + 2] = b / n; data[o + 3] = 1;
  }
  return { w: ow, h: oh, data };
}
