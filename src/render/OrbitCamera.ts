import * as THREE from 'three';

export type MousePreset = 'default' | 'blender';

/**
 * Orbit camera with predictable controls.
 *  default: right-drag orbit, middle-drag pan, wheel zoom, Alt+left orbit, Shift+right pan.
 *  blender: middle-drag orbit, Shift+middle pan, wheel zoom.
 * Left button is always left free for tools.
 */
export class OrbitCamera {
  persp: THREE.PerspectiveCamera;
  ortho: THREE.OrthographicCamera;
  orthographic = false;
  target = new THREE.Vector3(0, 4, 0);
  yaw = Math.PI / 4;
  pitch = 0.6;
  dist = 40;
  preset: MousePreset = 'default';
  /** Space held: left-drag orbits, Shift+Space+left-drag pans (handy on touchpads) */
  spaceHeld = false;
  /** a held key turns left-drag into zoom or orbit */
  holdZoom = false;
  holdOrbit = false;
  /** set when a held-key drag actually moved (so the key's tap action is skipped) */
  holdUsed = false;
  invertY = false;
  private aspect = 1;
  private drag: null | { mode: 'orbit' | 'pan' | 'zoom'; x: number; y: number } = null;
  private changed = true;
  // smooth transitions for view snaps
  private anim: null | { t: number; from: number[]; to: number[] } = null;

  constructor(private el: HTMLElement, private onChange: () => void) {
    this.persp = new THREE.PerspectiveCamera(45, 1, 0.1, 10000);
    this.ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 100000);
    el.addEventListener('pointerdown', (e) => this.down(e));
    window.addEventListener('pointermove', (e) => this.move(e));
    window.addEventListener('pointerup', () => (this.drag = null));
    el.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  get camera(): THREE.Camera {
    return this.orthographic ? this.ortho : this.persp;
  }

  get dragging() {
    return this.drag !== null;
  }

  setAspect(a: number) {
    this.aspect = a;
    this.changed = true;
  }

  /** Returns 'orbit' | 'pan' | null for this pointer event under the active preset. */
  private modeFor(e: PointerEvent): 'orbit' | 'pan' | 'zoom' | null {
    if (this.spaceHeld && e.button === 0) return e.shiftKey ? 'orbit' : 'pan';
    if (this.holdZoom && e.button === 0) return 'zoom';
    if (this.holdOrbit && e.button === 0) return 'orbit';
    if (this.preset === 'blender') {
      if (e.button === 1) return e.shiftKey ? 'pan' : 'orbit';
      if (e.button === 2) return 'pan';
      if (e.button === 0 && e.altKey) return 'orbit';
      return null;
    }
    if (e.button === 2) return e.shiftKey ? 'pan' : 'orbit';
    if (e.button === 1) return 'pan';
    if (e.button === 0 && e.altKey && e.shiftKey) return 'pan';
    return null;
  }

  /** Centre of the model, so rotating and zooming happen around it (set by the viewport). */
  pivotHint: () => THREE.Vector3 | null = () => null;

  /**
   * Slide the pivot along the view ray to the model's depth. The picture doesn't
   * change, but rotating/zooming now turns around the model instead of swinging it.
   */
  repivot() {
    if (this.orthographic) return;
    const c = this.pivotHint();
    if (!c) return;
    this.update();
    const p = this.persp.position.clone();
    const dir = this.target.clone().sub(p).normalize();
    const t = c.clone().sub(p).dot(dir);
    if (t < 1) return;
    this.target.copy(p).addScaledVector(dir, t);
    this.dist = t;
    this.markChanged();
  }

  private down(e: PointerEvent) {
    const mode = this.modeFor(e);
    if (!mode) return;
    e.preventDefault();
    this.anim = null;
    if (mode === 'orbit') this.repivot();
    this.drag = { mode, x: e.clientX, y: e.clientY };
  }

