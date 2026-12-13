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
uniform sampler2D uMat2;  // 256x1 (spec, metal, trans, density)
uniform sampler2D uPrev;
uniform sampler2D uEnvTex;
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
uniform bool uGroundGrid;
uniform float uGroundY;
uniform vec3 uGroundColor;
uniform int uBounces;
uniform int uBg;          // 0 sky, 1 colour, 2 transparent
uniform vec3 uBgColor;
uniform int uEnv;         // 0 gradient, 1 atmosphere, 2 image
uniform float uEnvRot;
uniform float uEnvK;
uniform bool uPersp;
uniform vec3 uCamPos;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform vec3 uCamFwd;
uniform float uAperture;
uniform float uFocus;
uniform float uFogSigma;
uniform vec3 uFogColor;
uniform float uCloudK;
uniform int uPass;        // 0 colour, 1 depth, 2 normal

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

vec3 sky(vec3 d) {
  if (uEnv == 2) {
    float u = atan(d.x, -d.z) / 6.2831853 + 0.5 + uEnvRot;
    float v = acos(clamp(d.y, -1.0, 1.0)) / 3.1415926;
    return texture(uEnvTex, vec2(fract(u), v)).rgb * uEnvK;
  }
  if (uEnv == 1) {
    float sh = max(uSunDir.y, 0.0);
    vec3 zen = mix(vec3(0.05, 0.08, 0.2), vec3(0.18, 0.38, 0.85), smoothstep(0.0, 0.5, sh));
    vec3 hor = mix(vec3(0.9, 0.45, 0.2), vec3(0.75, 0.85, 1.0), smoothstep(0.0, 0.4, sh));
    float up = max(d.y, 0.0);
    vec3 c = mix(hor, zen, pow(up, 0.45));
    float mu = max(dot(d, uSunDir), 0.0);
    c += hor * pow(mu, 8.0) * 0.6 + vec3(1.0, 0.9, 0.7) * pow(mu, 400.0) * 8.0;
    if (d.y < 0.0) c = mix(c, hor * 0.35, smoothstep(0.0, -0.3, d.y));
    return c * uEnvK;
  }
  return mix(uSkyBottom, uSkyTop, smoothstep(-0.1, 0.8, d.y));
}
float boxExit(vec3 ro, vec3 rd) {
  vec3 d = rd;
  d.x = abs(d.x) < 1e-7 ? 1e-7 : d.x;
  d.y = abs(d.y) < 1e-7 ? 1e-7 : d.y;
  d.z = abs(d.z) < 1e-7 ? 1e-7 : d.z;
  vec3 inv = 1.0 / d;
  vec3 t0 = (vec3(uMin) - ro) * inv, t1 = (vec3(uMin + uDims) - ro) * inv;
  vec3 tmx = max(t0, t1);
  return max(min(min(tmx.x, tmx.y), tmx.z), 0.0);
}
vec4 matOf(uint v) { return texelFetch(uMat, ivec2(int(v), 0), 0); }
vec4 mat2Of(uint v) { return texelFetch(uMat2, ivec2(int(v), 0), 0); }

// Walk the grid from ro along rd. Stops at the first cell whose value != inside.
// shadow: glass and cloud cells are passed through and dim 'trans'.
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
    float tNext = min(tMax.x, min(tMax.y, tMax.z));
    if (v != inside) {
      bool pass = false;
      if (shadow && v != 0u) {
        vec4 m = matOf(v);
        if (m.x > 1.5 && m.x < 2.5) {
          float tr = mat2Of(v).z;
          trans *= mix(vec3(1.0), texelFetch(uPal, ivec2(int(v), 0), 0).rgb, 0.3) * 0.96 * tr;
          pass = tr > 0.01;
        } else if (m.x > 4.5) {
          trans *= exp(-mat2Of(v).w * uCloudK * (tNext - t));
          pass = true;
        }
      }
      if (!pass) { tHit = t; val = v; nrm = n; return true; }
    }
    if (tMax.x < tMax.y && tMax.x < tMax.z) { t = tMax.x; c.x += st.x; tMax.x += tDelta.x; n = vec3(-float(st.x), 0, 0); }
    else if (tMax.y < tMax.z) { t = tMax.y; c.y += st.y; tMax.y += tDelta.y; n = vec3(0, -float(st.y), 0); }
    else { t = tMax.z; c.z += st.z; tMax.z += tDelta.z; n = vec3(0, 0, -float(st.z)); }
  }
  return false;
}

