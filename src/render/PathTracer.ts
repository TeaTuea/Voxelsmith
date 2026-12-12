import * as THREE from 'three';
import type { Material, RenderSettings } from '../core/Materials';
import type { Palette } from '../core/Palette';
import type { VoxelGrid } from '../core/VoxelGrid';

/**
 * Progressive GPU path tracer for voxels (WebGL2). The model is uploaded as a
 * 3D texture of palette indices and rays walk it cell by cell. Every frame adds
 * one sample per pixel to a float accumulation buffer.
 */

const VERT = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() { vUv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }`;

const TRACE = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler3D;
in vec2 vUv;
out vec4 outColor;

uniform usampler3D uVox;
uniform sampler2D uPal;   // 256x1 linear rgb
uniform sampler2D uMat;   // 256x1 (type, rough, ior, emit)
uniform sampler2D uPrev;
uniform ivec3 uMin;
uniform ivec3 uDims;
uniform bool uHasVox;
uniform mat4 uInvVP;
uniform vec2 uRes;
uniform int uFrame;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunCos;
uniform vec3 uSkyTop;
uniform vec3 uSkyBottom;
uniform bool uGround;
uniform float uGroundY;
uniform vec3 uGroundColor;
uniform int uBounces;
uniform int uBg;          // 0 sky, 1 colour, 2 transparent
uniform vec3 uBgColor;

uint seed;
uint pcg(uint v) { uint s = v * 747796405u + 2891336453u; uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u; return (w >> 22u) ^ w; }
float rnd() { seed = pcg(seed); return float(seed) / 4294967296.0; }

vec3 cosineDir(vec3 n) {
  float a = 6.2831853 * rnd(), r = sqrt(rnd());
  vec3 t = normalize(abs(n.y) < 0.99 ? cross(n, vec3(0, 1, 0)) : cross(n, vec3(1, 0, 0)));
  vec3 b = cross(n, t);
  return normalize(t * cos(a) * r + b * sin(a) * r + n * sqrt(1.0 - r * r));
}
vec3 sphereDir() {
  float z = rnd() * 2.0 - 1.0, a = 6.2831853 * rnd(), r = sqrt(1.0 - z * z);
  return vec3(r * cos(a), r * sin(a), z);
}
vec3 coneDir(vec3 d, float cosMax) {
  float c = mix(cosMax, 1.0, rnd()), s = sqrt(1.0 - c * c), a = 6.2831853 * rnd();
  vec3 t = normalize(abs(d.y) < 0.99 ? cross(d, vec3(0, 1, 0)) : cross(d, vec3(1, 0, 0)));
  vec3 b = cross(d, t);
  return normalize(t * cos(a) * s + b * sin(a) * s + d * c);
}

vec3 sky(vec3 d) { return mix(uSkyBottom, uSkyTop, smoothstep(-0.1, 0.8, d.y)); }
vec4 matOf(uint v) { return texelFetch(uMat, ivec2(int(v), 0), 0); }

// Walk the grid from ro along rd. Stops at the first cell whose value != inside.
// shadow: glass cells are passed through and tint 'trans'.
bool trace(vec3 ro, vec3 rd, uint inside, bool shadow, out float tHit, out uint val, out vec3 nrm, inout vec3 trans) {
  if (!uHasVox) return false;
  vec3 d = rd;
  d.x = abs(d.x) < 1e-7 ? 1e-7 : d.x;
  d.y = abs(d.y) < 1e-7 ? 1e-7 : d.y;
  d.z = abs(d.z) < 1e-7 ? 1e-7 : d.z;
  vec3 inv = 1.0 / d;
  vec3 bmin = vec3(uMin), bmax = vec3(uMin + uDims);
  vec3 t0 = (bmin - ro) * inv, t1 = (bmax - ro) * inv;
  vec3 tmn = min(t0, t1), tmx = max(t0, t1);
  float tn = max(max(tmn.x, tmn.y), tmn.z), tf = min(min(tmx.x, tmx.y), tmx.z);
  if (tf < max(tn, 0.0)) return false;
  float t = max(tn, 0.0);
  vec3 p = ro + d * (t + 1e-4);
  ivec3 c = clamp(ivec3(floor(p)), uMin, uMin + uDims - 1);
  ivec3 st = ivec3(sign(d));
  vec3 tDelta = abs(inv);
  vec3 tMax = (vec3(c) + max(vec3(st), 0.0) - ro) * inv;
  vec3 n = tn > 0.0 ? -vec3(st) * vec3(equal(tmn, vec3(tn))) : vec3(0.0);
  int maxSteps = uDims.x + uDims.y + uDims.z + 3;
  for (int i = 0; i < 4096; i++) {
    if (i >= maxSteps) break;
    ivec3 l = c - uMin;
    if (any(lessThan(l, ivec3(0))) || any(greaterThanEqual(l, uDims))) break;
    uint v = texelFetch(uVox, l, 0).r;
    if (v != inside) {
      bool pass = false;
      if (shadow && v != 0u) {
        vec4 m = matOf(v);
        if (m.x > 1.5 && m.x < 2.5) { trans *= mix(vec3(1.0), texelFetch(uPal, ivec2(int(v), 0), 0).rgb, 0.3) * 0.96; pass = true; }
      }
      if (!pass) { tHit = t; val = v; nrm = n; return true; }
    }
    if (tMax.x < tMax.y && tMax.x < tMax.z) { t = tMax.x; c.x += st.x; tMax.x += tDelta.x; n = vec3(-float(st.x), 0, 0); }
    else if (tMax.y < tMax.z) { t = tMax.y; c.y += st.y; tMax.y += tDelta.y; n = vec3(0, -float(st.y), 0); }
    else { t = tMax.z; c.z += st.z; tMax.z += tDelta.z; n = vec3(0, 0, -float(st.z)); }
  }
  return false;
}

// sun visibility from p (voxels and nothing else block it)
vec3 sunLight(vec3 p, vec3 n) {
  vec3 l = coneDir(uSunDir, uSunCos);
  float ndl = dot(n, l);
  if (ndl <= 0.0) return vec3(0.0);
  float th; uint v; vec3 nn; vec3 trans = vec3(1.0);
  if (trace(p + n * 1e-3, l, 0u, true, th, v, nn, trans)) return vec3(0.0);
  return uSunColor * ndl * trans;
}

void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  seed = pcg(uint(px.x) * 1973u + uint(px.y) * 9277u + uint(uFrame) * 26699u) | 1u;
  vec2 jitter = vec2(rnd(), rnd()) - 0.5;
  vec2 ndc = ((gl_FragCoord.xy + jitter) / uRes) * 2.0 - 1.0;
  vec4 a = uInvVP * vec4(ndc, -1.0, 1.0);
  vec4 b = uInvVP * vec4(ndc, 1.0, 1.0);
  vec3 ro = a.xyz / a.w;
  vec3 rd = normalize(b.xyz / b.w - ro);

  vec3 L = vec3(0.0), T = vec3(1.0);
  float alpha = 1.0;
  uint inside = 0u;
  int bounce = 0;     // diffuse/metal bounces (limited by the setting)
  for (int it = 0; it < 32; it++) {
    if (bounce > uBounces) break;
    float tv = 1e30; uint v = 0u; vec3 n = vec3(0.0); vec3 dummy = vec3(1.0);
    bool hitV = trace(ro, rd, inside, false, tv, v, n, dummy);
    float tg = 1e30;
    if (uGround && inside == 0u && rd.y < 0.0 && ro.y > uGroundY) tg = (uGroundY - ro.y) / rd.y;
    if (!hitV && tg >= 1e29) {
      if (it == 0 && uBg != 0) { if (uBg == 1) L += T * uBgColor; else alpha = 0.0; }
      else L += T * sky(rd);
      break;
    }
    vec3 albedo; vec4 m; vec3 p;
    if (hitV && tv < tg) {
      p = ro + rd * tv;
      if (v == 0u) { // left glass into empty space
        m = vec4(2.0, 0.0, 1.5, 0.0); albedo = vec3(1.0);
      } else {
        albedo = texelFetch(uPal, ivec2(int(v), 0), 0).rgb;
        m = matOf(v);
      }
    } else {
      p = ro + rd * tg; n = vec3(0, 1, 0); albedo = uGroundColor; m = vec4(0.0, 1.0, 1.5, 0.0);
    }
    int type = int(m.x + 0.5);
    if (type == 3) { L += T * albedo * m.w; break; }
    if (type == 0) {
      L += T * albedo * sunLight(p, n);
      rd = cosineDir(n);
      ro = p + n * 1e-3;
      T *= albedo;
      bounce++;
    } else if (type == 1) {
      vec3 r = reflect(rd, n);
      rd = normalize(r + m.y * m.y * sphereDir());
      if (dot(rd, n) <= 0.0) rd = r;
      ro = p + n * 1e-3;
      T *= albedo;
      // a little direct sun on rough metal
      L += T * sunLight(p, n) * (0.15 + 0.6 * m.y);
      bounce++;
    } else {
      // glass: n points out of the cell we entered/left
      bool entering = inside == 0u;
      vec3 nn = n;
      float eta = entering ? 1.0 / m.z : m.z;
      float cosi = clamp(-dot(rd, nn), 0.0, 1.0);
      float r0 = (1.0 - m.z) / (1.0 + m.z); r0 *= r0;
      float fres = r0 + (1.0 - r0) * pow(1.0 - cosi, 5.0);
      vec3 refr = refract(rd, nn, eta);
      if (dot(refr, refr) < 1e-6 || rnd() < fres) {
        rd = reflect(rd, nn);
        ro = p + nn * 1e-3;
      } else {
        rd = normalize(refr + m.y * m.y * 0.5 * sphereDir());
        ro = p - nn * 1e-3;
        inside = entering ? v : 0u;
        if (entering) T *= albedo;
      }
    }
    if (it > 3) {
      float q = clamp(max(T.r, max(T.g, T.b)), 0.05, 0.95);
      if (rnd() > q) break;
      T /= q;
    }
  }
  L = min(L, vec3(40.0)); // tame fireflies
  vec4 prev = uFrame == 0 ? vec4(0.0) : texelFetch(uPrev, px, 0);
  outColor = prev + vec4(L, alpha);
}`;

