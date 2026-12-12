/**
 * 256-entry palette. Index 0 is reserved for "empty" (as in .vox files);
 * indices 1..255 are usable colours. Colours are stored as 0xRRGGBB.
 */
export class Palette {
  colors: number[];
  constructor(colors?: number[]) {
    this.colors = colors ? padPalette(colors) : defaultPalette();
  }
  clone() {
    return new Palette(this.colors.slice());
  }
  get(i: number) {
    return this.colors[i] ?? 0;
  }
  rgb(i: number): [number, number, number] {
    const c = this.get(i);
    return [(c >> 16) & 255, (c >> 8) & 255, c & 255];
  }
  /** Closest usable index (1..255) to a colour, exact match first. */
  nearest(color: number): number {
    const r = (color >> 16) & 255, g = (color >> 8) & 255, b = color & 255;
    let best = 1, bd = Infinity;
    for (let i = 1; i < 256; i++) {
      const c = this.colors[i];
      const dr = ((c >> 16) & 255) - r, dg = ((c >> 8) & 255) - g, db = (c & 255) - b;
      // weighted for perceived brightness
      const d = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
      if (d < bd) { bd = d; best = i; if (d === 0) break; }
    }
    return best;
  }
}

export function padPalette(colors: number[]): number[] {
  const out = colors.slice(0, 256);
  while (out.length < 256) out.push(0x000000);
  return out;
}

export function toHex(c: number) {
  return '#' + c.toString(16).padStart(6, '0');
}

export function fromHex(s: string): number | null {
  s = s.trim().replace(/^#|^0x/i, '');
  if (s.length === 3) s = s.split('').map((ch) => ch + ch).join('');
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(s)) return null;
  return parseInt(s.slice(0, 6), 16);
}

export function hsvToRgb(h: number, s: number, v: number): number {
  const f = (n: number) => {
    const k = (n + h / 60) % 6;
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return (Math.round(f(5) * 255) << 16) | (Math.round(f(3) * 255) << 8) | Math.round(f(1) * 255);
}

export function rgbToHsv(c: number): [number, number, number] {
  const r = ((c >> 16) & 255) / 255, g = ((c >> 8) & 255) / 255, b = (c & 255) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d) {
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return [h, mx ? d / mx : 0, mx];
}

export function luminance(c: number) {
  return 0.2126 * ((c >> 16) & 255) + 0.7152 * ((c >> 8) & 255) + 0.0722 * (c & 255);
}

/** The built-in palette: 15 grey steps, then 15 hues × 16 shades ramps. */
export function defaultPalette(): number[] {
  const out = [0x000000];
  for (let i = 0; i < 15; i++) {
    const v = Math.round((i / 14) * 255);
    out.push((v << 16) | (v << 8) | v);
  }
  const hues = [0, 15, 30, 45, 60, 85, 115, 150, 175, 195, 215, 240, 265, 290, 320];
  for (const h of hues) {
    for (let j = 0; j < 16; j++) {
      // dark+saturated -> light+desaturated
      const t = j / 15;
      const v = 0.22 + 0.78 * Math.min(1, t * 1.35);
      const s = t < 0.75 ? 0.85 - t * 0.15 : 0.74 - (t - 0.75) * 2.4;
      out.push(hsvToRgb(h, Math.max(0.05, s), v));
    }
  }
  return padPalette(out);
}
