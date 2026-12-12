import { defaultPalette, hsvToRgb, padPalette } from './Palette';

/** Built-in palettes (all original). Each returns 256 entries, index 0 = empty. */

function ramps(hues: number[], shades: number, sat: (t: number) => number, val: (t: number) => number): number[] {
  const g = (t: number) => { const v = Math.round(t * 255); return (v << 16) | (v << 8) | v; };
  const out = [0];
  for (let i = 0; i < 8; i++) out.push(g(i / 7));
  for (const h of hues) for (let j = 0; j < shades; j++) { const t = j / (shades - 1); out.push(hsvToRgb(h, sat(t), val(t))); }
  for (let i = 0; out.length < 256; i++) out.push(g((i + 0.5) / 7));
  return padPalette(out);
}

function fromHex(list: string): number[] {
  const out = [0, ...list.trim().split(/\s+/).map((x) => parseInt(x, 16))];
  const rest = 256 - out.length;
  for (let i = 0; i < rest; i++) { const v = Math.round((i / (rest - 1)) * 255); out.push((v << 16) | (v << 8) | v); }
  return padPalette(out);
}

export const PALETTE_PRESETS: { name: string; colors: () => number[] }[] = [
  { name: 'Default', colors: defaultPalette },
  {
    name: 'Pastel',
    colors: () => ramps([0, 20, 40, 55, 75, 100, 130, 160, 180, 200, 220, 245, 270, 295, 325], 16, (t) => 0.45 - t * 0.3, (t) => 0.62 + t * 0.38),
  },
  {
    name: 'Earth',
    colors: () => ramps([8, 18, 26, 34, 42, 50, 62, 78, 95, 120, 150, 185, 205, 25, 15], 16, (t) => 0.55 - t * 0.3, (t) => 0.14 + Math.pow(t, 0.8) * 0.8),
  },
  {
    name: 'Neon',
    colors: () => ramps([0, 25, 50, 75, 110, 140, 165, 185, 200, 220, 245, 270, 290, 310, 335], 16, (t) => (t < 0.7 ? 1 : 1 - (t - 0.7) * 2.2), (t) => 0.1 + Math.min(1, t * 1.3) * 0.9),
  },
  {
    name: 'Muted',
    colors: () => ramps([0, 20, 38, 52, 70, 95, 125, 155, 180, 200, 215, 235, 260, 290, 330], 16, (t) => 0.35 - t * 0.15, (t) => 0.2 + t * 0.72),
  },
  {
    name: 'Greys',
    colors: () => padPalette([0, ...Array.from({ length: 255 }, (_, i) => { const v = Math.round((i / 254) * 255); return (v << 16) | (v << 8) | v; })]),
  },
  {
    name: 'Retro 32',
    colors: () => fromHex(`
      1a1423 3d2b56 6b3e75 a2588f d9798c f2a99b f8d7c1 fff4e0
      2b1d14 5a3a22 8a5a32 c08447 e6b26e f6dc9b 3b2e1e 6e5a3a
      18332b 2e5e3e 4e8f45 86bf4f c8e36a f1f7a2 1d2b53 29539b
      3a8ed2 6cc9f0 b4f0ff 551d2c 8f2a35 cf3f3b f2713b f9b24e`),
  },
];