// sun reaching p from direction l (voxels block it, glass/cloud/fog dim it)
vec3 sunVis(vec3 p) {
  vec3 l = coneDir(uSunDir, uSunCos);
  float th; uint v; vec3 nn; vec3 trans = vec3(1.0);
  if (trace(p, l, 0u, true, th, v, nn, trans)) return vec3(0.0);
  return uSunColor * trans;
}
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
  if (uAperture > 0.0) {
    // thin lens: everything at the focus distance stays sharp
    float tf = uFocus / max(dot(rd, uCamFwd), 1e-3);
    vec3 fp = ro + rd * (uPersp ? tf : uFocus);
    float ang = 6.2831853 * rnd(), rr = sqrt(rnd()) * uAperture;
    ro += (uCamRight * cos(ang) + uCamUp * sin(ang)) * rr;
    rd = normalize(fp - ro);
  }

  if (uPass > 0) {
    float tv = 1e30; uint v = 0u; vec3 n = vec3(0.0); vec3 dm = vec3(1.0);
    bool hit = trace(ro, rd, 0u, false, tv, v, n, dm);
    float tg = 1e30;
    if (uGround && rd.y < 0.0 && ro.y > uGroundY) tg = (uGroundY - ro.y) / rd.y;
    if (!hit) tv = 1e30;
    float t = min(tv, tg);
    if (tg < tv) n = vec3(0, 1, 0);
    vec4 o = vec4(0.0);
    if (t < 1e29) {
      if (uPass == 1) { float span = float(max(uDims.x, max(uDims.y, uDims.z))); float dz = length(uCamPos - (ro + rd * t)); o = vec4(vec3(clamp(1.0 - (dz - uFocus + span) / (span * 2.5), 0.0, 1.0)), 1.0); }
      else o = vec4(n * 0.5 + 0.5, 1.0);
    }
    vec4 prev = uFrame == 0 ? vec4(0.0) : texelFetch(uPrev, px, 0);
    outColor = prev + o;
    return;
  }

  vec3 L = vec3(0.0), T = vec3(1.0);
  float alpha = 1.0;
  uint inside = 0u;
  bool inCloud = false;
  int bounce = 0;     // diffuse/metal bounces (limited by the setting)
  for (int it = 0; it < 48; it++) {
    if (bounce > uBounces) break;
    float tv = 1e30; uint v = 0u; vec3 n = vec3(0.0); vec3 dummy = vec3(1.0);
    bool hitV = trace(ro, rd, inside, false, tv, v, n, dummy);
    float tg = 1e30;
    if (uGround && inside == 0u && rd.y < 0.0 && ro.y > uGroundY) tg = (uGroundY - ro.y) / rd.y;
    float tHit = hitV ? min(tv, tg) : tg;
    // inside a cloud: scatter somewhere before leaving it
    if (inCloud) {
      vec4 m2 = mat2Of(inside);
      vec4 mm = matOf(inside);
      float sigma = max(m2.w * uCloudK, 1e-4);
      float sd = -log(max(rnd(), 1e-7)) / sigma;
      if (!hitV) { tv = boxExit(ro, rd); v = 0u; }
      if (mm.y > 0.5) {
        // dark smoke soaks up light; glowing smoke adds its own
        vec3 alb = texelFetch(uPal, ivec2(int(inside), 0), 0).rgb;
        float tr = exp(-sigma * tv);
        if (mm.y > 1.5) L += T * alb * mm.w * (1.0 - tr);
        T *= mix(alb * 0.3, vec3(1.0), tr);
        ro = ro + rd * tv;
        inside = v; inCloud = v != 0u && matOf(v).x > 4.5;
        continue;
      }
      if (sd < tv) {
        vec3 p = ro + rd * sd;
        vec3 alb = texelFetch(uPal, ivec2(int(inside), 0), 0).rgb;
        T *= alb;
        L += T * sunVis(p) * 0.0796; // isotropic phase: 1 / 4π
        rd = sphereDir(); ro = p;
        bounce++;
        continue;
      }
      ro = ro + rd * tv;
      inside = v; inCloud = false;
      if (v != 0u && matOf(v).x > 4.5) { inCloud = true; }
      continue;
    }
    // fog in the open air
    if (uFogSigma > 0.0 && inside == 0u) {
      float sd = -log(max(rnd(), 1e-7)) / uFogSigma;
      if (sd < tHit) {
        vec3 p = ro + rd * sd;
        T *= uFogColor;
        L += T * sunVis(p) * 0.0796; // isotropic phase: 1 / 4π
        rd = sphereDir(); ro = p;
        bounce++;
        if (it == 0) alpha = 1.0;
        continue;
      }
    }
    if (!hitV && tg >= 1e29) {
      if (it == 0 && uBg != 0) { if (uBg == 1) L += T * uBgColor; else alpha = 0.0; }
      else L += T * sky(rd);
      break;
    }
    vec3 albedo; vec4 m; vec4 m2; vec3 p;
    if (hitV && tv < tg) {
      p = ro + rd * tv;
      if (v == 0u) { // left glass into empty space
        m = vec4(2.0, 0.0, 1.5, 0.0); m2 = vec4(0.0, 0.0, 1.0, 0.0); albedo = vec3(1.0);
      } else {
        albedo = texelFetch(uPal, ivec2(int(v), 0), 0).rgb;
        m = matOf(v); m2 = mat2Of(v);
      }
    } else {
      p = ro + rd * tg; n = vec3(0, 1, 0); albedo = uGroundColor; m = vec4(0.0, 1.0, 1.5, 0.0); m2 = vec4(0.0);
      if (uGroundGrid) {
        vec2 g = abs(fract(p.xz + 0.5) - 0.5);
        if (min(g.x, g.y) < 0.03) albedo *= 0.55;
      }
    }
    int type = int(m.x + 0.5);
    if (type == 5) { // walk into the cloud
      ro = p + rd * 1e-3; inside = v; inCloud = true;
      continue;
    }
    if (type == 3) { L += T * albedo * m.w * 4.0; break; } // 4x: power 2 (the default) reads as a clear glow in daylight
    // partly-metal and partly-clear materials pick one behaviour per sample
    if (type == 1 && rnd() > m2.y) type = 4;
    if (type == 2 && rnd() > m2.z) type = 0;
    float cosi = clamp(-dot(rd, n), 0.0, 1.0);
    if (type == 4) {
      float ps = m2.x * (0.06 + 0.94 * pow(1.0 - cosi, 5.0)) + m2.x * 0.12;
      if (rnd() < ps) {
        vec3 r = reflect(rd, n);
        rd = normalize(r + m.y * m.y * sphereDir());
        if (dot(rd, n) <= 0.0) rd = r;
        ro = p + n * 1e-3;
        L += T * sunLight(p, n) * 0.25 * (1.0 - m.y);
        bounce++;
        continue;
      }
      type = 0;
    }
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

// average of the samples so far, optionally smoothed (edge-aware blur)
const RESOLVE = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uAcc;
uniform float uInvN;
uniform float uDenoise;
void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  vec4 c = texelFetch(uAcc, px, 0) * uInvN;
  if (uDenoise <= 0.0) { outColor = c; return; }
  ivec2 sz = textureSize(uAcc, 0);
  float sr = uDenoise * 0.35 + 0.02;
  vec4 sum = vec4(0.0); float ws = 0.0;
  for (int j = -3; j <= 3; j++) for (int i = -3; i <= 3; i++) {
    ivec2 q = clamp(px + ivec2(i, j), ivec2(0), sz - 1);
    vec4 s = texelFetch(uAcc, q, 0) * uInvN;
    vec3 d = s.rgb / (1.0 + s.rgb) - c.rgb / (1.0 + c.rgb);
    float w = exp(-dot(d, d) / (sr * sr) - float(i * i + j * j) / 8.0);
    sum += s * w; ws += w;
  }
  outColor = sum / ws;
}`;

// bright parts, blurred along one axis (run twice)
const BLUR = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uSrc;
uniform vec2 uDir;
uniform float uThreshold;
uniform bool uFirst;
void main() {
  vec4 sum = vec4(0.0); float ws = 0.0;
  for (int i = -12; i <= 12; i++) {
    float w = exp(-float(i * i) / 50.0);
    vec3 c = texture(uSrc, vUv + uDir * float(i)).rgb;
    if (uFirst) c = max(c - uThreshold, 0.0);
    sum.rgb += c * w; ws += w;
  }
  outColor = vec4(sum.rgb / ws, 1.0);
}`;