const SHOW = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uAcc;
uniform float uInvN;
uniform float uExposure;
vec3 aces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
void main() {
  vec4 s = texture(uAcc, vUv) * uInvN;
  vec3 c = aces(s.rgb * uExposure);
  c = mix(12.92 * c, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
  outColor = vec4(c * s.a, s.a);
}`;

export class PathTracer {
  canvas: HTMLCanvasElement;
  gl: WebGL2RenderingContext;
  private trace: WebGLProgram;
  private show: WebGLProgram;
  private quad: WebGLVertexArrayObject;
  private targets: { tex: WebGLTexture; fb: WebGLFramebuffer }[] = [];
  private vox: WebGLTexture;
  private pal: WebGLTexture;
  private mat: WebGLTexture;
  private min = [0, 0, 0];
  private dims = [1, 1, 1];
  private hasVox = false;
  private w = 0;
  private h = 0;
  frame = 0;
  active = false;
  settings!: RenderSettings;
  /** camera to render from; aspect is adapted to the output size */
  camera!: THREE.Camera;
  onProgress: (samples: number) => void = () => {};
  error: string | null = null;

  constructor(parent: HTMLElement) {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'pt-canvas';
    parent.appendChild(this.canvas);
    const gl = this.canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, preserveDrawingBuffer: true, antialias: false });
    if (!gl) throw new Error('WebGL2 is not available');
    if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('Float render targets are not supported on this GPU');
    this.gl = gl;
    this.trace = this.program(TRACE);
    this.show = this.program(SHOW);
    this.quad = gl.createVertexArray()!;
    gl.bindVertexArray(this.quad);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.vox = gl.createTexture()!;
    this.pal = gl.createTexture()!;
    this.mat = gl.createTexture()!;
    const loop = () => { requestAnimationFrame(loop); if (this.active) this.step(); };
    loop();
  }

  private program(frag: string) {
    const gl = this.gl;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'shader error');
      return s;
    };
    const p = gl.createProgram()!;
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VERT));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, frag));
    gl.bindAttribLocation(p, 0, 'aPos');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || 'link error');
    return p;
  }

  /** Upload the voxels (call when the model changes). */
  setVoxels(grid: VoxelGrid) {
    const gl = this.gl;
    const b = grid.bounds();
    this.hasVox = !!b;
    if (!b) { this.reset(); return; }
    const dx = b.max[0] - b.min[0] + 1, dy = b.max[1] - b.min[1] + 1, dz = b.max[2] - b.min[2] + 1;
    const lim = gl.getParameter(gl.MAX_3D_TEXTURE_SIZE) as number;
    if (dx > lim || dy > lim || dz > lim || dx * dy * dz > 512 * 1024 * 1024) {
      this.error = `Model too large to render (${dx}×${dy}×${dz})`;
      this.hasVox = false;
      this.reset();
      return;
    }
    this.error = null;
    const data = new Uint8Array(dx * dy * dz);
    grid.forEach((x, y, z, v) => { data[(x - b.min[0]) + dx * ((y - b.min[1]) + dy * (z - b.min[2]))] = v; });
    gl.bindTexture(gl.TEXTURE_3D, this.vox);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.R8UI, dx, dy, dz, 0, gl.RED_INTEGER, gl.UNSIGNED_BYTE, data);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    this.min = [...b.min];
    this.dims = [dx, dy, dz];
    this.reset();
  }

  setPalette(p: Palette, mats: Material[]) {
    const gl = this.gl;
    const c = new THREE.Color();
    const pal = new Float32Array(256 * 4), mat = new Float32Array(256 * 4);
    const types = { diffuse: 0, metal: 1, glass: 2, emit: 3 };
    for (let i = 0; i < 256; i++) {
      c.setHex(p.get(i), THREE.SRGBColorSpace);
      pal.set([c.r, c.g, c.b, 1], i * 4);
      const m = mats[i];
      mat.set([types[m.type], m.rough, m.ior, m.emit], i * 4);
    }
    for (const [tex, data] of [[this.pal, pal], [this.mat, mat]] as const) {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 256, 1, 0, gl.RGBA, gl.FLOAT, data);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    }
    this.reset();
  }

  reset() {
    this.frame = 0;
  }

  /** Output size in pixels for the current settings and view. */
  outputSize(viewW: number, viewH: number): [number, number] {
    const s = this.settings;
    if (s.width > 0 && s.height > 0) return [s.width, s.height];
    const dpr = window.devicePixelRatio || 1;
    return [Math.max(16, Math.round(viewW * dpr * s.previewScale)), Math.max(16, Math.round(viewH * dpr * s.previewScale))];
  }

  private ensureTargets(w: number, h: number) {
    if (w === this.w && h === this.h && this.targets.length) return;
    const gl = this.gl;
    for (const t of this.targets) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); }
    this.targets = [0, 1].map(() => {
      const tex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      const fb = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      return { tex, fb };
    });
    this.w = w; this.h = h;
    this.canvas.width = w; this.canvas.height = h;
    this.frame = 0;
  }

  private viewProjInverse(aspect: number) {
    const cam = this.camera;
    let proj: THREE.Matrix4;
    if ((cam as THREE.PerspectiveCamera).isPerspectiveCamera) {
      const p = (cam as THREE.PerspectiveCamera).clone();
      p.aspect = aspect;
      p.updateProjectionMatrix();
      proj = p.projectionMatrix;
    } else {
      const o = (cam as THREE.OrthographicCamera).clone();
      const hh = (o.top - o.bottom) / 2, cx = (o.left + o.right) / 2;
      o.left = cx - hh * aspect; o.right = cx + hh * aspect;
      o.updateProjectionMatrix();
      proj = o.projectionMatrix;
    }
    cam.updateMatrixWorld();
    const vp = new THREE.Matrix4().multiplyMatrices(proj, cam.matrixWorldInverse);
    return vp.invert();
  }

  private step() {
    const parent = this.canvas.parentElement!;
    const [w, h] = this.outputSize(parent.clientWidth, parent.clientHeight);
    this.ensureTargets(w, h);
    const s = this.settings;
    if (this.frame >= s.maxSamples) return;
    const gl = this.gl;
    const src = this.targets[this.frame % 2], dst = this.targets[(this.frame + 1) % 2];

    gl.useProgram(this.trace);
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fb);
    gl.viewport(0, 0, w, h);
    const u = (n: string) => gl.getUniformLocation(this.trace, n);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_3D, this.vox); gl.uniform1i(u('uVox'), 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.pal); gl.uniform1i(u('uPal'), 1);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this.mat); gl.uniform1i(u('uMat'), 2);
    gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, src.tex); gl.uniform1i(u('uPrev'), 3);
    gl.uniform3iv(u('uMin'), this.min);
    gl.uniform3iv(u('uDims'), this.dims);
    gl.uniform1i(u('uHasVox'), this.hasVox ? 1 : 0);
    gl.uniformMatrix4fv(u('uInvVP'), false, this.viewProjInverse(w / h).elements);
    gl.uniform2f(u('uRes'), w, h);
    gl.uniform1i(u('uFrame'), this.frame);
    const az = (s.sunAzimuth * Math.PI) / 180, el = (s.sunElevation * Math.PI) / 180;
    gl.uniform3f(u('uSunDir'), Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az));
    gl.uniform3fv(u('uSunColor'), lin(s.sunColor, s.sunIntensity));
    gl.uniform1f(u('uSunCos'), Math.cos((Math.max(0.05, s.sunSoftness) * Math.PI) / 180));
    gl.uniform3fv(u('uSkyTop'), lin(s.skyTop, s.skyIntensity));
    gl.uniform3fv(u('uSkyBottom'), lin(s.skyBottom, s.skyIntensity));
    gl.uniform1i(u('uGround'), s.ground ? 1 : 0);
    gl.uniform1f(u('uGroundY'), this.hasVox ? this.min[1] : 0);
    gl.uniform3fv(u('uGroundColor'), lin(s.groundColor, 1));
    gl.uniform1i(u('uBounces'), s.bounces);
    gl.uniform1i(u('uBg'), { sky: 0, color: 1, transparent: 2 }[s.background]);
    gl.uniform3fv(u('uBgColor'), lin(s.bgColor, 1));
    gl.bindVertexArray(this.quad);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    this.frame++;

    gl.useProgram(this.show);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, dst.tex);
    gl.uniform1i(gl.getUniformLocation(this.show, 'uAcc'), 0);
    gl.uniform1f(gl.getUniformLocation(this.show, 'uInvN'), 1 / this.frame);
    gl.uniform1f(gl.getUniformLocation(this.show, 'uExposure'), s.exposure);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    this.onProgress(this.frame);
  }

  /** PNG of the current image (full output resolution). */
  png(): string {
    return this.canvas.toDataURL('image/png');
  }
}

function lin(c: number, k: number): number[] {
  const col = new THREE.Color().setHex(c, THREE.SRGBColorSpace);
  return [col.r * k, col.g * k, col.b * k];
}
