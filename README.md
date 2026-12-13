# Voxelsmith

A voxel editor for Windows 10/11 and Linux.

## Download
Go to **[Releases](https://github.com/TeaTuea/Voxelsmith/releases/latest)** and pick your system:

- **Windows:** download `Voxelsmith-Setup-….exe` and run it to install.
- **Linux:** download `Voxelsmith-….AppImage`, right-click it -> Properties -> allow running as a program, then double-click it.

Windows may warn "Windows protected your PC" because the app isn't signed. Click **More info -> Run anyway**.

## Report a bug
Found something broken? Fill in the **[bug report form](https://forms.gle/BaD8hjovQJ7mXQm46)**, or use **Help -> Report a bug…** in the app.

## What's different
- **No size limit, auto-fit size.** The model's size is simply the box around your voxels and updates as you build (a 42×92×17 object *is* 42×92×17). Switch **Model size -> Fixed** to type a size yourself; edits outside it are blocked. **Fit to content**, **Crop to size** and **Center on grid** are one click.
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

## License
© TeaTuea. All rights reserved. You may not copy, modify or redistribute this code without permission.