const SHOW = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uImg;
uniform sampler2D uBloom;
uniform float uBloomK;
uniform float uExposure;
uniform int uTone;
uniform float uSat;
vec3 aces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
vec3 filmic(vec3 x) { x = max(vec3(0.0), x - 0.004); return pow((x * (6.2 * x + 0.5)) / (x * (6.2 * x + 1.7) + 0.06), vec3(2.2)); }
void main() {
  vec4 s = texture(uImg, vUv);
  vec3 col = s.rgb;
  if (uBloomK > 0.0) col += texture(uBloom, vUv).rgb * uBloomK;
  col *= uExposure;
  float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = max(mix(vec3(lum), col, uSat), 0.0);
  vec3 c = uTone == 0 ? aces(col) : uTone == 1 ? filmic(col) : clamp(col, 0.0, 1.0);
  if (uTone == 3) { c = clamp(s.rgb, 0.0, 1.0); outColor = vec4(c * clamp(s.a, 0.0, 1.0), clamp(s.a, 0.0, 1.0)); return; }
  c = mix(12.92 * c, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
  float al = clamp(s.a, 0.0, 1.0);
  outColor = vec4(c * al, al);
}`;

export class PathTracer {
  canvas: HTMLCanvasElement;
  gl: WebGL2RenderingContext;
  private trace: WebGLProgram;
  private resolve: WebGLProgram;
  private blur: WebGLProgram;
  private show: WebGLProgram;
  private post: { tex: WebGLTexture; fb: WebGLFramebuffer }[] = [];
  private mat2: WebGLTexture;
  private env: WebGLTexture;
  private envKey = '';
  /** orbit centre: the default focus point for depth of field */
  focusTarget = new THREE.Vector3();
  private quad: WebGLVertexArrayObject;
  private targets: { tex: WebGLTexture; fb: WebGLFramebuffer }[] = [];
  private floatLinear = false;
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
    this.resolve = this.program(RESOLVE);
    this.blur = this.program(BLUR);
    this.show = this.program(SHOW);
    this.floatLinear = !!gl.getExtension('OES_texture_float_linear');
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
    this.mat2 = gl.createTexture()!;
    this.env = gl.createTexture()!;
    this.setEnvironment(null, '');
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
    const pal = new Float32Array(256 * 4), mat = new Float32Array(256 * 4), mat2 = new Float32Array(256 * 4);
    const types = { diffuse: 0, metal: 1, glass: 2, emit: 3, plastic: 4, cloud: 5 };
    for (let i = 0; i < 256; i++) {
      c.setHex(p.get(i), THREE.SRGBColorSpace);
      pal.set([c.r, c.g, c.b, 1], i * 4);
      const m = mats[i];
      const rough = m.type === 'cloud' ? ({ scatter: 0, absorb: 1, emit: 2 }[m.media ?? 'scatter']) : m.rough;
      mat.set([types[m.type], rough, m.ior, m.emit], i * 4);
      mat2.set([m.spec ?? 0.5, m.metal ?? 1, m.trans ?? 1, m.density ?? 0.3], i * 4);
    }
    for (const [tex, data] of [[this.pal, pal], [this.mat, mat], [this.mat2, mat2]] as const) {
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

  /** Environment image (linear float RGBA, equirectangular); null clears it. */
  setEnvironment(img: { w: number; h: number; data: Float32Array } | null, key: string) {
    const gl = this.gl;
    this.envKey = key;
    gl.bindTexture(gl.TEXTURE_2D, this.env);
    if (img) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, img.w, img.h, 0, gl.RGBA, gl.FLOAT, img.data);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1, 1, 0, gl.RGBA, gl.FLOAT, new Float32Array([0.5, 0.5, 0.5, 1]));
    const f = this.floatLinear ? gl.LINEAR : gl.NEAREST;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.reset();
  }
  /** which environment file is loaded */
  get environmentKey() { return this.envKey; }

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
    for (const t of this.post) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); }
    // 0: resolved image (full size), 1 and 2: bloom ping-pong (half size)
    this.post = [[w, h], [w >> 1 || 1, h >> 1 || 1], [w >> 1 || 1, h >> 1 || 1]].map(([pw, ph]) => {
      const tex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, pw, ph, 0, gl.RGBA, gl.HALF_FLOAT, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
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
      if (this.settings.fov > 0) p.fov = this.settings.fov;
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
    gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, this.mat2); gl.uniform1i(u('uMat2'), 4);
    gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D, this.env); gl.uniform1i(u('uEnvTex'), 5);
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
    gl.uniform1i(u('uGroundGrid'), s.groundGrid ? 1 : 0);
    gl.uniform1i(u('uEnv'), { gradient: 0, atmosphere: 1, hdri: 2 }[s.env] ?? 0);
    gl.uniform1f(u('uEnvRot'), s.envRotation / 360);
    gl.uniform1f(u('uEnvK'), s.envIntensity);
    // camera basis for the lens
    const cam = this.camera;
    cam.updateMatrixWorld();
    const e = cam.matrixWorld.elements;
    const persp = !!(cam as THREE.PerspectiveCamera).isPerspectiveCamera;
    const camPos = new THREE.Vector3().setFromMatrixPosition(cam.matrixWorld);
    const fwd = new THREE.Vector3(-e[8], -e[9], -e[10]).normalize();
    const size = Math.max(...this.dims);
    const focus = s.focus > 0 ? s.focus : Math.max(0.1, camPos.distanceTo(this.focusTarget));
    gl.uniform1i(u('uPersp'), persp ? 1 : 0);
    gl.uniform3f(u('uCamPos'), camPos.x, camPos.y, camPos.z);
    gl.uniform3f(u('uCamRight'), e[0], e[1], e[2]);
    gl.uniform3f(u('uCamUp'), e[4], e[5], e[6]);
    gl.uniform3f(u('uCamFwd'), fwd.x, fwd.y, fwd.z);
    gl.uniform1f(u('uAperture'), s.aperture * size * 0.25);
    gl.uniform1f(u('uFocus'), focus);
    gl.uniform1f(u('uFogSigma'), s.fog > 0 ? (s.fog * s.fog * 0.3) / Math.max(8, size) : 0);
    gl.uniform3fv(u('uFogColor'), lin(s.fogColor, 1));
    gl.uniform1f(u('uCloudK'), 1.5);
    gl.uniform1i(u('uPass'), { color: 0, depth: 1, normal: 2 }[s.pass ?? 'color'] ?? 0);
    gl.bindVertexArray(this.quad);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    this.frame++;
    this.present(dst.tex, w, h);
    this.onProgress(this.frame);
  }

  private present(acc: WebGLTexture, w: number, h: number) {
    const gl = this.gl, s = this.settings;
    const quad = () => gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    // average + denoise
    gl.useProgram(this.resolve);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.post[0].fb);
    gl.viewport(0, 0, w, h);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, acc);
    gl.uniform1i(gl.getUniformLocation(this.resolve, 'uAcc'), 0);
    gl.uniform1f(gl.getUniformLocation(this.resolve, 'uInvN'), 1 / this.frame);
    gl.uniform1f(gl.getUniformLocation(this.resolve, 'uDenoise'), s.denoise / Math.sqrt(Math.max(1, this.frame / 16)));
    quad();
    // bloom
    const hw = w >> 1 || 1, hh = h >> 1 || 1;
    if (s.bloom > 0) {
      gl.useProgram(this.blur);
      const bu = (n: string) => gl.getUniformLocation(this.blur, n);
      const r = Math.max(0.5, s.bloomRadius / 8);
      gl.uniform1f(bu('uThreshold'), s.bloomThreshold);
      gl.viewport(0, 0, hw, hh);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.post[1].fb);
      gl.bindTexture(gl.TEXTURE_2D, this.post[0].tex);
      gl.uniform1i(bu('uSrc'), 0);
      gl.uniform1i(bu('uFirst'), 1);
      gl.uniform2f(bu('uDir'), r / hw, 0);
      quad();
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.post[2].fb);
      gl.bindTexture(gl.TEXTURE_2D, this.post[1].tex);
      gl.uniform1i(bu('uFirst'), 0);
      gl.uniform2f(bu('uDir'), 0, r / hh);
      quad();
    }
    gl.useProgram(this.show);
    const su = (n: string) => gl.getUniformLocation(this.show, n);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.post[0].tex);
    gl.uniform1i(su('uImg'), 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.post[2].tex);
    gl.uniform1i(su('uBloom'), 1);
    gl.uniform1f(su('uBloomK'), s.bloom);
    gl.uniform1f(su('uExposure'), s.exposure);
    gl.uniform1i(su('uTone'), (s.pass ?? 'color') !== 'color' ? 3 : { aces: 0, filmic: 1, linear: 2 }[s.tone] ?? 0);
    gl.uniform1f(su('uSat'), s.saturation);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    quad();
    gl.activeTexture(gl.TEXTURE0);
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
