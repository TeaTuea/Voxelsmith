import * as THREE from 'three';
import type { OrbitCamera } from '../render/OrbitCamera';
import { h } from './dom';

/**
 * On-screen camera control for when a mouse button is awkward (touchpads):
 * drag the axis ball to orbit, click an axis to snap to that side,
 * drag the hand to pan, drag the magnifier (or click +/-) to zoom.
 */
export class NavGizmo {
  el: HTMLElement;
  private cv: HTMLCanvasElement;
  private axes: { x: number; y: number; view: Parameters<OrbitCamera['view']>[0] }[] = [];
  private S = 92;

  constructor(private cam: OrbitCamera) {
    const dpr = window.devicePixelRatio || 1;
    this.cv = h('canvas', { class: 'nav-ball', width: this.S * dpr, height: this.S * dpr, title: 'Drag to orbit · click an axis to view from that side' });
    this.cv.style.width = this.cv.style.height = this.S + 'px';
    const pan = h('button', { class: 'nav-btn', title: 'Drag to pan' }, '✥');
    const zoom = h('button', { class: 'nav-btn', title: 'Drag up/down to zoom' }, '⌕');
    const zin = h('button', { class: 'nav-btn', title: 'Zoom in', onclick: () => this.cam.zoomBy(0.8) }, '+');
    const zout = h('button', { class: 'nav-btn', title: 'Zoom out', onclick: () => this.cam.zoomBy(1.25) }, '−');
    this.el = h('div', { class: 'nav' }, this.cv, h('div', { class: 'nav-col' }, pan, zoom, zin, zout));

    this.dragger(this.cv, (dx, dy) => this.cam.orbitBy(dx * 1.4, dy * 1.4), (x, y) => this.click(x, y));
    this.dragger(pan, (dx, dy) => this.cam.panBy(dx, dy));
    this.dragger(zoom, (_dx, dy) => this.cam.zoomBy(Math.exp(dy * 0.01)));
    this.draw();
  }

  private dragger(el: HTMLElement, onDrag: (dx: number, dy: number) => void, onClick?: (x: number, y: number) => void) {
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      let lx = e.clientX, ly = e.clientY, moved = 0;
      const mv = (ev: PointerEvent) => {
        const dx = ev.clientX - lx, dy = ev.clientY - ly;
        lx = ev.clientX; ly = ev.clientY;
        moved += Math.abs(dx) + Math.abs(dy);
        onDrag(dx, dy);
      };
      const up = (ev: PointerEvent) => {
        el.removeEventListener('pointermove', mv);
        el.removeEventListener('pointerup', up);
        if (moved < 3 && onClick) {
          const r = el.getBoundingClientRect();
          onClick(ev.clientX - r.left, ev.clientY - r.top);
        }
      };
      el.addEventListener('pointermove', mv);
      el.addEventListener('pointerup', up);
    });
  }

  private click(x: number, y: number) {
    let best: (typeof this.axes)[number] | null = null, bd = 14;
    for (const a of this.axes) {
      const d = Math.hypot(a.x - x, a.y - y);
      if (d < bd) { bd = d; best = a; }
    }
    if (best) this.cam.view(best.view);
  }

  draw() {
    const dpr = window.devicePixelRatio || 1;
    const ctx = this.cv.getContext('2d')!;
    const S = this.S, c = S / 2, R = S / 2 - 14;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, S, S);
    ctx.fillStyle = 'rgba(29,31,35,.75)';
    ctx.beginPath(); ctx.arc(c, c, S / 2 - 1, 0, Math.PI * 2); ctx.fill();
    const q = new THREE.Quaternion();
    this.cam.camera.getWorldQuaternion(q);
    q.invert();
    const defs: [THREE.Vector3, string, string, Parameters<OrbitCamera['view']>[0]][] = [
      [new THREE.Vector3(1, 0, 0), 'X', '#ff5566', 'right'], [new THREE.Vector3(-1, 0, 0), '', '#ff5566', 'left'],
      [new THREE.Vector3(0, 1, 0), 'Y', '#66dd77', 'top'], [new THREE.Vector3(0, -1, 0), '', '#66dd77', 'bottom'],
      [new THREE.Vector3(0, 0, 1), 'Z', '#5599ff', 'front'], [new THREE.Vector3(0, 0, -1), '', '#5599ff', 'back'],
    ];
    const pts = defs.map(([v, label, col, view]) => {
      const p = v.clone().applyQuaternion(q);
      return { x: c + p.x * R, y: c - p.y * R, z: p.z, label, col, view };
    });
    pts.sort((a, b) => a.z - b.z);
    this.axes = [];
    for (const p of pts) {
      if (p.label) {
        ctx.strokeStyle = p.col; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(c, c); ctx.lineTo(p.x, p.y); ctx.stroke();
      }
      ctx.fillStyle = p.col;
      ctx.globalAlpha = p.label ? 1 : 0.45;
      ctx.beginPath(); ctx.arc(p.x, p.y, p.label ? 8 : 5, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = 1;
      if (p.label) {
        ctx.fillStyle = '#111'; ctx.font = 'bold 10px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(p.label, p.x, p.y + 0.5);
      }
      this.axes.push({ x: p.x, y: p.y, view: p.view });
    }
  }
}
