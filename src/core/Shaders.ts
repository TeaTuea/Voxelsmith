/**
 * Voxel shader scripts: a GLSL function `float map(vec3 v)` run for every cell of
 * a volume (z up, v at cell centres), returning the new colour index.
 * Header lines between `// xs_begin` and `// xs_end` declare arguments:
 *   // arg : { var = 'm_size' name = 'Size' value = '4' range = '1 32' step = '1' precision = '0' }
 * Built-ins: i_volume_size, i_color_index, i_num_color_sels, i_args[8], i_iter,
 * voxel(vec3), color_sel(float), palette(float).
 */
export interface ShaderArg { v: string; name: string; value: number; min: number; max: number; step: number }
export interface ShaderDef { name: string; code: string; args: ShaderArg[]; path?: string }

export function parseShader(name: string, code: string, path?: string): ShaderDef {
  const args: ShaderArg[] = [];
  for (const m of code.matchAll(/\/\/\s*arg\s*:\s*\{([^}]*)\}/g)) {
    const kv: Record<string, string> = {};
    for (const p of m[1].matchAll(/(\w+)\s*=\s*'([^']*)'/g)) kv[p[1]] = p[2];
    if (!kv.var) continue;
    const [lo, hi] = (kv.range ?? '0 100').split(/\s+/).map(Number);
    args.push({ v: kv.var, name: kv.name ?? kv.var, value: +(kv.value ?? 0), min: lo ?? 0, max: hi ?? 100, step: +(kv.step ?? 1) || 1 });
  }
  return { name, code, args, path };
}

export const BUILTIN_SHADERS: ShaderDef[] = [
  parseShader('ball', `// xs_begin
// xs_end
float map(vec3 v) {
  vec3 c = i_volume_size * 0.5;
  return length((v - c) / c) <= 1.0 ? i_color_index : voxel(v);
}`),
  parseShader('pipe', `// xs_begin
// arg : { var = 'm_wall' name = 'Wall' value = '0' range = '0 64' step = '1' precision = '0' }
// xs_end
float map(vec3 v) {
  vec2 c = i_volume_size.xy * 0.5;
  float r = length((v.xy - c) / c);
  float inner = m_wall > 0.0 ? 1.0 - m_wall / min(c.x, c.y) : -1.0;
  return r <= 1.0 && r >= inner ? i_color_index : voxel(v);
}`),
  parseShader('pyramid', `// xs_begin
// arg : { var = 'm_steps' name = 'Step' value = '1' range = '1 16' step = '1' precision = '0' }
// xs_end
float map(vec3 v) {
  vec2 c = i_volume_size.xy * 0.5;
  vec2 d = abs(v.xy - c);
  float layer = floor(v.z / m_steps) * m_steps;
  float r = max(c.x, c.y) * (1.0 - layer / i_volume_size.z);
  return max(d.x, d.y) <= r ? i_color_index : voxel(v);
}`),
  parseShader('stripes', `// xs_begin
// arg : { var = 'm_width' name = 'Width' value = '2' range = '1 32' step = '1' precision = '0' }
// arg : { var = 'm_axis' name = 'Axis' value = '0' range = '0 2' step = '1' precision = '0' }
// xs_end
float map(vec3 v) {
  float k = voxel(v);
  if (k == 0.0) return 0.0;
  float t = m_axis < 0.5 ? v.x : m_axis < 1.5 ? v.y : v.z;
  return color_sel(mod(floor(t / m_width), float(i_num_color_sels)));
}`),
  parseShader('noise paint', `// xs_begin
// arg : { var = 'm_amount' name = 'Amount' value = '0.3' range = '0 1' step = '0.05' precision = '2' }
// arg : { var = 'm_seed' name = 'Seed' value = '1' range = '0 999' step = '1' precision = '0' }
// xs_end
float hash(vec3 p) { return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719)) + m_seed * 1.618) * 43758.5453); }
float map(vec3 v) {
  float k = voxel(v);
  if (k == 0.0) return 0.0;
  return hash(floor(v)) < m_amount ? color_sel(floor(hash(floor(v) + 7.0) * float(i_num_color_sels))) : k;
}`),
];

const VERT = `#version 300 es
in vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`;

/**
 * Run a shader over a volume. read(x,y,z) gives the current colour (volume coords,
 * z up). Returns the new colour of every cell, indexed x + X*(y + Y*z).
 */
