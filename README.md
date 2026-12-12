# Voxelsmith

A desktop voxel editor for Windows 10/11 and Linux (Electron + TypeScript + Three.js).

## What's different
- **No size limit, auto-fit size.** The model's size is simply the box around your voxels and updates as you build (a 42×92×17 object *is* 42×92×17). Switch **Model size → Fixed** to type a size yourself; edits outside it are blocked. **Fit to content**, **Crop to size** and **Center on grid** are one click.
- **Unlimited undo** with a clickable **History** panel. Jump to any step.
- **Autosave + crash recovery.** A recovery copy is written in the background (Settings sets how often). It never overwrites your file. Saves are atomic.
- **Copy/paste that behaves.** Paste attaches the voxels to the mouse; click to place. Or nudge with the arrow keys (relative to the camera) and PgUp/PgDn, rotate with R, flip, then Enter. **Move (M)** and **Duplicate** use the same flow. Each is one undo step. The clipboard also works between files, and colours are matched to the new palette.
- **Palettes in and out:** PNG strip, GIMP/Krita `.gpl`, Lospec `.hex`, Adobe/Aseprite `.ase`, Paint.NET `.txt`, JSON. You can also load a palette from any `.vox`. Sorting, swapping (drag swatches) and "remove unused" keep the model looking the same.
- **Export:** `.vox`, `.glb` (palette texture or vertex colours; passes the Khronos validator), `.obj` + `.mtl` + palette PNG, `.ply`, and a `.png` of the view. Meshes are greedy-merged with hidden faces removed. Scale, pivot and Y/Z-up are options.
- **`.vox` round trip.** Models larger than 256 are written as several 256³ pieces placed in the scene graph, so nothing gets cut off.

## Controls
| | |
|---|---|
| Right-drag / middle-drag / scroll | Orbit / pan / zoom (Blender preset in Settings) |
| A / E / P | Add / erase / paint |
| 1–5 | Voxel, box, line, face, fill brush |
| S / I (or Alt+click) | Select / pick colour |
| Ctrl+C / X / V, Ctrl+D, M, Del | Clipboard, duplicate, move, delete |
| Ctrl+Z / Ctrl+Shift+Z | Undo / redo |
| F, Numpad 1/3/7/0/5 | Frame, views, ortho |
| ? | All shortcuts |

## Develop
```bash
npm install
npm run dev        # Vite + Electron with hot reload
npm test           # unit tests (formats, history, mesher, glTF validation)
npm run typecheck
npm run dist:linux # release/Voxelsmith-<ver>-x86_64.AppImage
npm run dist:win   # release/Voxelsmith-Setup-<ver>.exe + portable zip (needs Wine on Linux)
```

## Layout
- `electron/`: main process (window, dialogs, atomic file writes, autosave) and preload bridge
- `src/core/`: sparse chunked voxel grid, undo history, palette, size box, document
- `src/render/`: greedy mesher with ambient occlusion, viewport, orbit camera
- `src/tools/Editor.ts`: brushes, selection, clipboard, floating paste
- `src/io/`: `.vox`, native `.vsmith`, PNG, palette formats, mesh exporters
- `src/ui/`: app shell, menus, panels, colour picker
