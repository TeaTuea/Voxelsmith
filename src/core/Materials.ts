/** Per-palette-colour render material and the scene's render settings. */
export type MatType = 'diffuse' | 'metal' | 'glass' | 'emit';

export interface Material {
  type: MatType;
  /** 0 = mirror-smooth, 1 = very rough */
  rough: number;
  /** index of refraction (glass) */
  ior: number;
  /** light strength (emit) */
  emit: number;
}

export const DEFAULT_MATERIAL: Material = { type: 'diffuse', rough: 0.2, ior: 1.5, emit: 2 };

export function defaultMaterials(): Material[] {
  return Array.from({ length: 256 }, () => ({ ...DEFAULT_MATERIAL }));
}

export function sameMaterial(a: Material, b: Material) {
  return a.type === b.type && a.rough === b.rough && a.ior === b.ior && a.emit === b.emit;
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
};
