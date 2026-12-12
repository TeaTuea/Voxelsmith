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

/**
 * The built-in palette, laid out for an 8-wide grid with rows 1-8, 9-16, …
 * Row 1 is greys, then 15 hues get two rows each (dark to light),
 * and the last row is 7 more greys (index 0, "empty", fills its last cell).
 */
export function defaultPalette(): number[] {
  const grey = (t: number) => { const v = Math.round(Math.pow(t, 1.1) * 255); return (v << 16) | (v << 8) | v; };
  const out = [0x000000];
  for (let i = 0; i < 8; i++) out.push(grey(i / 7));
  const hues = [0, 18, 32, 45, 58, 80, 110, 145, 170, 190, 210, 230, 260, 285, 320];
  for (const h of hues) {
    for (let j = 0; j < 16; j++) {
      const t = j / 15;
      const v = 0.16 + 0.84 * Math.pow(t, 0.75);
      const s = Math.max(0.12, 0.92 - Math.pow(t, 2.2) * 0.8);
      let hh = h + (t - 0.5) * -24;
      hh = ((hh % 360) + 360) % 360;
      out.push(hsvToRgb(hh, s, Math.min(1, v)));
    }
  }
  for (let i = 0; i < 7; i++) out.push(grey((i + 0.5) / 7));
  return padPalette(out);
}
