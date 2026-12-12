import { fromHex, hsvToRgb, rgbToHsv, toHex } from '../core/Palette';
import { h } from './dom';

/** HSV picker: saturation/value square, hue strip, hex and RGB fields. */
export class ColorPicker {
  el: HTMLElement;
  private sv: HTMLCanvasElement;
  private hue: HTMLCanvasElement;
  private hex: HTMLInputElement;
  private rgbIn: HTMLInputElement[];
  private swatch: HTMLElement;
  private hsv: [number, number, number] = [0, 0, 1];
  private value = 0xffffff;
  /** live updates while dragging */
  onInput: (c: number) => void = () => {};
  /** end of an interaction (mouse up / enter) */
  onCommit: () => void = () => {};

  constructor() {
    this.sv = h('canvas', { class: 'cp-sv', width: 200, height: 120 });
    this.hue = h('canvas', { class: 'cp-hue', width: 200, height: 12 });
    this.swatch = h('div', { class: 'cp-swatch' });
    this.hex = h('input', { class: 'cp-hex', spellcheck: false, maxLength: 7, 'aria-label': 'Hex colour' });
    this.rgbIn = ['R', 'G', 'B'].map((l) => h('input', { type: 'number', min: 0, max: 255, class: 'cp-num', 'aria-label': l, title: l }));
    this.el = h('div', { class: 'cp' },
      this.sv, this.hue,
      h('div', { class: 'cp-row' }, this.swatch, this.hex, ...this.rgbIn),
    );
    this.drag(this.sv, (x, y) => {
      this.hsv[1] = x; this.hsv[2] = 1 - y;
      this.fromHsv();
    });
    this.drag(this.hue, (x) => {
      this.hsv[0] = Math.min(359.9, x * 360);
      this.fromHsv();
    });
    this.hex.addEventListener('change', () => {
      const c = fromHex(this.hex.value);
      if (c === null) { this.hex.value = toHex(this.value); return; }
      this.set(c);
      this.onInput(c);
      this.onCommit();
    });
    this.rgbIn.forEach((inp) =>
      inp.addEventListener('change', () => {
        const [r, g, b] = this.rgbIn.map((i) => Math.max(0, Math.min(255, Math.round(+i.value || 0))));
        const c = (r << 16) | (g << 8) | b;
        this.set(c);
        this.onInput(c);
        this.onCommit();
      }),
    );
    this.drawHue();
  }

  private drag(el: HTMLCanvasElement, fn: (x: number, y: number) => void) {
    const at = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      fn(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)), Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)));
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

  private fromHsv() {
    this.value = hsvToRgb(this.hsv[0], this.hsv[1], this.hsv[2]);
    this.paint();
    this.onInput(this.value);
  }

  set(c: number) {
    this.value = c;
    const [hh, s, v] = rgbToHsv(c);
    // keep hue when the colour is grey so the marker doesn't jump
    this.hsv = [s === 0 || v === 0 ? this.hsv[0] : hh, s, v];
    this.paint();
  }

  private drawHue() {
    const ctx = this.hue.getContext('2d')!;
    const g = ctx.createLinearGradient(0, 0, this.hue.width, 0);
    for (let i = 0; i <= 6; i++) g.addColorStop(i / 6, toHex(hsvToRgb(i * 60, 1, 1)));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, this.hue.width, this.hue.height);
  }

  private paint() {
    const ctx = this.sv.getContext('2d')!;
    const W = this.sv.width, H = this.sv.height;
    ctx.fillStyle = toHex(hsvToRgb(this.hsv[0], 1, 1));
    ctx.fillRect(0, 0, W, H);
    const gw = ctx.createLinearGradient(0, 0, W, 0);
    gw.addColorStop(0, '#fff'); gw.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = gw; ctx.fillRect(0, 0, W, H);
    const gb = ctx.createLinearGradient(0, 0, 0, H);
    gb.addColorStop(0, 'rgba(0,0,0,0)'); gb.addColorStop(1, '#000');
    ctx.fillStyle = gb; ctx.fillRect(0, 0, W, H);
    const x = this.hsv[1] * W, y = (1 - this.hsv[2]) * H;
    ctx.strokeStyle = this.hsv[2] > 0.5 ? '#000' : '#fff';
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(x, y, 5, 0, Math.PI * 2); ctx.stroke();

    this.drawHue();
    const hctx = this.hue.getContext('2d')!;
    const hx = (this.hsv[0] / 360) * this.hue.width;
    hctx.fillStyle = '#fff';
    hctx.fillRect(hx - 1.5, 0, 3, this.hue.height);

    this.swatch.style.background = toHex(this.value);
    if (document.activeElement !== this.hex) this.hex.value = toHex(this.value);
    const rgb = [(this.value >> 16) & 255, (this.value >> 8) & 255, this.value & 255];
    this.rgbIn.forEach((i, k) => { if (document.activeElement !== i) i.value = String(rgb[k]); });
  }
}
