# Sketchfab Model Ripper & Texture Dumper

Two userscripts for downloading 3D models and textures from [Sketchfab](https://sketchfab.com):

| File | What it does |
| --- | --- |
| [`sketchfab-model-ripper.user.js`](sketchfab-model-ripper.user.js) | Adds a **DOWNLOAD** button to Sketchfab model pages. Captures the loaded meshes (Wavefront OBJ) and textures (PNG / original image files) and saves them as a single `.zip`. |
| [`sketchfab-texture-dumper.user.js`](sketchfab-texture-dumper.user.js) | On the standalone embed page (`/models/<uid>/embed`) shows a panel that downloads every texture under its original filename. On normal model pages it adds a button that opens that embed page. |

- **Versions:** Model Ripper `1.1.0`, Texture Dumper `1.0.0`
- **License:** MIT (original concept by Risk; updated and maintained here)
- **Works on:** Microsoft Edge / Google Chrome (Chromium) and Mozilla Firefox with Tampermonkey or Violentmonkey

> Not affiliated with Sketchfab. Only download models you are allowed to download and respect each model's license and the author's rights.

---

## Prerequisites

### Required

- A desktop browser: **Chrome, Edge, Brave, Firefox**, or another Chromium/Firefox-based browser with WebGL enabled.
- A userscript manager extension:
  - [Tampermonkey](https://www.tampermonkey.net/) (Chrome, Edge, Firefox, Safari)
  - or [Violentmonkey](https://violentmonkey.github.io/) (Chrome, Edge, Firefox)
- A Sketchfab account is **not** required to view public models.

### Browser settings

- **Chrome / Edge (Manifest V3):** enable developer / user-script access for the extension:
  - Edge: `edge://extensions` → Tampermonkey/Violentmonkey → **Details** → enable **Allow user scripts** (or **Developer mode**).
  - Chrome: `chrome://extensions` → Tampermonkey/Violentmonkey → **Details** → enable **Allow user scripts**.
- **Firefox:** use Tampermonkey or Violentmonkey. The Model Ripper needs page context — Tampermonkey with the default settings works.
- **Sandboxed managers:** Greasemonkey 4 and some forced-sandbox configurations run scripts in an isolated sandbox, which prevents the page from calling the hooks. The Model Ripper detects this and logs a hint instead of breaking the viewer.

### Not required

- No Node.js, Python, build step, or local server.
- No external JavaScript libraries or CDN downloads: the Model Ripper has its own built-in ZIP writer (no JSZip / FileSaver needed), and the Texture Dumper has no dependencies.

### Optional browser capabilities used (with graceful fallbacks)

| Feature | Used for | If unavailable |
| --- | --- | --- |
| WebGL 1/2 | GPU texture readback | Textures cannot be captured |
| `CompressionStream('deflate-raw')` | Compressing OBJ text in the ZIP | OBJ is stored uncompressed |
| `Blob.stream()`, `fetch`, `Canvas.toBlob` | Streaming CRC32 / downloading | Falls back to `arrayBuffer()` / skips texture |

---

## Installation

Install each `.user.js` file as its **own** script. Do not paste both into one script — each file has its own `==UserScript==` metadata header.

### Tampermonkey / Violentmonkey (Chrome, Edge, Firefox)

1. Make sure the extension is installed and user-script access is enabled (see above).
2. Open the extension dashboard:
   - **Tampermonkey:** click the icon → **Create a new script…**, or **Dashboard → Utilities → Import from file**.
   - **Violentmonkey:** click the icon → **Create a new script**, or **Dashboard → + → Install from file**.
3. Either:
   - **From file:** drag and drop `sketchfab-model-ripper.user.js` and `sketchfab-texture-dumper.user.js` onto the dashboard / use **Install from file**; or
   - **From raw URL** (after pushing this folder to GitHub): open the raw URL of each `.user.js` file — the manager offers to install it.
4. Confirm the install dialog. Two separate scripts must appear in the dashboard:
   - `Sketchfab Model Ripper V5+` (v1.1.0)
   - `Sketchfab Texture Dumper V5+` (v1.0.0)
5. Enable both scripts.
6. Reload any open Sketchfab tabs.

### Updating

Replace the script content in the dashboard (or reinstall from the raw URL) and reload the Sketchfab tab. The version number is in the script header.

---

## Usage

### Model Ripper — OBJ + textures as ZIP

1. Open a model page, for example `https://sketchfab.com/3d-models/<slug>-<id>`.
2. Wait until the 3D viewer has loaded and the button label stops changing, e.g.
   `DOWNLOAD (meshes: 9, textures: 4)` or `DOWNLOAD (meshes: 5, textures: 26)`.
   - The first number is the number of captured meshes.
   - The second is captured textures / total textures known to the viewer (`4` with no `/` means all known textures are captured).
3. Click **DOWNLOAD** (red text in the viewer's title bar; if there is no title bar, an amber floating button appears at the top right).
4. The label changes to `PREPARING...`, then `PACKING n/total...`, then `WRITING ZIP (n FILES)...`, and after a moment the browser downloads `<Model Name>.zip`.

What ends up in the ZIP:

- `model_0.obj`, `model_1.obj`, … — one file per captured mesh, containing vertices (`v`), UVs (`vt`, when present), normals (`vn`, when present), and faces (`f`).
- `<texture name>.png` for textures with Sketchfab's protection key (`pk`) — captured by reading the decoded pixels back from the GPU at full resolution.
- `<texture name>.<ext>` (original `.png` / `.jpg` / `.webp` …) for unprotected textures — fetched directly from Sketchfab's media URL at the highest available resolution.

Notes:

- Textures are named after Sketchfab's texture names (sanitized, de-duplicated with `_1`, `_2`, … if needed).
- Clicking before the model has finished loading is fine: the export waits up to a few seconds for in-flight texture readbacks, then packs what is available. If it reports `nothing captured yet`, wait for the viewer to finish loading and click again.
- Models with many 4K textures can produce large ZIPs (hundreds of MB). PNGs are stored uncompressed (already compressed) and OBJ text is deflated with the browser's native compressor, so packing is usually fast and memory usage stays low.
- Archives are standard ZIP32 (limit: 4 GB total, 65,535 files); a clear error is logged if a model exceeds this.

### Texture Dumper — individual texture files

1. On a normal model page, click **DOWNLOAD TEXTURES (EMBED)** (top left). This opens the standalone embed page (`https://sketchfab.com/models/<uid>/embed?...`) in a new tab. You can also open that embed URL yourself.
2. On the embed page, a **SKETCHFAB TEXTURES** panel appears at the top right and shows progress, for example:
   - `waiting for viewer uploads (0/4)`
   - `textures uploaded - click to capture`
   - `all textures ready`
3. Click **Download textures (done/total)**. Each texture is saved as a separate file under its original name (the browser may ask once to allow multiple downloads).
4. If some textures are still missing, let the viewer finish loading (and rotate the model once to make sure every material is drawn), then click again. Already-captured textures are not downloaded twice.

What it captures:

- Protected textures (`pk`): decoded on the GPU by the viewer and read back from the WebGL render target, saved as PNG.
- Plain textures (no `pk`): fetched directly in their original format.
- Works on both WebGL 1 and WebGL 2 contexts.

---

## How it works (brief)

**Model Ripper**

1. Runs at `document-start` and intercepts the insertion of Sketchfab viewer bundles (`/web/dist/*.js`, `standaloneViewer`) before they execute.
2. Patches a few known minified spots in the viewer bundle (verified against the bundles served on 2026-12-20) so the viewer calls a handful of page-side hooks:
   - `drawhookcanvas` — selects the highest-quality image variant for each texture and records its name.
   - `drawhookimg` — reads protected textures back from WebGL after the viewer decodes them.
   - `attachbody` — records every mesh the viewer draws.
3. On **DOWNLOAD** it converts captured meshes to OBJ, computes CRC32 over the captured texture blobs and writes the ZIP itself, then triggers a normal browser download via a `Blob` URL.

**Texture Dumper**

1. Reads the prefetched texture list from `#js-dom-data-prefetched-data` before the viewer consumes it, and forces the viewer to request the highest-resolution variant of every texture.
2. Hooks `WebGLRenderingContext` / `WebGL2RenderingContext` (`createTexture`, `bindTexture`, `texImage2D`, `deleteTexture`) to link decoded GPU render targets to their source textures.
3. On **Download textures** it attaches each protected target to a framebuffer, reads the pixels with `readPixels()`, flips them, and saves a PNG; plain textures are fetched directly.

---

## Verified behaviour

Tested in Microsoft Edge (Chromium, headless) against live Sketchfab pages on 2026-12-20:

- Viewer bundle anchors matched: 4 patches in `2b5a2346…-v2.js` and 1 in `57542ae9…-v2.js`; patched bundles parse and run.
- Model Ripper on a 500k-vertex model: real mouse click → 9 OBJ meshes + 4 PNG textures (2048×2048) in a 52.7 MB ZIP.
- Model Ripper on a 26-texture 4K model ("Micro Draco AK Pistol - Gold Plated"): real mouse click → 5 OBJ meshes + 26 PNG textures, 31 files, 297 MB ZIP, packed in about a second; extracted and CRC-validated with .NET.
- Texture Dumper on the embed page: 4/4 textures captured and downloaded under their original names.

Automated checks also cover the OBJ writer (draw ranges, UV/normal attribute selection, triangle strips/fans) and ZIP output.

---

## Troubleshooting

| Symptom | Likely cause / fix |
| --- | --- |
| No button appears on a model page | The userscript manager has no user-script access (Chrome/Edge), the scripts are disabled, or the page was not reloaded. Check the extension dashboard, enable **Allow user scripts**, reload. |
| Button appears but clicking does nothing | Make sure you are on version `1.1.0` (older `1.0.0` had a `pointer-events` bug inside Sketchfab's title bar). Also check the browser console for `[SketchfabRipper]` messages. |
| Console logs `no anchors matched in viewer bundle` | Sketchfab changed its minified viewer. The `PATCHES` regex list at the bottom of `sketchfab-model-ripper.user.js` needs updating. The original viewer is left untouched so the page still works. |
| Console logs `the userscript manager runs this script in an isolated sandbox` | Use Tampermonkey or Violentmonkey and keep `@inject-into page` / `@sandbox JavaScript` in the header. The ripper intentionally does not patch the viewer in that state. |
| Label shows `textures: 0/4` for a long time | The viewer is still decoding/uploading protected textures. Wait for the label to reach `textures: 4` or click anyway — the export waits a few seconds for pending textures. Models with many 4K textures take longer to upload on slower GPUs. |
| `nothing captured yet - wait for the model to load and try again` | Clicked before the viewer had drawn any mesh/texture. Wait for the model to load and the counts to update. |
| Browser blocks the download or asks about multiple downloads | Allow downloads for `sketchfab.com`. The Texture Dumper saves each texture separately, which can trigger the browser's "allow multiple downloads" prompt. |
| ZIP is missing some textures | Some textures may not have been drawn yet or the viewer skipped them. Rotate the model / change camera to force drawing, wait for `textures: N`, then export again. Protected textures only exist after the GPU decode path has run. |
| Importing an OBJ shows no material/texture | OBJ output is geometry only (`v`, `vt`, `vn`, `f`); no `.mtl`/`usemtl`/`map_Kd` is written. Assign the matching `<name>.png` textures in your 3D tool. |
| Model looks offset/unscaled in my editor | Meshes are exported in local space (as the original script did), without node transforms. |
| `export failed: archive exceeds the 4 GB ZIP32 limit` | More than 4 GB uncompressed-captured data. Use the Texture Dumper or a lower texture resolution setting. |

Console messages are prefixed with `[SketchfabRipper]` or `[SketchfabTextureDumper]`.

---

## Limitations

- **OBJ only:** geometry with positions, UVs and normals; no materials, rigs, skin weights, morph targets or animation. The fork-style GLB/FBX exporters are not included.
- **Texture resolution** is limited by what the viewer loads/decodes and your GPU's maximum texture size.
- **Sketchfab changes:** the ripper patches minified viewer code by pattern; if Sketchfab ships a new bundle layout the anchors may stop matching (the dumper is less fragile as it only hooks WebGL).
- **Protected textures** depend on the viewer's GPU decode path. If Sketchfab changes its protection scheme, GPU readback may stop working.
- **Firefox:** works best with Violentmonkey or Tampermonkey. Sandboxed managers (Greasemonkey 4, forced sandbox) leave the viewer unpatched by design.
- **Mobile browsers:** not targeted (most mobile browsers cannot run userscripts).

---

## Repository layout

```
sketchfab-model-ripper.user.js    # Model Ripper V5+ 1.1.0
sketchfab-texture-dumper.user.js  # Texture Dumper V5+ 1.0.0
README.md
```

## License

MIT — see the script headers. Original extraction concept and initial scripts by **Risk**; updated, fixed and optimized in this repository.
