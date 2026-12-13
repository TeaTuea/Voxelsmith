/** Per-palette-colour render material and the scene's render settings. */
export type MatType = 'diffuse' | 'metal' | 'glass' | 'emit' | 'plastic' | 'cloud';

export interface Material {
  type: MatType;
  /** 0 = mirror-smooth, 1 = very rough */
  rough: number;
  /** index of refraction (glass) */
  ior: number;
  /** light strength (emit) */
  emit: number;
  /** shininess of plastic / reflection strength (0..1) */
  spec: number;
  /** how much a metal is metal vs plain paint (0..1) */
  metal: number;
  /** how see-through glass is (0..1) */
  trans: number;
  /** thickness of cloud / smoke (0..1) */
  density: number;
  /** cloud kind: light-scattering, light-absorbing (dark smoke), or glowing (fire) */
  media?: 'scatter' | 'absorb' | 'emit';
  /** the material's settings exactly as the file had them, written back untouched while unedited */
  raw?: Record<string, string>;
  /** materialKey() at load time: tells whether the material was edited since */
  rawKey?: string;
}

/** compact key of the editable fields, to tell if a material changed */
export function materialKey(m: Material) {
  return [m.type, m.rough, m.ior, m.emit, m.spec, m.metal, m.trans, m.density, m.media ?? ''].join('|');
}

export const DEFAULT_MATERIAL: Material = { type: 'diffuse', rough: 0.2, ior: 1.5, emit: 2, spec: 0.5, metal: 1, trans: 1, density: 0.3 };

export function defaultMaterials(): Material[] {
  return Array.from({ length: 256 }, () => ({ ...DEFAULT_MATERIAL }));
}

export function sameMaterial(a: Material, b: Material) {
  return a.type === b.type && a.rough === b.rough && a.ior === b.ior && a.emit === b.emit && a.spec === b.spec && a.metal === b.metal && a.trans === b.trans && a.density === b.density && (a.media ?? 'scatter') === (b.media ?? 'scatter');
}

export interface RenderSettings {
  sunAzimuth: number; // degrees
  sunElevation: number; // degrees
  sunIntensity: number;
  sunColor: number;
  sunSoftness: number; // degrees of the sun disc
  skyTop: number;
  skyBottom: number;
  skyIntensity: number;
  ground: boolean;
  groundColor: number;
  exposure: number;
  bounces: number;
  background: 'sky' | 'color' | 'transparent';
  bgColor: number;
  /** output size; 0 = match the view */
  width: number;
  height: number;
  /** stop refining after this many samples */
  maxSamples: number;
  /** fraction of screen resolution used while previewing */
  previewScale: number;
  /** field of view in degrees (0 = same as the editor view) */
  fov: number;
  /** depth of field: lens size (0 = off) and focus distance (0 = the orbit centre) */
  aperture: number;
  focus: number;
  bloom: number;
  bloomThreshold: number;
  bloomRadius: number;
  fog: number;
  fogColor: number;
  tone: 'aces' | 'filmic' | 'linear';
  saturation: number;
  /** sky: two-colour gradient, sun-driven atmosphere, or an HDR image */
  env: 'gradient' | 'atmosphere' | 'hdri';
  envPath: string;
  envRotation: number;
  envIntensity: number;
  groundGrid: boolean;
  denoise: number;
  /** what Save image writes: the picture, distance from the camera, or surface directions */
  pass: 'color' | 'depth' | 'normal';
}

export const DEFAULT_RENDER: RenderSettings = {
  sunAzimuth: 35,
  sunElevation: 50,
  sunIntensity: 2.2,
  sunColor: 0xfff1dc,
  sunSoftness: 3,
  skyTop: 0x8fb8ff,
  skyBottom: 0xd8e2f2,
  skyIntensity: 0.7,
  ground: true,
  groundColor: 0x8c8c8c,
  exposure: 1,
  bounces: 4,
  background: 'sky',
  bgColor: 0x2b2d31,
  width: 0,
  height: 0,
  maxSamples: 2048,
  previewScale: 0.75,
  fov: 0,
  aperture: 0,
  focus: 0,
  bloom: 0.5,
  bloomThreshold: 2,
  bloomRadius: 8,
  fog: 0,
  fogColor: 0xc8d0dc,
  tone: 'aces',
  saturation: 1,
  env: 'gradient',
  envPath: '',
  envRotation: 0,
  envIntensity: 1,
  groundGrid: false,
  denoise: 0,
  pass: 'color',
};