  private move(e: PointerEvent) {
    if (!this.drag) return;
    const dx = e.clientX - this.drag.x, dy = e.clientY - this.drag.y;
    this.drag.x = e.clientX;
    this.drag.y = e.clientY;
    if (this.holdZoom || this.holdOrbit) this.holdUsed = true;
    if (this.drag.mode === 'zoom') {
      this.dist = Math.max(1, Math.min(5000, this.dist * Math.exp(dy * 0.006)));
    } else if (this.drag.mode === 'orbit') {
      this.yaw -= dx * 0.008;
      this.pitch = Math.max(-1.55, Math.min(1.55, this.pitch + dy * 0.008 * (this.invertY ? -1 : 1)));
    } else {
      const h = this.el.clientHeight || 1;
      const worldPerPx = this.orthographic
        ? (this.dist * 0.9 * 2) / h
        : (2 * this.dist * Math.tan((this.persp.fov * Math.PI) / 360)) / h;
      const cam = this.camera;
      const right = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0);
      const up = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1);
      this.target.addScaledVector(right, -dx * worldPerPx).addScaledVector(up, dy * worldPerPx);
    }
    this.changed = true;
    this.onChange();
  }

  private wheel(e: WheelEvent) {
    e.preventDefault();
    this.repivot();
    const f = Math.exp(Math.sign(e.deltaY) * Math.min(Math.abs(e.deltaY), 120) * 0.0015);
    this.dist = Math.max(1, Math.min(5000, this.dist * f));
    this.anim = null;
    this.changed = true;
    this.onChange();
  }

  /** Drive the camera from outside (navigation widget). */
  orbitBy(dx: number, dy: number) {
    this.anim = null;
    if (!this.drag) this.repivot();
    this.yaw -= dx * 0.008;
    this.pitch = Math.max(-1.55, Math.min(1.55, this.pitch + dy * 0.008 * (this.invertY ? -1 : 1)));
    this.markChanged();
  }
  panBy(dx: number, dy: number) {
    this.anim = null;
    const h = this.el.clientHeight || 1;
    const worldPerPx = (2 * this.dist * Math.tan((this.persp.fov * Math.PI) / 360)) / h;
    const right = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 1);
    this.target.addScaledVector(right, -dx * worldPerPx).addScaledVector(up, dy * worldPerPx);
    this.markChanged();
  }
  zoomBy(f: number) {
    this.anim = null;
    this.repivot();
    this.dist = Math.max(1, Math.min(5000, this.dist * f));
    this.markChanged();
  }

  finishAnimation() {
    if (this.anim) { this.anim.t = 1; this.update(); }
    this.changed = true;
    this.update();
  }

  frame(center: THREE.Vector3, radius: number) {
    const fov = (this.persp.fov * Math.PI) / 180;
    const d = radius / Math.sin(fov / 2) * 1.05;
    this.animateTo(this.yaw, this.pitch, d, center);
  }

  /** Turn to look straight at a surface (normal points at the viewer) centred on a point. */
  face(normal: [number, number, number], at: THREE.Vector3) {
    const [x, y, z] = normal;
    let yaw = this.yaw, pitch = 0;
    if (y > 0.5) pitch = 1.5699;
    else if (y < -0.5) pitch = -1.5699;
    else yaw = Math.atan2(x, z);
    while (yaw - this.yaw > Math.PI) yaw -= Math.PI * 2;
    while (yaw - this.yaw < -Math.PI) yaw += Math.PI * 2;
    this.animateTo(yaw, pitch, this.dist, at.clone());
  }
  /** Orbit around a new point without moving the view direction. */
  focusOn(at: THREE.Vector3) {
    this.animateTo(this.yaw, this.pitch, Math.max(2, this.camera.position.distanceTo(at)), at.clone());
  }

  /** Snap to a named view. */
  view(name: 'front' | 'back' | 'left' | 'right' | 'top' | 'bottom' | 'iso') {
    const v: Record<string, [number, number]> = {
      front: [0, 0], back: [Math.PI, 0], right: [Math.PI / 2, 0], left: [-Math.PI / 2, 0],
      top: [0, 1.5699], bottom: [0, -1.5699], iso: [Math.PI / 4, 0.6],
    };
    const [y, p] = v[name];
    // pick the yaw equivalent nearest to the current one so it doesn't spin around
    let ty = y;
    while (ty - this.yaw > Math.PI) ty -= Math.PI * 2;
    while (ty - this.yaw < -Math.PI) ty += Math.PI * 2;
    this.animateTo(ty, p, this.dist, this.target.clone());
  }

  private animateTo(yaw: number, pitch: number, dist: number, target: THREE.Vector3) {
    this.anim = {
      t: 0,
      from: [this.yaw, this.pitch, this.dist, this.target.x, this.target.y, this.target.z],
      to: [yaw, pitch, dist, target.x, target.y, target.z],
    };
    this.onChange();
  }

  /** Call each frame; returns true when the camera moved. */
  update(): boolean {
    if (this.anim) {
      this.anim.t = Math.min(1, this.anim.t + 0.12);
      const k = 1 - Math.pow(1 - this.anim.t, 3);
      const v = this.anim.from.map((f, i) => f + (this.anim!.to[i] - f) * k);
      [this.yaw, this.pitch, this.dist] = v;
      this.target.set(v[3], v[4], v[5]);
      if (this.anim.t >= 1) this.anim = null;
      this.changed = true;
    }
    if (!this.changed) return false;
    this.changed = false;
    const cp = Math.cos(this.pitch);
    const off = new THREE.Vector3(Math.sin(this.yaw) * cp, Math.sin(this.pitch), Math.cos(this.yaw) * cp);
    // the ortho camera sits far back so nothing between it and the target gets clipped
    this.persp.position.copy(this.target).addScaledVector(off, this.dist);
    this.ortho.position.copy(this.target).addScaledVector(off, this.dist + 4000);
    for (const cam of [this.persp, this.ortho]) {
      cam.up.set(0, 1, 0);
      cam.lookAt(this.target);
    }
    this.persp.aspect = this.aspect;
    this.persp.near = Math.max(0.05, this.dist / 500);
    this.persp.far = this.dist * 50 + 1000;
    this.persp.updateProjectionMatrix();
    const hh = this.dist * 0.45;
    this.ortho.left = -hh * this.aspect;
    this.ortho.right = hh * this.aspect;
    this.ortho.top = hh;
    this.ortho.bottom = -hh;
    this.ortho.updateProjectionMatrix();
    this.persp.updateMatrixWorld();
    this.ortho.updateMatrixWorld();
    return true;
  }

  markChanged() {
    this.changed = true;
    this.onChange();
  }
}
