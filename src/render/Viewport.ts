import * as THREE from 'three';
import type { VoxDocument } from '../core/Document';
import type { Box, Vec3 } from '../core/VoxelGrid';
import { VoxelGrid } from '../core/VoxelGrid';
import { buildChunkArrays, buildGridArrays, meshAll as meshAllQuads, type MeshArrays } from './Mesher';
import { OrbitCamera } from './OrbitCamera';

export interface Hit {
  /** the solid cell that was hit (or the cell just below the ground plane) */
  pos: Vec3;
  normal: Vec3;
  /** palette index of the hit voxel, 0 for the ground plane */
  voxel: number;
  /** cell in front of the hit face (where a new voxel would go) */
  place: Vec3;
}

export interface GhostVoxel {
  x: number;
  y: number;
  z: number;
  color: number; // 0xRRGGBB
}

/** Renders the document and does picking. Draws only when something changed. */
export class Viewport {
  renderer: THREE.WebGLRenderer;
  scene = new THREE.Scene();
  cam: OrbitCamera;
  /** object id -> chunk key -> meshes */
  private objMeshes = new Map<number, Map<string, THREE.Mesh[]>>();
  private objVisible = new Map<number, boolean>();
  /** grid each object's meshes were built from (frames swap grids) */
  private objGrid = new Map<number, VoxelGrid>();
  /** live offset while dragging objects around */
  private objOffset = new Map<number, Vec3>();
  private headlight = new THREE.DirectionalLight(0xffffff, 0.55);
  private aimHeadlight() {
    const c = this.cam.camera.position, t = this.cam.target;
    // a little above and to the left of the eye, like a lamp on your shoulder
    const up = new THREE.Vector3().setFromMatrixColumn(this.cam.camera.matrixWorld, 1);
    const right = new THREE.Vector3().setFromMatrixColumn(this.cam.camera.matrixWorld, 0);
    const d = c.distanceTo(t) * 0.3;
    this.headlight.position.copy(c).addScaledVector(up, d).addScaledVector(right, -d);
    this.headlight.target.position.copy(t);
  }
  /** blue boxes over the picked objects in object mode */
  private hlIds: number[] = [];
  private hlGroup = new THREE.Group();
  private hlGeo = (() => { const g = new THREE.BoxGeometry(1, 1, 1); g.translate(0.5, 0.5, 0.5); return g; })();
  private hlFill = new THREE.MeshBasicMaterial({ color: 0x4f8fff, transparent: true, opacity: 0.18, depthWrite: false });
  private hlLine = new THREE.LineBasicMaterial({ color: 0x7fb0ff, depthTest: false, transparent: true, opacity: 0.95 });
  private onion: THREE.Mesh;
  private onionMat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.22, depthWrite: false });
  private refs = new THREE.Group();
  /** objects other than the one being edited are drawn slightly faded */
  private otherMat = new THREE.MeshLambertMaterial({ vertexColors: true, color: 0xa8a8a8 });
  private activeId = -1;
  private glassMat = new THREE.MeshLambertMaterial({ vertexColors: true, transparent: true, opacity: 0.35, depthWrite: false });
  /** colours using the glass material: drawn see-through */
  private glassOnly: Uint8Array | null = null;
  /** draw glass colours see-through (off: everything opaque) */
  seeThroughGlass = false;
  private opaqueRemap: Uint8Array | null = null;
  private material = new THREE.MeshLambertMaterial({ vertexColors: true });
  private linearPalette = new Float32Array(256 * 3);
  private grid: THREE.Group = new THREE.Group();
  private boundsBox: THREE.LineSegments;
  private cursor: THREE.LineSegments;
  private ghost: THREE.Mesh;
  private ghostMat = new THREE.MeshLambertMaterial({ vertexColors: true, transparent: true, opacity: 0.6, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
  private selMesh: THREE.Mesh;
  private selMat = new THREE.MeshBasicMaterial({ color: 0x4da3ff, transparent: true, opacity: 0.4, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
  private selEdges: THREE.LineSegments;
  private mirrorPlanes: THREE.Mesh[] = [];
  private previewBox: THREE.Mesh;
  private previewEdges: THREE.LineSegments;
  private needsRender = true;
  private raycaster = new THREE.Raycaster();
  groundY = 0;
  onCameraChange: () => void = () => {};
  showGrid = true;
  showBounds = true;
  private edgeK = { value: 0 };
  private sun!: THREE.DirectionalLight;
  private shadowOn = false;
  private shadowPlane: THREE.Mesh | null = null;

  constructor(public canvas: HTMLCanvasElement, public doc: VoxDocument) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(window.devicePixelRatio);
    this.scene.background = new THREE.Color(0x24262b);

    this.cam = new OrbitCamera(canvas, () => this.requestRender());
    this.cam.pivotHint = () => {
      const b = this.doc.objects.length > 1 ? this.doc.merged().bounds() : this.doc.grid.bounds();
      return b ? new THREE.Vector3((b.min[0] + b.max[0] + 1) / 2, (b.min[1] + b.max[1] + 1) / 2, (b.min[2] + b.max[2] + 1) / 2) : null;
    };

    const hemi = new THREE.HemisphereLight(0xffffff, 0x9aa0ab, 0.95);
    this.scene.add(hemi);
    const sun = new THREE.DirectionalLight(0xffffff, 2.1);
    sun.position.set(0.35, 1, 0.55);
    this.scene.add(sun);
    this.scene.add(sun.target);
    this.sun = sun;
    // voxel edge lines, drawn in the surface shader
    for (const m of [this.material, this.otherMat]) {
      m.onBeforeCompile = (sh) => {
        sh.uniforms.uEdge = this.edgeK;
        sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vWp;')
          .replace('#include <project_vertex>', '#include <project_vertex>\nvWp = (modelMatrix * vec4(transformed, 1.0)).xyz;');
        sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec3 vWp;\nuniform float uEdge;')
          .replace('#include <dithering_fragment>', `#include <dithering_fragment>
          if (uEdge > 0.0) {
            vec3 fn = abs(normalize(cross(dFdx(vWp), dFdy(vWp))));
            vec3 f = abs(fract(vWp + 0.5) - 0.5);
            float e = 1.0;
            if (fn.x < 0.5) e = min(e, f.x);
            if (fn.y < 0.5) e = min(e, f.y);
            if (fn.z < 0.5) e = min(e, f.z);
            float w = max(fwidth(e), 1e-4);
            float line = 1.0 - smoothstep(0.035, 0.035 + w * 1.5, e);
            gl_FragColor.rgb *= 1.0 - line * 0.45 * uEdge;
          }`);
      };
    }
    // soft light from the camera, so the side you look at (even the bottom) never goes black
    this.headlight.intensity = 0.55;
    this.scene.add(this.headlight, this.headlight.target);

    this.scene.add(this.grid);
    this.scene.add(this.refs);
    this.onion = new THREE.Mesh(new THREE.BufferGeometry(), this.onionMat);
    this.onion.renderOrder = 3;
    this.onion.frustumCulled = false;
    this.scene.add(this.onion);

    const boxGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1));
    this.boundsBox = new THREE.LineSegments(
      boxGeo,
      new THREE.LineBasicMaterial({ color: 0x7aa2ff, transparent: true, opacity: 0.45 }),
    );
    this.scene.add(this.boundsBox);

    this.cursor = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(1.02, 1.02, 1.02)),
      new THREE.LineBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true }),
    );
    this.cursor.renderOrder = 10;
    this.cursor.visible = false;
    this.scene.add(this.cursor);

    this.ghost = new THREE.Mesh(new THREE.BufferGeometry(), this.ghostMat);
    this.ghost.renderOrder = 5;
    this.ghost.frustumCulled = false;
    this.scene.add(this.ghost);
    this.selMesh = new THREE.Mesh(new THREE.BufferGeometry(), this.selMat);
    this.selMesh.renderOrder = 4;
    this.selMesh.frustumCulled = false;
    this.scene.add(this.selMesh);
    this.selEdges = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0x9fd0ff, transparent: true, opacity: 0.9 }));
    this.selEdges.frustumCulled = false;
    this.scene.add(this.selEdges);

    const pgeo = new THREE.BoxGeometry(1, 1, 1);
    pgeo.translate(0.5, 0.5, 0.5);
    this.previewBox = new THREE.Mesh(
      pgeo,
      new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.35, depthWrite: false }),
    );
    this.previewBox.renderOrder = 6;
    this.previewBox.visible = false;
    this.scene.add(this.previewBox);
    this.previewEdges = new THREE.LineSegments(
      new THREE.EdgesGeometry(pgeo),
      new THREE.LineBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true, opacity: 0.9 }),
    );
    this.previewEdges.renderOrder = 11;
    this.previewEdges.visible = false;
    this.scene.add(this.previewEdges);
    this.scene.add(this.hlGroup);

    for (let a = 0; a < 3; a++) {
      const m = new THREE.Mesh(
        new THREE.PlaneGeometry(1, 1),
        new THREE.MeshBasicMaterial({
          color: [0xff5566, 0x66dd77, 0x5599ff][a],
          transparent: true,
          opacity: 0.12,
          side: THREE.DoubleSide,
          depthWrite: false,
        }),
      );
      m.visible = false;
      this.mirrorPlanes.push(m);
      this.scene.add(m);
    }

    this.updatePalette();
    this.rebuildGrid();
    this.resize();
    new ResizeObserver(() => this.resize()).observe(canvas.parentElement!);
    const loop = () => {
      requestAnimationFrame(loop);
      this.frame();
    };
    loop();
  }

  requestRender() {
    this.needsRender = true;
  }

  resize() {
    const p = this.canvas.parentElement!;
    const w = p.clientWidth, h = p.clientHeight;
    this.renderer.setSize(w, h, false);
    this.cam.setAspect(w / Math.max(1, h));
    this.requestRender();
  }

  /** Mark which colours are glass so they draw see-through. Returns true if anything changed. */
  updateGlass(): boolean {
    const flags = new Uint8Array(256);
    let any = false;
    if (this.seeThroughGlass) this.doc.materials.forEach((m, i) => { if (i > 0 && m.type === 'glass') { flags[i] = 1; any = true; } });
    const prev = this.glassOnly;
    const same = prev ? any && prev.every((v, i) => v === flags[i]) : !any;
    if (same) return false;
    this.glassOnly = any ? flags : null;
    if (any) {
      this.opaqueRemap = new Uint8Array(256);
      for (let i = 0; i < 256; i++) this.opaqueRemap[i] = flags[i] ? 0 : i;
    } else this.opaqueRemap = null;
    return true;
  }

  updatePalette() {
    const c = new THREE.Color();
    for (let i = 0; i < 256; i++) {
      c.setHex(this.doc.palette.get(i), THREE.SRGBColorSpace);
      this.linearPalette[i * 3] = c.r;
      this.linearPalette[i * 3 + 1] = c.g;
      this.linearPalette[i * 3 + 2] = c.b;
    }
  }

  /** Rebuild meshes for chunks that changed, for every object. */
  syncMeshes() {
    let changed = false;
    this.doc.syncInstances();
    const objs = this.doc.objects;
    const act = this.doc.activeObject;
    const live = new Set(objs.map((o) => o.id));
    // objects that were removed
    for (const [id, m] of this.objMeshes) if (!live.has(id)) { this.dropMeshes(m); this.objMeshes.delete(id); changed = true; }
    // active object changed: everything restyles
    if (act && act.id !== this.activeId) { this.activeId = act.id; for (const o of objs) o.grid.markAllDirty(); }
    for (const o of objs) {
      let meshes = this.objMeshes.get(o.id);
      if (!meshes) { meshes = new Map(); this.objMeshes.set(o.id, meshes); o.grid.markAllDirty(); }
      const shown = this.doc.isShown(o);
      if (this.objVisible.get(o.id) !== shown) { this.objVisible.set(o.id, shown); o.grid.markAllDirty(); }
      if (this.objGrid.get(o.id) !== o.grid) { this.objGrid.set(o.id, o.grid); this.dropMeshes(meshes); o.grid.markAllDirty(); }
      const grid = o.grid;
      const off = this.objOffset.get(o.id);
      if (grid.dirty.size === 0) continue;
      changed = true;
      const mat = o === act || objs.length === 1 ? this.material : this.otherMat;
      for (const key of grid.dirty) {
        for (const old of meshes.get(key) ?? []) { old.geometry.dispose(); this.scene.remove(old); }
        meshes.delete(key);
        const c = grid.chunks.get(key);
        if (!c || !shown) continue;
        const list: THREE.Mesh[] = [];
        const a = buildChunkArrays(grid, c, this.linearPalette, this.opaqueRemap ? { remap: this.opaqueRemap } : undefined);
        if (a.indices.length) list.push(new THREE.Mesh(arraysToGeometry(a), mat));
        if (this.glassOnly) {
          const g = buildChunkArrays(grid, c, this.linearPalette, { only: this.glassOnly }, false);
          if (g.indices.length) { const m = new THREE.Mesh(arraysToGeometry(g), this.glassMat); m.renderOrder = 1; list.push(m); }
        }
        if (!list.length) continue;
        for (const m of list) { if (off) m.position.set(off[0], off[1], off[2]); m.castShadow = m.receiveShadow = this.shadowOn; this.scene.add(m); }
        meshes.set(key, list);
      }
      grid.dirty.clear();
    }
    if (changed) this.requestRender();
  }
  setEdges(on: boolean) { this.edgeK.value = on ? 1 : 0; this.requestRender(); }
  get edges() { return this.edgeK.value > 0; }
  setWire(on: boolean) { this.material.wireframe = this.otherMat.wireframe = on; this.requestRender(); }
  get wire() { return this.material.wireframe; }
  get shadows() { return this.shadowOn; }
  /** Cast shadows from the main light (fits the light to the model). */
  setShadows(on: boolean) {
    this.shadowOn = on;
    this.renderer.shadowMap.enabled = on;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.sun.castShadow = on;
    if (!this.shadowPlane) {
      this.shadowPlane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), new THREE.ShadowMaterial({ opacity: 0.3 }));
      this.shadowPlane.receiveShadow = true;
      this.scene.add(this.shadowPlane);
    }
    this.shadowPlane.visible = on;
    this.fitShadow();
    for (const m of this.objMeshes.values()) for (const list of m.values()) for (const x of list) { x.castShadow = x.receiveShadow = on; }
    this.material.needsUpdate = this.otherMat.needsUpdate = true;
    this.requestRender();
  }
  fitShadow() {
    if (!this.shadowOn) return;
    const b = this.doc.merged().bounds();
    const c = b ? new THREE.Vector3((b.min[0] + b.max[0] + 1) / 2, (b.min[1] + b.max[1] + 1) / 2, (b.min[2] + b.max[2] + 1) / 2) : new THREE.Vector3();
    const r = b ? Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]) + 4 : 16;
    const sc = this.sun.shadow.camera;
    sc.left = sc.bottom = -r; sc.right = sc.top = r; sc.near = 0.1; sc.far = r * 6;
    sc.updateProjectionMatrix();
    this.sun.target.position.copy(c);
    this.sun.position.copy(c).add(new THREE.Vector3(0.35, 1, 0.55).normalize().multiplyScalar(r * 3));
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.bias = -0.0005;
    this.sun.shadow.normalBias = 0.02;
    if (this.shadowPlane) {
      this.shadowPlane.scale.set(r * 4, 1, r * 4);
      this.shadowPlane.position.set(c.x, (b ? b.min[1] : this.groundY) - 0.002, c.z);
    }
  }
  /** Shift objects' meshes while they're dragged (null clears). */
  setObjectOffset(ids: number[] | null, d?: Vec3) {
    for (const [id] of this.objOffset) this.objOffset.set(id, [0, 0, 0]);
    if (ids && d) for (const id of ids) this.objOffset.set(id, d);
    for (const [id, m] of this.objMeshes) {
      const o = this.objOffset.get(id) ?? [0, 0, 0];
      for (const list of m.values()) for (const x of list) x.position.set(o[0], o[1], o[2]);
    }
    if (!ids) this.objOffset.clear();
    this.updateObjectHighlight();
    this.requestRender();
  }

  /** Faint copy of another animation frame (null hides it). */
  setOnion(g: VoxelGrid | null) {
    this.onion.geometry.dispose();
    this.onion.geometry = g && g.count ? arraysToGeometry(buildGridArrays(g, this.linearPalette, false)) : new THREE.BufferGeometry();
    this.requestRender();
  }

  // ---------------- reference images ----------------
  /** Show an image on a plane: front (XY), side (ZY) or top (XZ), `width` voxels wide, bottom-left at `at`. */
  addReference(img: ImageBitmap | HTMLCanvasElement, plane: 'front' | 'side' | 'top', width: number, at: Vec3, opacity: number): THREE.Mesh {
    const tex = new THREE.Texture(img as HTMLCanvasElement);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.magFilter = THREE.NearestFilter;
    tex.needsUpdate = true;
    const h = width * (img.height / img.width);
    const geo = new THREE.PlaneGeometry(width, h);
    geo.translate(width / 2, h / 2, 0);
    const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity, side: THREE.DoubleSide, depthWrite: false }));
    m.renderOrder = 2;
    this.placeReference(m, plane, at);
    this.refs.add(m);
    this.requestRender();
    return m;
  }
  placeReference(m: THREE.Mesh, plane: 'front' | 'side' | 'top', at: Vec3) {
    m.rotation.set(0, 0, 0);
    if (plane === 'side') m.rotation.y = -Math.PI / 2;
    if (plane === 'top') m.rotation.x = -Math.PI / 2;
    m.position.set(at[0], at[1], at[2]);
    this.requestRender();
  }
  removeReference(m: THREE.Mesh) {
    this.refs.remove(m);
    m.geometry.dispose();
    (m.material as THREE.MeshBasicMaterial).map?.dispose();
    (m.material as THREE.Material).dispose();
    this.requestRender();
  }

  private dropMeshes(m: Map<string, THREE.Mesh[]>) {
    for (const list of m.values()) for (const x of list) { x.geometry.dispose(); this.scene.remove(x); }
    m.clear();
  }

  /** Ground grid sized around the model. */
  rebuildGrid() {
    this.grid.clear();
    if (!this.showGrid) { this.requestRender(); return; }
    const b = this.doc.bounds.box();
    const pad = 8;
    let x0 = -16, x1 = 16, z0 = -16, z1 = 16;
    if (b) {
      x0 = Math.min(x0, b.min[0] - pad); x1 = Math.max(x1, b.max[0] + 1 + pad);
      z0 = Math.min(z0, b.min[2] - pad); z1 = Math.max(z1, b.max[2] + 1 + pad);
    }
    // snap to multiples of 8 so the grid doesn't jitter while editing
    x0 = Math.floor(x0 / 8) * 8; z0 = Math.floor(z0 / 8) * 8;
    x1 = Math.ceil(x1 / 8) * 8; z1 = Math.ceil(z1 / 8) * 8;
    const y = this.groundY;
    const minor: number[] = [], major: number[] = [];
    for (let x = x0; x <= x1; x++) (x % 8 === 0 ? major : minor).push(x, y, z0, x, y, z1);
    for (let z = z0; z <= z1; z++) (z % 8 === 0 ? major : minor).push(x0, y, z, x1, y, z);
    const mk = (arr: number[], color: number, opacity: number) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
      return new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color, transparent: true, opacity }));
    };
    this.grid.add(mk(minor, 0x9aa3b5, 0.12));
    this.grid.add(mk(major, 0x9aa3b5, 0.28));
    // axis lines through origin
    this.grid.add(mk([x0, y + 0.001, 0, x1, y + 0.001, 0], 0xff5566, 0.6));
    this.grid.add(mk([0, y + 0.001, z0, 0, y + 0.001, z1], 0x5599ff, 0.6));
    this.requestRender();
  }

  updateBounds() {
    const b = this.doc.bounds.box();
    if (!b) {
      this.boundsBox.visible = false;
    } else {
      this.boundsBox.visible = this.showBounds;
      const sx = b.max[0] - b.min[0] + 1, sy = b.max[1] - b.min[1] + 1, sz = b.max[2] - b.min[2] + 1;
      this.boundsBox.scale.set(sx, sy, sz);
      this.boundsBox.position.set(b.min[0] + sx / 2, b.min[1] + sy / 2, b.min[2] + sz / 2);
      (this.boundsBox.material as THREE.LineBasicMaterial).color.setHex(
        this.doc.bounds.mode === 'manual' ? 0xffb347 : 0x7aa2ff,
      );
    }
    const gy = this.doc.bounds.mode === 'manual' ? this.doc.bounds.min[1] : 0;
    if (gy !== this.groundY) this.groundY = gy;
    this.rebuildGrid();
  }

  setCursor(pos: Vec3 | null, color = 0xffffff) {
    if (!pos) {
      this.cursor.visible = false;
    } else {
      this.cursor.visible = true;
      this.cursor.position.set(pos[0] + 0.5, pos[1] + 0.5, pos[2] + 0.5);
      (this.cursor.material as THREE.LineBasicMaterial).color.setHex(color);
    }
    this.requestRender();
  }

  /** Highlight these objects (ids) with a blue box; empty clears. */
  setObjectHighlight(ids: number[]) { this.hlIds = ids; this.updateObjectHighlight(); }
  updateObjectHighlight() {
    for (const c of [...this.hlGroup.children]) { this.hlGroup.remove(c); if (c instanceof THREE.LineSegments) c.geometry.dispose(); }
    for (const id of this.hlIds) {
      const o = this.doc.objects.find((x) => x.id === id);
      const b = o && this.doc.isShown(o) ? o.grid.bounds() : null;
      if (!b) continue;
      const off = this.objOffset.get(id) ?? [0, 0, 0];
      const pos = new THREE.Vector3(b.min[0] + off[0] - 0.02, b.min[1] + off[1] - 0.02, b.min[2] + off[2] - 0.02);
      const size = new THREE.Vector3(b.max[0] - b.min[0] + 1.04, b.max[1] - b.min[1] + 1.04, b.max[2] - b.min[2] + 1.04);
      const fill = new THREE.Mesh(this.hlGeo, this.hlFill);
      const edge = new THREE.LineSegments(new THREE.EdgesGeometry(this.hlGeo), this.hlLine);
      for (const m of [fill, edge]) { m.position.copy(pos); m.scale.copy(size); this.hlGroup.add(m); }
      fill.renderOrder = 5; edge.renderOrder = 10;
    }
    this.requestRender();
  }

  /** Translucent box preview spanning cells min..max (inclusive). */
  setPreviewBox(min: Vec3 | null, max?: Vec3, color = 0xffffff, edgeColor = 0xffffff, fillOpacity = 0.35) {
    if (!min || !max) {
      this.previewBox.visible = this.previewEdges.visible = false;
    } else {
      const lo = [Math.min(min[0], max[0]), Math.min(min[1], max[1]), Math.min(min[2], max[2])];
      const hi = [Math.max(min[0], max[0]) + 1, Math.max(min[1], max[1]) + 1, Math.max(min[2], max[2]) + 1];
      for (const m of [this.previewBox, this.previewEdges]) {
        m.visible = true;
        m.position.set(lo[0], lo[1], lo[2]);
        m.scale.set(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
      }
      (this.previewBox.material as THREE.MeshBasicMaterial).color.setHex(color);
      (this.previewBox.material as THREE.MeshBasicMaterial).opacity = fillOpacity;
      this.previewBox.visible = fillOpacity > 0;
      (this.previewEdges.material as THREE.LineBasicMaterial).color.setHex(edgeColor);
    }
    this.requestRender();
  }

  /**
   * Translucent preview voxels, meshed like the model. Coordinates are local:
   * call moveGhost() to position them (cheap, for dragging a paste around).
   */
  setGhost(voxels: GhostVoxel[], opacity = 0.6) {
    this.ghost.geometry.dispose();
    this.ghost.position.set(0, 0, 0);
    if (voxels.length === 0) {
      this.ghost.geometry = new THREE.BufferGeometry();
      this.requestRender();
      return;
    }
    const g = new VoxelGrid();
    const colorIdx = new Map<number, number>();
    const lin = new Float32Array(256 * 3);
    const c = new THREE.Color();
    for (const v of voxels) {
      let i = colorIdx.get(v.color);
      if (i === undefined) {
        i = colorIdx.size < 255 ? colorIdx.size + 1 : 255;
        colorIdx.set(v.color, i);
        c.setHex(v.color, THREE.SRGBColorSpace);
        lin[i * 3] = c.r; lin[i * 3 + 1] = c.g; lin[i * 3 + 2] = c.b;
      }
      g.set(v.x, v.y, v.z, i);
    }
    this.ghost.geometry = arraysToGeometry(buildGridArrays(g, lin, true));
    this.ghostMat.opacity = opacity;
    this.requestRender();
  }

  moveGhost(offset: Vec3) {
    this.ghost.position.set(offset[0], offset[1], offset[2]);
    this.requestRender();
  }

  updateSelection() {
    const coords = this.doc.selectedCoords();
    this.selMesh.geometry.dispose();
    this.selEdges.geometry.dispose();
    const g = new VoxelGrid();
    for (const [x, y, z] of coords) g.set(x, y, z, 1);
    const lin = new Float32Array(256 * 3).fill(1);
    const a = buildGridArrays(g, lin, false);
    this.selMesh.geometry = arraysToGeometry(a);
    // outline every merged face so the selection reads clearly
    const lines: number[] = [];
    meshAllQuads(g, (q) => {
      for (let k = 0; k < 4; k++) {
        const p = q.v[k], n = q.v[(k + 1) % 4];
        const o = 0.004 * q.sign;
        const off = [0, 0, 0]; off[q.axis] = o;
        lines.push(p[0] + off[0], p[1] + off[1], p[2] + off[2], n[0] + off[0], n[1] + off[1], n[2] + off[2]);
      }
    });
    const lg = new THREE.BufferGeometry();
    lg.setAttribute('position', new THREE.Float32BufferAttribute(lines, 3));
    this.selEdges.geometry = lg;
    this.requestRender();
  }

  /** pivot: mirror plane position per axis; enabled per axis. */
  setMirror(enabled: [boolean, boolean, boolean], pivot: Vec3) {
    const b = this.doc.bounds.box();
    const size = b ? Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]) + 12 : 40;
    const c = b
      ? [(b.min[0] + b.max[0] + 1) / 2, (b.min[1] + b.max[1] + 1) / 2, (b.min[2] + b.max[2] + 1) / 2]
      : [0, size / 4, 0];
    for (let a = 0; a < 3; a++) {
      const p = this.mirrorPlanes[a];
      p.visible = enabled[a];
      p.scale.set(size, size, 1);
      p.position.set(c[0], c[1], c[2]);
      p.position.setComponent(a, pivot[a]);
      p.rotation.set(0, 0, 0);
      if (a === 0) p.rotation.y = Math.PI / 2;
      if (a === 1) p.rotation.x = Math.PI / 2;
    }
    this.requestRender();
  }

  renderNow() {
    this.syncMeshes();
    this.cam.update();
    this.needsRender = false;
    this.aimHeadlight();
    this.renderer.render(this.scene, this.cam.camera);
  }

  /** stop drawing (e.g. while the render view is showing) */
  paused = false;

  private frame() {
    if (this.paused) { if (this.cam.update()) this.onCameraChange(); return; }
    this.syncMeshes();
    if (this.cam.update()) { this.needsRender = true; this.onCameraChange(); }
    if (!this.needsRender) return;
    this.needsRender = false;
    this.aimHeadlight();
    this.renderer.render(this.scene, this.cam.camera);
  }

  // ---------------- picking ----------------

  ray(clientX: number, clientY: number) {
    const r = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.cam.camera);
    return this.raycaster.ray.clone();
  }

  /** Voxel-accurate ray cast (DDA). Falls back to the ground plane. */
  pick(clientX: number, clientY: number, groundFallback = true): Hit | null {
    const ray = this.ray(clientX, clientY);
    const hit = this.castRay(ray);
    if (hit) return hit;
    if (!groundFallback) return null;
    return this.pickGround(ray);
  }

  pickGround(ray: THREE.Ray): Hit | null {
    const gy = this.groundY;
    if (Math.abs(ray.direction.y) < 1e-6) return null;
    const t = (gy - ray.origin.y) / ray.direction.y;
    if (t <= 0) return null;
    const p = ray.origin.clone().addScaledVector(ray.direction, t);
    const x = Math.floor(p.x), z = Math.floor(p.z);
    const up = ray.direction.y < 0;
    return {
      pos: [x, up ? gy - 1 : gy, z],
      normal: [0, up ? 1 : -1, 0],
      voxel: 0,
      place: [x, up ? gy : gy - 1, z],
    };
  }

  /** The shown, unlocked object under the mouse (index), nearest first. */
  pickObject(clientX: number, clientY: number): number {
    const ray = this.ray(clientX, clientY);
    let best = -1, bestD = Infinity;
    this.doc.objects.forEach((o, i) => {
      if (!this.doc.isShown(o) || this.doc.isLocked(o)) return;
      const h = this.castRay(ray, o.grid);
      if (!h) return;
      const d = ray.origin.distanceToSquared(new THREE.Vector3(h.pos[0] + 0.5, h.pos[1] + 0.5, h.pos[2] + 0.5));
      if (d < bestD) { bestD = d; best = i; }
    });
    return best;
  }

  castRay(ray: THREE.Ray, grid: VoxelGrid = this.doc.grid): Hit | null {
    const b = grid.bounds();
    if (!b) return null;
    const box = new THREE.Box3(
      new THREE.Vector3(b.min[0], b.min[1], b.min[2]),
      new THREE.Vector3(b.max[0] + 1, b.max[1] + 1, b.max[2] + 1),
    );
    let tStart = 0;
    if (!box.containsPoint(ray.origin)) {
      const p = ray.intersectBox(box, new THREE.Vector3());
      if (!p) return null;
      tStart = p.distanceTo(ray.origin);
    }
    const o = ray.origin.clone().addScaledVector(ray.direction, tStart + 1e-4);
    const d = ray.direction;
    let x = Math.floor(o.x), y = Math.floor(o.y), z = Math.floor(o.z);
    const sx = d.x > 0 ? 1 : -1, sy = d.y > 0 ? 1 : -1, sz = d.z > 0 ? 1 : -1;
    const tdx = Math.abs(1 / d.x), tdy = Math.abs(1 / d.y), tdz = Math.abs(1 / d.z);
    let tmx = (d.x > 0 ? x + 1 - o.x : o.x - x) * tdx;
    let tmy = (d.y > 0 ? y + 1 - o.y : o.y - y) * tdy;
    let tmz = (d.z > 0 ? z + 1 - o.z : o.z - z) * tdz;
    let normal: Vec3 = [0, 0, 0];
    // initial normal: which face of the box we entered through
    if (tStart > 0) {
      const ex = Math.abs(o.x - box.min.x) < 1e-3 || Math.abs(o.x - box.max.x) < 1e-3;
      const ey = Math.abs(o.y - box.min.y) < 1e-3 || Math.abs(o.y - box.max.y) < 1e-3;
      if (ex) normal = [-sx, 0, 0];
      else if (ey) normal = [0, -sy, 0];
      else normal = [0, 0, -sz];
    }
    const maxSteps = (b.max[0] - b.min[0] + b.max[1] - b.min[1] + b.max[2] - b.min[2]) + 8;
    for (let i = 0; i < maxSteps; i++) {
      if (x < b.min[0] - 1 || x > b.max[0] + 1 || y < b.min[1] - 1 || y > b.max[1] + 1 || z < b.min[2] - 1 || z > b.max[2] + 1) break;
      const v = grid.get(x, y, z);
      if (v) {
        return { pos: [x, y, z], normal, voxel: v, place: [x + normal[0], y + normal[1], z + normal[2]] };
      }
      if (tmx < tmy && tmx < tmz) { x += sx; tmx += tdx; normal = [-sx, 0, 0]; }
      else if (tmy < tmz) { y += sy; tmy += tdy; normal = [0, -sy, 0]; }
      else { z += sz; tmz += tdz; normal = [0, 0, -sz]; }
    }
    return null;
  }

  /** Intersect the mouse ray with the plane `axis = value` (world units). */
  rayPlane(clientX: number, clientY: number, axis: number, value: number): THREE.Vector3 | null {
    const ray = this.ray(clientX, clientY);
    const dn = ray.direction.getComponent(axis);
    if (Math.abs(dn) < 1e-6) return null;
    const t = (value - ray.origin.getComponent(axis)) / dn;
    if (t <= 0) return null;
    return ray.origin.clone().addScaledVector(ray.direction, t);
  }

  /**
   * Distance along `axis` from point `origin` to the point on that axis line
   * closest to the mouse ray (used for dragging heights).
   */
  rayAxisParam(clientX: number, clientY: number, origin: THREE.Vector3, axis: number): number {
    const ray = this.ray(clientX, clientY);
    const u = new THREE.Vector3().setComponent(axis, 1);
    const w0 = origin.clone().sub(ray.origin);
    const a = 1, b = u.dot(ray.direction), c = ray.direction.dot(ray.direction);
    const d = u.dot(w0), e = ray.direction.dot(w0);
    const den = a * c - b * b;
    if (Math.abs(den) < 1e-6) return 0;
    return (b * e - c * d) / den;
  }

  /** Project a world point to client coordinates. */
  project(x: number, y: number, z: number, out: { x: number; y: number }, rect: DOMRect) {
    const v = new THREE.Vector3(x, y, z).project(this.cam.camera);
    out.x = rect.left + ((v.x + 1) / 2) * rect.width;
    out.y = rect.top + ((1 - v.y) / 2) * rect.height;
    return v.z < 1;
  }

  frameBox(b: Box | null) {
    if (!b) {
      this.cam.frame(new THREE.Vector3(0, 4, 0), 16);
      return;
    }
    const c = new THREE.Vector3((b.min[0] + b.max[0] + 1) / 2, (b.min[1] + b.max[1] + 1) / 2, (b.min[2] + b.max[2] + 1) / 2);
    const r = Math.hypot(b.max[0] - b.min[0] + 1, b.max[1] - b.min[1] + 1, b.max[2] - b.min[2] + 1) / 2;
    this.cam.frame(c, Math.max(r, 4));
  }

  private exportRenderer: THREE.WebGLRenderer | null = null;
  /** Render the scene off screen at w×h (transparent background by default) as PNG bytes. */
  renderImage(w: number, h: number, transparent = true): Uint8Array {
    this.syncMeshes();
    if (!this.exportRenderer) this.exportRenderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, preserveDrawingBuffer: true });
    const r = this.exportRenderer;
    r.setPixelRatio(1);
    r.setSize(w, h, false);
    r.setClearColor(0x000000, 0);
    const bg = this.scene.background;
    if (transparent) this.scene.background = null;
    const p = this.canvas.parentElement!;
    this.cam.setAspect(w / h);
    this.cam.update();
    r.render(this.scene, this.cam.camera);
    this.scene.background = bg;
    this.cam.setAspect(p.clientWidth / Math.max(1, p.clientHeight));
    this.cam.update();
    this.requestRender();
    const url = r.domElement.toDataURL('image/png');
    return Uint8Array.from(atob(url.split(',')[1]), (c) => c.charCodeAt(0));
  }

  screenshot(): string {
    this.renderer.render(this.scene, this.cam.camera);
    return this.canvas.toDataURL('image/png');
  }

  setSelectionVisible(v: boolean) {
    this.selMesh.visible = this.selEdges.visible = v;
    this.requestRender();
  }

  /** Temporarily hide helpers (grid, cursor, bounds) e.g. for clean renders. */
  setHelpersVisible(v: boolean) {
    this.grid.visible = v;
    this.boundsBox.visible = v && !!this.doc.bounds.box();
    this.cursor.visible = v && this.cursor.visible;
    this.requestRender();
  }
}

function arraysToGeometry(a: MeshArrays) {
  const g = new THREE.BufferGeometry();
  if (!a.indices.length) return g;
  g.setAttribute('position', new THREE.BufferAttribute(a.positions, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(a.normals, 3));
  g.setAttribute('color', new THREE.BufferAttribute(a.colors, 3));
  g.setIndex(new THREE.BufferAttribute(a.indices, 1));
  g.computeBoundingSphere();
  return g;
}
