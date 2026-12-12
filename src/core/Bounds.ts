import type { Box, Vec3, VoxelGrid } from './VoxelGrid';

/**
 * Model size. In "auto" mode the size is the tight bounding box of the voxels
 * and changes with every edit. In "manual" mode the user fixes a box and edits
 * outside it are blocked.
 */
export type BoundsMode = 'auto' | 'manual';

export interface BoundsState {
  mode: BoundsMode;
  min: Vec3;
  size: Vec3;
}

export class Bounds {
  mode: BoundsMode = 'auto';
  min: Vec3 = [0, 0, 0];
  size: Vec3 = [32, 32, 32];

  constructor(private grid: VoxelGrid) {}

  state(): BoundsState {
    return { mode: this.mode, min: [...this.min] as Vec3, size: [...this.size] as Vec3 };
  }
  setState(s: BoundsState) {
    this.mode = s.mode;
    this.min = [...s.min] as Vec3;
    this.size = [...s.size] as Vec3;
  }

  /** Box to display/report. Null when auto and the model is empty. */
  box(): Box | null {
    if (this.mode === 'manual') {
      return {
        min: [...this.min] as Vec3,
        max: [this.min[0] + this.size[0] - 1, this.min[1] + this.size[1] - 1, this.min[2] + this.size[2] - 1],
      };
    }
    return this.grid.bounds();
  }

  dims(): Vec3 {
    const b = this.box();
    if (!b) return [0, 0, 0];
    return [b.max[0] - b.min[0] + 1, b.max[1] - b.min[1] + 1, b.max[2] - b.min[2] + 1];
  }

  allows(x: number, y: number, z: number): boolean {
    if (this.mode === 'auto') return true;
    return (
      x >= this.min[0] && x < this.min[0] + this.size[0] &&
      y >= this.min[1] && y < this.min[1] + this.size[1] &&
      z >= this.min[2] && z < this.min[2] + this.size[2]
    );
  }

  /** Switch to manual mode using the current content box (or a default). */
  toManual() {
    const b = this.grid.bounds();
    if (b) {
      this.min = [...b.min] as Vec3;
      this.size = [b.max[0] - b.min[0] + 1, b.max[1] - b.min[1] + 1, b.max[2] - b.min[2] + 1];
    } else {
      this.size = [32, 32, 32];
      this.min = [-16, 0, -16];
    }
    this.mode = 'manual';
  }

  /**
   * Resize a manual box. `anchor` per axis: 0 = keep min side, 0.5 = grow from
   * centre, 1 = keep max side.
   */
  resize(size: Vec3, anchor: Vec3 = [0.5, 0, 0.5]) {
    const s = size.map((v) => Math.max(1, Math.round(v))) as Vec3;
    for (let a = 0; a < 3; a++) {
      const delta = s[a] - this.size[a];
      this.min[a] -= Math.round(delta * anchor[a]);
    }
    this.size = s;
  }
}
