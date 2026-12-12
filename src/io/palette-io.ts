import { toHex } from '../core/Palette';
import { BinReader, BinWriter } from './bin';
import { decodePNG, encodePNG } from './png';

/**
 * Palette import/export. All functions work on the 255 usable colours
 * (palette indices 1..255). Imports may return fewer colours.
 */
export type PaletteFormat = 'png' | 'gpl' | 'hex' | 'json' | 'ase' | 'txt';

export const PALETTE_FORMATS: { ext: PaletteFormat; name: string }[] = [
  { ext: 'png', name: 'PNG strip (256×1)' },
  { ext: 'gpl', name: 'GIMP / Inkscape / Krita (.gpl)' },
  { ext: 'hex', name: 'Hex list (.hex, Lospec)' },
  { ext: 'ase', name: 'Adobe Swatch Exchange (.ase)' },
  { ext: 'json', name: 'JSON' },
  { ext: 'txt', name: 'Paint.NET (.txt)' },
];

const rgb = (c: number) => [(c >> 16) & 255, (c >> 8) & 255, c & 255];

export async function exportPalette(colors: number[], fmt: PaletteFormat, name = 'Palette'): Promise<Uint8Array> {
  const usable = colors.slice(1, 256);
  const enc = (s: string) => new TextEncoder().encode(s);
  switch (fmt) {
    case 'png': {
      const px = new Uint8Array(256 * 4);
      usable.forEach((c, i) => { const [r, g, b] = rgb(c); px.set([r, g, b, 255], i * 4); });
      px.set([0, 0, 0, 255], 255 * 4);
      return encodePNG(256, 1, px);
    }
    case 'gpl': {
      let s = `GIMP Palette\nName: ${name}\nColumns: 16\n#\n`;
      usable.forEach((c, i) => {
        const [r, g, b] = rgb(c);
        s += `${String(r).padStart(3)} ${String(g).padStart(3)} ${String(b).padStart(3)}\tIndex ${i + 1}\n`;
      });
      return enc(s);
    }
    case 'hex':
      return enc(usable.map((c) => toHex(c).slice(1)).join('\n') + '\n');
    case 'txt':
      return enc(`; paint.net Palette File\n; ${name}\n` + usable.map((c) => 'FF' + toHex(c).slice(1).toUpperCase()).join('\n') + '\n');
    case 'json':
      return enc(JSON.stringify({ name, colors: usable.map(toHex) }, null, 2));
    case 'ase': {
      const w = new BinWriter();
      w.ascii('ASEF');
      w.u16be(1); w.u16be(0);
      w.u32be(usable.length);
      usable.forEach((c, i) => {
        const label = `Index ${i + 1}`;
        const nameLen = label.length + 1;
        const blockLen = 2 + nameLen * 2 + 4 + 12 + 2;
        w.u16be(0x0001);
        w.u32be(blockLen);
        w.u16be(nameLen);
        for (const ch of label) w.u16be(ch.charCodeAt(0));
        w.u16be(0);
        w.ascii('RGB ');
        const [r, g, b] = rgb(c);
        w.f32be(r / 255); w.f32be(g / 255); w.f32be(b / 255);
        w.u16be(2); // normal colour
      });
      return w.result();
    }
  }
}

export function detectFormat(fileName: string): PaletteFormat | 'vox' | null {
  const ext = fileName.toLowerCase().split('.').pop() ?? '';
  if (['png', 'gpl', 'hex', 'json', 'ase', 'txt', 'vox'].includes(ext)) return ext as PaletteFormat | 'vox';
  return null;
}

/** Parse palette data. Returns 0xRRGGBB colours in order (max 255). */
export async function importPalette(data: Uint8Array, fmt: PaletteFormat): Promise<number[]> {
  const text = () => new TextDecoder().decode(data);
  let out: number[] = [];
  switch (fmt) {
    case 'png': {
      const img = await decodePNG(data);
      const px = img.rgba;
      if (img.height === 1 && img.width <= 256) {
        // palette strip: keep order and duplicates
        for (let i = 0; i < img.width && out.length < 255; i++) out.push((px[i * 4] << 16) | (px[i * 4 + 1] << 8) | px[i * 4 + 2]);
      } else {
        // any image: unique colours in reading order
        const seen = new Set<number>();
        for (let i = 0; i < px.length && out.length < 255; i += 4) {
          if (px[i + 3] < 128) continue;
          const c = (px[i] << 16) | (px[i + 1] << 8) | px[i + 2];
          if (!seen.has(c)) { seen.add(c); out.push(c); }
        }
      }
      break;
    }
    case 'gpl':
      for (const line of text().split(/\r?\n/)) {
        const m = line.match(/^\s*(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})/);
        if (m) out.push((+m[1] << 16) | (+m[2] << 8) | +m[3]);
      }
      break;
    case 'hex':
    case 'txt':
      for (const line of text().split(/\r?\n/)) {
        const t = line.trim();
        if (!t || t.startsWith(';') || t.startsWith('//')) continue;
        const m = t.match(/^#?([0-9a-f]{8}|[0-9a-f]{6})\b/i);
        if (!m) continue;
        const h = m[1];
        // 8 digits in paint.net are AARRGGBB
        out.push(parseInt(h.length === 8 ? h.slice(2) : h, 16));
      }
      break;
    case 'json': {
      const j = JSON.parse(text());
      const arr: unknown[] = Array.isArray(j) ? j : j.colors ?? j.palette ?? [];
      for (const c of arr) {
        if (typeof c === 'string') out.push(parseInt(c.replace('#', '').slice(0, 6), 16));
        else if (typeof c === 'number') out.push(c & 0xffffff);
        else if (Array.isArray(c)) out.push((c[0] << 16) | (c[1] << 8) | c[2]);
      }
      break;
    }
    case 'ase': {
      const r = new BinReader(data);
      if (r.ascii(4) !== 'ASEF') throw new Error('Not an .ase file');
      r.u16be(); r.u16be();
      const n = r.u32be();
      for (let i = 0; i < n && r.left > 6; i++) {
        const type = r.u16be();
        const len = r.u32be();
        const end = r.pos + len;
        if (type === 0x0001) {
          const nl = r.u16be();
          r.pos += nl * 2;
          const model = r.ascii(4);
          const to8 = (f: number) => Math.max(0, Math.min(255, Math.round(f * 255)));
          if (model === 'RGB ') {
            out.push((to8(r.f32be()) << 16) | (to8(r.f32be()) << 8) | to8(r.f32be()));
          } else if (model === 'Gray') {
            const g = to8(r.f32be());
            out.push((g << 16) | (g << 8) | g);
          } else if (model === 'CMYK') {
            const c = r.f32be(), m = r.f32be(), y = r.f32be(), k = r.f32be();
            out.push((to8((1 - c) * (1 - k)) << 16) | (to8((1 - m) * (1 - k)) << 8) | to8((1 - y) * (1 - k)));
          }
        }
        r.pos = end;
      }
      break;
    }
  }
  return out.slice(0, 255);
}