export function runShader(def: ShaderDef, values: Record<string, number>, size: [number, number, number],
  read: (x: number, y: number, z: number) => number,
  opts: { color: number; sels: number[]; palette: (i: number) => number; iter?: number }): Uint8Array {
  const [X, Y, Z] = size;
  const cv = document.createElement('canvas');
  const gl = cv.getContext('webgl2');
  if (!gl) throw new Error('WebGL2 is not available');
  try {
    const uniforms = def.args.map((a) => `uniform float ${a.v};`).join('\n');
    const frag = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler3D;
uniform usampler3D uVol;
uniform sampler2D uPalT;
uniform sampler2D uSelT;
uniform float uZ;
uniform vec3 i_volume_size;
uniform float i_color_index;
uniform int i_num_color_sels;
uniform float i_args[8];
uniform float i_iter;
${uniforms}
out vec4 outColor;
float voxel(vec3 v) {
  ivec3 c = ivec3(floor(v));
  if (any(lessThan(c, ivec3(0))) || any(greaterThanEqual(c, ivec3(i_volume_size)))) return 0.0;
  return float(texelFetch(uVol, c, 0).r);
}
float color_sel(float k) {
  int i = clamp(int(floor(k)), 0, max(i_num_color_sels - 1, 0));
  return texelFetch(uSelT, ivec2(i, 0), 0).r;
}
vec4 palette(float k) { return texelFetch(uPalT, ivec2(clamp(int(k), 0, 255), 0), 0); }
#line 1
${def.code.replace(/^\s*#version.*$/m, '')}
void main() {
  vec3 v = vec3(gl_FragCoord.xy, uZ + 0.5);
  float r = clamp(floor(map(v) + 0.5), 0.0, 255.0);
  outColor = vec4(r / 255.0, 0.0, 0.0, 1.0);
}`;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'shader error');
      return s;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, frag));
    gl.bindAttribLocation(prog, 0, 'aPos');
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) || 'link error');
    gl.useProgram(prog);
    const u = (n: string) => gl.getUniformLocation(prog, n);

    const vol = new Uint8Array(X * Y * Z);
    for (let z = 0; z < Z; z++) for (let y = 0; y < Y; y++) for (let x = 0; x < X; x++) vol[x + X * (y + Y * z)] = read(x, y, z);
    const tex = (unit: number) => { const t = gl.createTexture()!; gl.activeTexture(gl.TEXTURE0 + unit); return t; };
    const vt = tex(0);
    gl.bindTexture(gl.TEXTURE_3D, vt);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.R8UI, X, Y, Z, 0, gl.RED_INTEGER, gl.UNSIGNED_BYTE, vol);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const pal = new Float32Array(256 * 4);
    for (let i = 0; i < 256; i++) { const c = opts.palette(i); pal.set([((c >> 16) & 255) / 255, ((c >> 8) & 255) / 255, (c & 255) / 255, 1], i * 4); }
    const pt = tex(1);
    gl.bindTexture(gl.TEXTURE_2D, pt);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 256, 1, 0, gl.RGBA, gl.FLOAT, pal);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const sels = opts.sels.length ? opts.sels : [opts.color];
    const sel = new Float32Array(256 * 4);
    sels.forEach((c, i) => { sel[i * 4] = c; });
    const st = tex(2);
    gl.bindTexture(gl.TEXTURE_2D, st);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 256, 1, 0, gl.RGBA, gl.FLOAT, sel);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.uniform1i(u('uVol'), 0); gl.uniform1i(u('uPalT'), 1); gl.uniform1i(u('uSelT'), 2);
    gl.uniform3f(u('i_volume_size'), X, Y, Z);
    gl.uniform1f(u('i_color_index'), opts.color);
    gl.uniform1i(u('i_num_color_sels'), sels.length);
    gl.uniform1f(u('i_iter'), opts.iter ?? 0);
    const argv = def.args.map((a) => values[a.v] ?? a.value);
    gl.uniform1fv(u('i_args'), new Float32Array([...argv, 0, 0, 0, 0, 0, 0, 0, 0].slice(0, 8)));
    for (const a of def.args) gl.uniform1f(u(a.v), values[a.v] ?? a.value);

    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const rt = gl.createTexture()!;
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, rt);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, X, Y, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fb = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rt, 0);
    gl.viewport(0, 0, X, Y);
    const out = new Uint8Array(X * Y * Z);
    const px = new Uint8Array(X * Y * 4);
    for (let z = 0; z < Z; z++) {
      gl.uniform1f(u('uZ'), z);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.readPixels(0, 0, X, Y, gl.RGBA, gl.UNSIGNED_BYTE, px);
      for (let i = 0; i < X * Y; i++) out[z * X * Y + i] = px[i * 4];
    }
    return out;
  } finally {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
