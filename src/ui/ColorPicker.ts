import { fromHex, hsvToRgb, rgbToHsv, toHex } from '../core/Palette';
import { h } from './dom';

/** Compact colour editor: H / S / V slider strips, swatch, RGB and hex fields. */
export class ColorPicker {
  el: HTMLElement;
  private bars: HTMLCanvasElement[];
  private hex: HTMLInputElement;
  private rgbIn: HTMLInputElement[];
  private swatch: HTMLElement;
  private hsv: [number, number, number] = [0, 0, 1];
  private value = 0xffffff;
  onInput: (c: number) => void = () => {};
  onCommit: () => void = () => {};

  constructor() {
    this.bars = [0, 1, 2].map(() => h('canvas', { class: 'cp-bar', width: 240, height: 14 }));
    const rows = this.bars.map((b, i) => h('div', { class: 'cp-line' }, h('span', { class: 'cp-l' }, 'HSV'[i]), b));
    this.swatch = h('div', { class: 'cp-swatch' });
    this.hex = h('input', { class: 'cp-hex', spellcheck: false, maxLength: 7, 'aria-label': 'Hex colour' });
    this.rgbIn = ['R', 'G', 'B'].map((l) => h('input', { type: 'number', min: 0, max: 255, class: 'cp-num', 'aria-label': l, title: l }));
    this.el = h('div', { class: 'cp' }, ...rows, h('div', { class: 'cp-row' }, this.swatch, ...this.rgbIn), this.hex);

    this.bars.forEach((b, i) =>
      this.drag(b, (x) => {
        if (i === 0) this.hsv[0] = Math.min(359.9, x * 360);
        else this.hsv[i] = x;
        this.value = hsvToRgb(this.hsv[0], this.hsv[1], this.hsv[2]);
        this.paint();
        this.onInput(this.value);
      }),
    );
    this.hex.addEventListener('change', () => {
      const c = fromHex(this.hex.value);
      if (c === null) { this.hex.value = toHex(this.value); return; }
      this.set(c); this.onInput(c); this.onCommit();
    });
    this.rgbIn.forEach((inp) =>
      inp.addEventListener('change', () => {
        const [r, g, b] = this.rgbIn.map((i) => Math.max(0, Math.min(255, Math.round(+i.value || 0))));
        const c = (r << 16) | (g << 8) | b;
        this.set(c); this.onInput(c); this.onCommit();
      }),
    );
  }

  private drag(el: HTMLCanvasElement, fn: (x: number) => void) {
    const at = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      fn(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)));
    };
    el.addEventListener('pointerdown', (e) => {
      el.setPointerCapture(e.pointerId);
      at(e);
      const mv = (ev: PointerEvent) => at(ev);
      const up = () => {
        el.removeEventListener('pointermove', mv);
        el.removeEventListener('pointerup', up);
        this.onCommit();
      };
      el.addEventListener('pointermove', mv);
      el.addEventListener('pointerup', up);
    });
  }

  set(c: number) {
    this.value = c;
    const [hh, s, v] = rgbToHsv(c);
    this.hsv = [s === 0 || v === 0 ? this.hsv[0] : hh, s, v];
    this.paint();
  }

  private paint() {
    const [H, S, V] = this.hsv;
    const stops: ((t: number) => number)[] = [
      (t) => hsvToRgb(t * 360, 1, 1),
      (t) => hsvToRgb(H, t, V),
      (t) => hsvToRgb(H, S, t),
    ];
    const val = [H / 360, S, V];
    this.bars.forEach((b, i) => {
      const ctx = b.getContext('2d')!;
      const g = ctx.createLinearGradient(0, 0, b.width, 0);
      const n = i === 0 ? 6 : 1;
      for (let k = 0; k <= n; k++) g.addColorStop(k / n, toHex(stops[i](k / n)));
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, b.width, b.height);
      const x = val[i] * b.width;
      ctx.fillStyle = '#000'; ctx.fillRect(x - 3, 0, 6, b.height);
      ctx.fillStyle = '#fff'; ctx.fillRect(x - 1.5, 0, 3, b.height);
    });
    this.swatch.style.background = toHex(this.value);
    if (document.activeElement !== this.hex) this.hex.value = toHex(this.value);
    const rgb = [(this.value >> 16) & 255, (this.value >> 8) & 255, this.value & 255];
    this.rgbIn.forEach((i, k) => { if (document.activeElement !== i) i.value = String(rgb[k]); });
  }
}
