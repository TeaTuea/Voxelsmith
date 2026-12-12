import type { VoxelGrid } from './VoxelGrid';

export interface Command {
  label: string;
  undo(): void;
  redo(): void;
}

/** Records voxel changes as diffs: each voxel stores its value before and after. */
export class VoxelEdit implements Command {
  // key -> [x, y, z, before, after]
  changes = new Map<string, [number, number, number, number, number]>();
  constructor(public label: string, private grid: VoxelGrid) {}

  record(x: number, y: number, z: number, before: number, after: number) {
    const k = x + ',' + y + ',' + z;
    const e = this.changes.get(k);
    if (e) e[4] = after;
    else this.changes.set(k, [x, y, z, before, after]);
  }

  get size() {
    return this.changes.size;
  }

  /** drop entries that ended up unchanged */
  compact() {
    for (const [k, e] of this.changes) if (e[3] === e[4]) this.changes.delete(k);
  }

  undo() {
    for (const e of this.changes.values()) this.grid.set(e[0], e[1], e[2], e[3]);
  }
  redo() {
    for (const e of this.changes.values()) this.grid.set(e[0], e[1], e[2], e[4]);
  }
}

export class FnCommand implements Command {
  constructor(public label: string, private _redo: () => void, private _undo: () => void) {}
  undo() { this._undo(); }
  redo() { this._redo(); }
}

/** Several commands that undo and redo as one step. */
export class GroupCommand implements Command {
  constructor(public label: string, public cmds: Command[]) {}
  undo() { for (let i = this.cmds.length - 1; i >= 0; i--) this.cmds[i].undo(); }
  redo() { for (const c of this.cmds) c.redo(); }
}

/**
 * Linear undo stack with no depth limit. `index` is the number of applied
 * commands; entries past it are redoable until a new command is pushed.
 */
export class History {
  stack: Command[] = [];
  index = 0;
  /** index at the last save, -1 when the saved state is no longer reachable */
  savedIndex = 0;
  onChange: () => void = () => {};

  /** Push a command that has already been applied. */
  push(cmd: Command) {
    if (this.index < this.stack.length) {
      if (this.savedIndex > this.index) this.savedIndex = -1;
      this.stack.length = this.index;
    }
    this.stack.push(cmd);
    this.index++;
    this.onChange();
  }

  /** Apply and push. */
  exec(cmd: Command) {
    cmd.redo();
    this.push(cmd);
  }

  get canUndo() { return this.index > 0; }
  get canRedo() { return this.index < this.stack.length; }

  undo() {
    if (!this.canUndo) return false;
    this.stack[--this.index].undo();
    this.onChange();
    return true;
  }

  redo() {
    if (!this.canRedo) return false;
    this.stack[this.index++].redo();
    this.onChange();
    return true;
  }

  /** Jump to the state after `n` commands (0 = initial state). */
  goto(n: number) {
    n = Math.max(0, Math.min(this.stack.length, n));
    while (this.index > n) this.stack[--this.index].undo();
    while (this.index < n) this.stack[this.index++].redo();
    this.onChange();
  }

  clear() {
    this.stack = [];
    this.index = 0;
    this.savedIndex = 0;
    this.onChange();
  }

  markSaved() {
    this.savedIndex = this.index;
    this.onChange();
  }

  get dirty() {
    return this.savedIndex !== this.index;
  }
}
