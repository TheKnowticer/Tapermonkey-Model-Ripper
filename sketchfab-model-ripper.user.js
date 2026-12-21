// ==UserScript==
// @name         Sketchfab Model Ripper V5+
// @namespace    https://greasyfork.org/users/1213259
// @version      1.1.0
// @description  Download Sketchfab models (OBJ meshes + full-resolution textures as a ZIP)
// @author       Risk (updated)
// @license      MIT
// @match        https://sketchfab.com/3d-models/*
// @match        https://www.sketchfab.com/3d-models/*
// @match        https://sketchfab.com/models/*
// @match        https://www.sketchfab.com/models/*
// @run-at       document-start
// @grant        unsafeWindow
// @inject-into  page
// @sandbox      JavaScript
// ==/UserScript==

/*
 * How it works
 * ------------
 * The Sketchfab viewer is a minified bundle. This script intercepts the bundle
 * before it runs (sync XHR + inline re-injection), inserts a few hook calls and
 * then collects data while the viewer works:
 *
 *   patch_0/1/2  renderInto()  -> read back protected ("pk") textures from WebGL
 *   patch_3      getResourceImage() -> pick the best texture variant + its name
 *   patch_4      drawGeometry() -> remember every mesh the viewer draws
 *
 * On DOWNLOAD the meshes are written as Wavefront OBJ and the textures as PNG
 * (GPU readback) or their original file (plain images) into a single ZIP.
 *
 * Changes in this version (vs 0.9.1)
 * -----------------------------------
 * - Only the newly inserted <script> is handled. The old script looped over all
 *   children of <head> on every DOM mutation, re-patching and re-running the
 *   viewer bundle again and again (leaking WebGL contexts and RAM).
 * - Patches are applied on a per-bundle basis and only when an anchor matched;
 *   untouched bundles are left alone instead of being re-injected.
 * - Each bundle URL is patched once; duplicate loads are dropped.
 * - Regexes no longer carry the /g flag across exec() calls (lastIndex bug).
 * - Prepared for MV3 / Firefox sandboxes (@inject-into page + a page-access probe).
 * - Fixed infinite loop in drawhookcanvas when an image width is 0.
 * - Texture capture: picks the best variant by pixel area, never downgrades what
 *   the viewer asked for, keeps true 32/64/128px textures, de-duplicates repeated
 *   reads (no more readPixels + toBlob every frame), sanitises + de-duplicates names.
 * - Plain (non-"pk") textures are fetched directly instead of waiting for a GPU
 *   readback that never happens for them.
 * - drawhookimg now guards missing frames/images, uses currentSrc and tracks its
 *   async toBlob() so the ZIP waits for textures that are still encoding.
 * - OBJ export: array + join instead of O(n^2) string concatenation, respects the
 *   primitive draw range (offset/count) of shared index buffers, scans TexCoordN
 *   attributes properly, supports TRIANGLE_FAN, skips empty meshes, de-duplicates
 *   re-instanced meshes.
 * - ZIP: fresh archive per export (the old one accumulated files between clicks),
 *   PNGs stored uncompressed (they are already compressed), OBJ deflated.
 * - Built-in ZIP writer (no JSZip / @require / CDN dependency). JSZip loaded every
 *   texture blob fully into RAM and copied it again into the archive, which made
 *   packing models with dozens of 4K textures stall or run out of memory. The
 *   built-in writer computes CRC32 by streaming each blob, stores images as-is
 *   (the final Blob references them, no copy), compresses OBJ text with native
 *   CompressionStream when available, and reports per-file progress.
 * - Robust button: titlebar button if available, otherwise a floating button,
 *   with pointer-events re-enabled (Sketchfab's .titlebar uses pointer-events:none).
 */

(() => {
    'use strict';

    const W = (typeof unsafeWindow !== 'undefined' && unsafeWindow) || window;
    const DOC = document;
    const TAG = '[SketchfabRipper]';
    const log = (...a) => console.log(TAG, ...a);
    const warn = (...a) => console.warn(TAG, ...a);
    const error = (...a) => console.error(TAG, ...a);

    if (W.__skfbRipperInstalled) return;
    W.__skfbRipperInstalled = true;

    const CONFIG = {
        MAX_MODELS: 5000,
        TEXTURE_WAIT_TOTAL_MS: 8000,   // max wait for textures still decoding on export
        TEXTURE_WAIT_IDLE_MS: 2500,    // stop waiting after this long without progress
        MIN_TEXTURE_SIDE: 16,
    };

    // ------------------------------------------------------------------------
    // State
    // ------------------------------------------------------------------------
    const state = {
        models: [],
        seenObjects: new WeakSet(),
        seenGeometryKeys: new Set(),
        textures: new Map(),           // normalized url -> texture entry
        usedTextureNames: new Set(),
        exporting: false,
        exportStatus: '',
    };
    W.allmodel = state.models;

    // ------------------------------------------------------------------------
    // Small helpers
    // ------------------------------------------------------------------------
    const normUrl = (u) => String(u || '').split('#')[0].split('?')[0];

    function flipRows(data, width, height) {
        const rowBytes = width * 4;
        const half = height >> 1;
        if (half < 1) return;
        const tmp = new Uint8Array(rowBytes);
        for (let y = 0; y < half; y++) {
            const top = y * rowBytes;
            const bottom = (height - 1 - y) * rowBytes;
            tmp.set(data.subarray(top, top + rowBytes));
            data.copyWithin(top, bottom, bottom + rowBytes);
            data.set(tmp, bottom);
        }
    }

    function sanitizeName(raw, fallback) {
        let s = '';
        if (raw) {
            s = String(raw);
            try { s = decodeURIComponent(s); } catch (_) { /* keep raw */ }
        }
        s = s
            .replace(/\.(jpe?g|png|webp|gif|ktx2?|basis|bmp|tga|tiff?)$/i, '')
            .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '_')
            .replace(/\s+/g, ' ')
            .replace(/^\.+/, '')
            .trim()
            .slice(0, 120);
        return s || fallback || 'texture';
    }

    function extFromUrl(url, mime) {
        const m = /\.(png|jpe?g|webp|gif|bmp)(?:$|[?#])/i.exec(url || '');
        if (m) return '.' + m[1].toLowerCase().replace('jpeg', 'jpg');
        if (mime) {
            if (/jpe?g/i.test(mime)) return '.jpg';
            if (/webp/i.test(mime)) return '.webp';
            if (/gif/i.test(mime)) return '.gif';
            if (/bmp/i.test(mime)) return '.bmp';
        }
        return '.png';
    }

    function saveBlob(blob, filename) {
        const url = URL.createObjectURL(blob);
        const a = DOC.createElement('a');
        a.href = url;
        a.download = filename;
        a.rel = 'noopener';
        a.style.display = 'none';
        (DOC.body || DOC.documentElement).appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
    }

    // ------------------------------------------------------------------------
    // Texture capture (page-side hooks)
    // ------------------------------------------------------------------------
    function hasProtectionKey(img, attrs) {
        const k = img && Object.prototype.hasOwnProperty.call(img, 'pk') ? img.pk : (attrs && attrs.pk);
        return !(k === undefined || k === null || k === '');
    }

    function uniqueTextureName(raw, fallback) {
        const base = sanitizeName(raw, fallback);
        let name = base;
        let n = 1;
        while (state.usedTextureNames.has(name.toLowerCase())) name = base + '_' + (n++);
        state.usedTextureNames.add(name.toLowerCase());
        return name;
    }

    function registerTexture(img, attrs) {
        const url = img && img.url;
        if (!url) return null;
        const key = normUrl(url);
        const existing = state.textures.get(key);
        if (existing) return existing;

        let rawName = attrs && attrs.name;
        if (!rawName) {
            rawName = key.split('/').pop() || '';
            try { rawName = decodeURIComponent(rawName); } catch (_) { /* keep raw */ }
        }
        const name = uniqueTextureName(rawName, 'texture');
        const keyed = hasProtectionKey(img, attrs);
        const entry = {
            key,
            url,
            name,
            keyed,
            ext: keyed ? '.png' : extFromUrl(url),
            blob: null,
            status: keyed ? 'waiting' : 'pending', // waiting | pending | encoding | done | failed
            pending: null,
        };
        state.textures.set(key, entry);

        if (!keyed) {
            // Plain image: the viewer uploads it straight to WebGL, renderInto() never
            // runs for it, so fetch the original file instead.
            entry.pending = fetch(url, { credentials: 'omit' })
                .then((res) => {
                    if (!res.ok) throw new Error('HTTP ' + res.status);
                    return res.blob();
                })
                .then((blob) => {
                    entry.blob = blob;
                    entry.ext = extFromUrl(url, blob.type);
                    entry.status = 'done';
                    return blob;
                })
                .catch((e) => {
                    entry.status = 'failed';
                    warn(`texture download failed (${name}): ${e && e.message ? e.message : e}`);
                    return null;
                })
                .finally(() => {
                    entry.pending = null;
                    updateButton();
                });
        }

        updateButton();
        return entry;
    }

    // Called from the patched viewer: getResourceImage(e, t) -> e = window.drawhookcanvas(e, this._imageModel)
    W.drawhookcanvas = function (image, imageModel) {
        try {
            if (!image) return image;
            const attrs = imageModel && imageModel.attributes;
            const images = attrs && attrs.images;
            if (!Array.isArray(images) || !images.length) return image;

            const eW = image.width | 0;
            const eH = image.height | 0;
            const eArea = eW * eH;
            const wantAlpha = !!(image.options && image.options.format === 'A');
            const isSmallSquare = eW === eH && (eW === 32 || eW === 64 || eW === 128);

            let best = null;
            let bestArea = -1;
            let bestSize = -1;
            for (let i = 0; i < images.length; i++) {
                const img = images[i];
                if (!img || !img.url) continue;
                if (wantAlpha && !(img.options && img.options.format === 'A')) continue;
                const w = img.width | 0;
                const h = img.height | 0;
                if (w <= 0 || h <= 0) continue;
                const area = w * h;
                const size = img.size || 0;
                if (area > bestArea || (area === bestArea && size > bestSize)) {
                    best = img;
                    bestArea = area;
                    bestSize = size;
                }
            }
            if (!best) return image;

            // Never downgrade below what the viewer asked for.
            let chosen = best;
            if (eArea > bestArea) chosen = image;

            // A tiny square request is usually a low-res placeholder. Keep it for now and
            // wait for the full-size request, unless no larger variant exists at all.
            if (isSmallSquare && bestArea > eArea) return image;

            registerTexture(chosen, attrs);
            return chosen;
        } catch (err) {
            warn('drawhookcanvas failed', err);
            return image;
        }
    };

    // Called from the patched viewer: renderInto(e, i, r, image_data) after drawing the quad.
    // gl = WebGL context, args = arguments of the texImage2D() call that uploaded the source image.
    W.drawhookimg = function (gl, args) {
        try {
            const srcEl = args && args[5];
            if (!srcEl) return;
            const url = srcEl.currentSrc || srcEl.src || '';
            if (!url) return;

            const entry = state.textures.get(normUrl(url));
            if (!entry || entry.blob || entry.pending) return;

            const width = (srcEl.naturalWidth || srcEl.width || 0) | 0;
            const height = (srcEl.naturalHeight || srcEl.height || 0) | 0;
            if (width < CONFIG.MIN_TEXTURE_SIDE || height < CONFIG.MIN_TEXTURE_SIDE) return;

            const pixels = new Uint8Array(width * height * 4);
            gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
            flipRows(pixels, width, height);

            const canvas = DOC.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            if (!ctx) return;
            const imageData = ctx.createImageData(width, height);
            imageData.data.set(pixels);
            ctx.putImageData(imageData, 0, 0);

            entry.ext = '.png';
            entry.status = 'encoding';
            entry.pending = new Promise((resolve) => {
                canvas.toBlob((blob) => {
                    canvas.width = 0;
                    canvas.height = 0;
                    if (blob) {
                        entry.blob = blob;
                        entry.status = 'done';
                    } else {
                        entry.status = 'failed';
                    }
                    entry.pending = null;
                    updateButton();
                    resolve(blob || null);
                }, 'image/png');
            });
            updateButton();
        } catch (err) {
            warn('drawhookimg failed', err);
        }
    };

    // ------------------------------------------------------------------------
    // Mesh capture
    // ------------------------------------------------------------------------
    function underModelRoot(obj) {
        let cur = obj && obj._parents && obj._parents[0];
        for (let guard = 0; cur && guard < 256; guard++) {
            if (cur._name === 'Scene - RootModel') return true;
            cur = cur._parents && cur._parents[0];
        }
        return false;
    }

    const SKIP_MESH_NAMES = new Set(['composer layer', 'Ground - Geometry']);

    function geometrySignature(obj) {
        const v = obj && obj._attributes && obj._attributes.Vertex && obj._attributes.Vertex._elements;
        if (!v || !v.length) return '';
        const n = v.length;
        const parts = [n];
        const samples = 15;
        for (let k = 0; k < samples; k++) parts.push(v[Math.floor(k * (n - 1) / (samples - 1))]);
        const p = obj._primitives && obj._primitives[0];
        if (p) {
            const idx = p.indices && p.indices._elements;
            parts.push(p.mode, p.count, p.offset, idx ? idx.length : -1);
        }
        return parts.join(',');
    }

    // Called from the patched viewer: drawGeometry(t) -> try { window.attachbody(t) } catch {}
    W.attachbody = function (obj) {
        try {
            if (!obj || state.seenObjects.has(obj)) return;
            state.seenObjects.add(obj);

            const name = obj._name;
            const ssName = obj.stateset && obj.stateset._name;
            const parentName = obj._parents && obj._parents[0] && obj._parents[0]._name;
            if (!name && !ssName && !parentName && !underModelRoot(obj)) return;
            if (SKIP_MESH_NAMES.has(name) || SKIP_MESH_NAMES.has(ssName)) return;
            if (!obj._attributes || !obj._attributes.Vertex || !obj._attributes.Vertex._elements) return;
            if (state.models.length >= CONFIG.MAX_MODELS) return;

            const displayName = ssName || name || parentName || '';
            const sig = geometrySignature(obj);
            if (sig) {
                const dedupeKey = displayName + '|' + sig;
                if (state.seenGeometryKeys.has(dedupeKey)) return;
                state.seenGeometryKeys.add(dedupeKey);
            }

            state.models.push(obj);
            updateButton();
            log(`mesh #${state.models.length}: ${displayName || '(unnamed)'} ` +
                `(${(obj._attributes.Vertex._elements.length / 3) | 0} vertices)`);
        } catch (err) {
            warn('attachbody failed', err);
        }
    };

    // ------------------------------------------------------------------------
    // OBJ writer
    // ------------------------------------------------------------------------
    function parseobj(obj) {
        const attr = obj && obj._attributes;
        if (!attr) return null;
        const vertex = attr.Vertex && attr.Vertex._elements;
        if (!vertex || !vertex.length) return null;
        const vertexCount = (vertex.length / 3) | 0;

        let normal = attr.Normal && attr.Normal._elements;
        if (normal && normal.length < vertexCount * 3) normal = null;

        // Sketchfab assigns arbitrary TexCoordN indices per mesh, so pick the lowest N present.
        let uv = null;
        let uvIndex = Infinity;
        for (const key of Object.keys(attr)) {
            const m = /^TexCoord(\d+)$/.exec(key);
            if (!m) continue;
            const el = attr[key] && attr[key]._elements;
            if (!el || el.length < vertexCount * 2) continue; // ignore missing/partial UV sets
            const n = parseInt(m[1], 10);
            if (n < uvIndex) {
                uvIndex = n;
                uv = el;
            }
        }

        const primitives = [];
        const prims = obj._primitives || [];
        for (let i = 0; i < prims.length; i++) {
            const p = prims[i];
            if (!p) continue;
            const el = p.indices && p.indices._elements;
            if (!el || !el.length) continue;

            // The viewer may share one index buffer between several objects and draw only a
            // slice of it (offset is in bytes, count in indices). Export only what is drawn.
            const total = el.length;
            const bpe = el.BYTES_PER_ELEMENT || 2;
            let count = typeof p.count === 'number'
                ? p.count
                : (typeof p.getCount === 'function' ? p.getCount() : total);
            let first = (typeof p.offset === 'number' && p.offset > 0) ? Math.floor(p.offset / bpe) : 0;
            if (!(count > 0) || count > total) count = total;
            if (!(first >= 0) || first >= total) {
                first = 0;
                count = total;
            }
            if (first + count > total) count = total - first;
            const indices = (first === 0 && count === total) ? el : el.subarray(first, first + count);
            const mode = (p.mode === undefined || p.mode === null) ? 4 : p.mode;
            primitives.push({ mode, indices });
        }
        if (!primitives.length) return null;

        return { vertex, normal, uv, primitives };
    }

    function buildObj(parsed, name) {
        const v = parsed.vertex;
        const vn = parsed.normal;
        const vt = parsed.uv;
        const hasN = !!vn;
        const hasT = !!vt;
        const lines = ['o ' + name];

        for (let i = 0, n = v.length; i + 2 < n; i += 3) {
            lines.push('v ' + v[i] + ' ' + v[i + 1] + ' ' + v[i + 2]);
        }
        if (hasN) {
            for (let i = 0, n = vn.length; i + 2 < n; i += 3) {
                lines.push('vn ' + vn[i] + ' ' + vn[i + 1] + ' ' + vn[i + 2]);
            }
        }
        if (hasT) {
            for (let i = 0, n = vt.length; i + 1 < n; i += 2) {
                lines.push('vt ' + vt[i] + ' ' + vt[i + 1]);
            }
        }
        lines.push('s on');

        let faces = 0;
        const pushTri = (ia, ib, ic) => {
            ia++; ib++; ic++;
            if (hasT && hasN) {
                lines.push('f ' + ia + '/' + ia + '/' + ia + ' ' + ib + '/' + ib + '/' + ib + ' ' + ic + '/' + ic + '/' + ic);
            } else if (hasT) {
                lines.push('f ' + ia + '/' + ia + ' ' + ib + '/' + ib + ' ' + ic + '/' + ic);
            } else if (hasN) {
                lines.push('f ' + ia + '//' + ia + ' ' + ib + '//' + ib + ' ' + ic + '//' + ic);
            } else {
                lines.push('f ' + ia + ' ' + ib + ' ' + ic);
            }
            faces++;
        };

        for (let pi = 0; pi < parsed.primitives.length; pi++) {
            const prim = parsed.primitives[pi];
            const idx = prim.indices;
            const len = idx.length;
            if (prim.mode === 4) {               // TRIANGLES
                for (let j = 0; j + 2 < len; j += 3) pushTri(idx[j], idx[j + 1], idx[j + 2]);
            } else if (prim.mode === 5) {        // TRIANGLE_STRIP
                for (let j = 0; j + 2 < len; j++) {
                    if (j & 1) pushTri(idx[j], idx[j + 2], idx[j + 1]);
                    else pushTri(idx[j], idx[j + 1], idx[j + 2]);
                }
            } else if (prim.mode === 6) {        // TRIANGLE_FAN
                for (let j = 1; j + 1 < len; j++) pushTri(idx[0], idx[j], idx[j + 1]);
            }
        }
        if (!faces) return null;
        return lines.join('\n') + '\n';
    }

    // ------------------------------------------------------------------------
    // Export
    // ------------------------------------------------------------------------
    function textureCounts() {
        let done = 0;
        let active = 0;
        let waiting = 0;
        for (const e of state.textures.values()) {
            if (e.blob) done++;
            else if (e.pending) active++;
            else if (e.status === 'waiting') waiting++;
        }
        return { done, active, waiting, total: state.textures.size };
    }

    function waitForTextures() {
        return new Promise((resolve) => {
            const c0 = textureCounts();
            if (c0.done === c0.total || (c0.waiting === 0 && c0.active === 0)) {
                resolve(c0);
                return;
            }
            const start = Date.now();
            let lastDone = c0.done;
            let lastChange = start;
            const timer = setInterval(() => {
                const c = textureCounts();
                const now = Date.now();
                if (c.done !== lastDone) {
                    lastDone = c.done;
                    lastChange = now;
                }
                updateButton();
                const stillWorking = c.active > 0 || c.waiting > 0;
                if (!stillWorking ||
                    now - start > CONFIG.TEXTURE_WAIT_TOTAL_MS ||
                    now - lastChange > CONFIG.TEXTURE_WAIT_IDLE_MS) {
                    clearInterval(timer);
                    resolve(c);
                }
            }, 250);
        });
    }

    function getModelTitle() {
        const el = DOC.querySelector('.model-name__label, h1.model-name, h1');
        let t = el && el.textContent ? el.textContent.trim() : '';
        if (!t) t = (DOC.title || '').replace(/\s*[-|]\s*(3D model|Sketchfab).*$/i, '').trim();
        return sanitizeName(t, 'model');
    }

    // ------------------------------------------------------------------------
    // ZIP writer
    // ------------------------------------------------------------------------
    // Images are already compressed and can be huge (4K PNGs are 10-70 MB each),
    // so they are stored (method 0) without ever being copied into JS memory:
    // CRC32 is computed by streaming each blob and the final archive is a Blob
    // that references the texture blobs directly. OBJ text is deflated with the
    // browser's native CompressionStream when available (falls back to STORE).
    const CRC_TABLE = (() => {
        const table = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
            table[n] = c >>> 0;
        }
        return table;
    })();

    function crc32Update(crc, bytes) {
        const table = CRC_TABLE;
        let c = crc;
        for (let i = 0, n = bytes.length; i < n; i++) c = table[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
        return c;
    }

    function crc32Bytes(bytes) {
        return (crc32Update(0xFFFFFFFF, bytes) ^ 0xFFFFFFFF) >>> 0;
    }

    async function crc32Blob(blob) {
        let crc = 0xFFFFFFFF;
        if (typeof blob.stream === 'function') {
            const reader = blob.stream().getReader();
            for (;;) {
                const step = await reader.read();
                if (step.done) break;
                crc = crc32Update(crc, step.value);
            }
        } else {
            crc = crc32Update(crc, new Uint8Array(await blob.arrayBuffer()));
        }
        return (crc ^ 0xFFFFFFFF) >>> 0;
    }

    async function deflateRaw(bytes) {
        const CS = W.CompressionStream || (typeof CompressionStream !== 'undefined' ? CompressionStream : null);
        const Resp = W.Response || (typeof Response !== 'undefined' ? Response : null);
        if (!CS || !Resp) return null;
        try {
            const stream = new Blob([bytes]).stream().pipeThrough(new CS('deflate-raw'));
            return new Uint8Array(await new Resp(stream).arrayBuffer());
        } catch (_) {
            return null;
        }
    }

    function dosDateTime(d) {
        const time = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() >> 1) & 31);
        const date = (((d.getFullYear() - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
        return { time, date };
    }

    // entries: [{ name, data: Blob|Uint8Array, method, crc, compSize, uncompSize }]
    function buildZipBlob(entries) {
        const enc = new TextEncoder();
        const { time, date } = dosDateTime(new Date());

        const makeLocalHeader = (e, nameBytes) => {
            const buf = new Uint8Array(30 + nameBytes.length);
            const dv = new DataView(buf.buffer);
            dv.setUint32(0, 0x04034b50, true);
            dv.setUint16(4, 20, true);        // version needed
            dv.setUint16(6, 0x0800, true);    // UTF-8 names
            dv.setUint16(8, e.method, true);
            dv.setUint16(10, time, true);
            dv.setUint16(12, date, true);
            dv.setUint32(14, e.crc, true);
            dv.setUint32(18, e.compSize, true);
            dv.setUint32(22, e.uncompSize, true);
            dv.setUint16(26, nameBytes.length, true);
            dv.setUint16(28, 0, true);        // extra length
            buf.set(nameBytes, 30);
            return buf;
        };

        const makeCentralHeader = (e, nameBytes, localOffset) => {
            const buf = new Uint8Array(46 + nameBytes.length);
            const dv = new DataView(buf.buffer);
            dv.setUint32(0, 0x02014b50, true);
            dv.setUint16(4, 20, true);        // version made by
            dv.setUint16(6, 20, true);        // version needed
            dv.setUint16(8, 0x0800, true);    // UTF-8 names
            dv.setUint16(10, e.method, true);
            dv.setUint16(12, time, true);
            dv.setUint16(14, date, true);
            dv.setUint32(16, e.crc, true);
            dv.setUint32(20, e.compSize, true);
            dv.setUint32(24, e.uncompSize, true);
            dv.setUint16(28, nameBytes.length, true);
            dv.setUint16(30, 0, true);        // extra length
            dv.setUint16(32, 0, true);        // comment length
            dv.setUint16(34, 0, true);        // disk number start
            dv.setUint16(36, 0, true);        // internal attributes
            dv.setUint32(38, 0, true);        // external attributes
            dv.setUint32(42, localOffset, true);
            buf.set(nameBytes, 46);
            return buf;
        };

        const parts = [];
        const centralParts = [];
        let offset = 0;
        let centralSize = 0;

        for (let i = 0; i < entries.length; i++) {
            const e = entries[i];
            if (e.compSize > 0xFFFFFFFF || e.uncompSize > 0xFFFFFFFF || offset > 0xFFFFFFFF) {
                throw new Error('archive exceeds the 4 GB ZIP32 limit at ' + e.name);
            }
            const nameBytes = enc.encode(e.name);
            const local = makeLocalHeader(e, nameBytes);
            parts.push(local, e.data);
            const central = makeCentralHeader(e, nameBytes, offset);
            centralParts.push(central);
            centralSize += central.length;
            offset += local.length + e.compSize;
        }
        if (entries.length > 0xFFFF) throw new Error('too many files for ZIP32');

        const centralOffset = offset;
        if (centralOffset + centralSize > 0xFFFFFFFF) {
            throw new Error('archive exceeds the 4 GB ZIP32 limit');
        }

        const eocd = new Uint8Array(22);
        const dv = new DataView(eocd.buffer);
        dv.setUint32(0, 0x06054b50, true);
        dv.setUint16(4, 0, true);                    // disk number
        dv.setUint16(6, 0, true);                    // central directory disk
        dv.setUint16(8, entries.length, true);       // entries on this disk
        dv.setUint16(10, entries.length, true);      // total entries
        dv.setUint32(12, centralSize, true);
        dv.setUint32(16, centralOffset, true);
        dv.setUint16(20, 0, true);                   // comment length

        return new Blob([...parts, ...centralParts, eocd], { type: 'application/zip' });
    }

    async function exportAll() {
        if (state.exporting) return;
        state.exporting = true;
        state.exportStatus = 'PREPARING...';
        updateButton();
        try {
            await waitForTextures();
            const textEncoder = new TextEncoder();

            // Build OBJ texts first (synchronous, fast) so progress can count real files.
            const objJobs = [];
            for (let i = 0; i < state.models.length; i++) {
                const parsed = parseobj(state.models[i]);
                if (!parsed) continue;
                const name = 'model_' + objJobs.length;
                const text = buildObj(parsed, name);
                if (!text) continue;
                objJobs.push({ name: name + '.obj', text });
            }
            const textureEntries = [];
            for (const entry of state.textures.values()) {
                if (entry.blob && entry.blob.size > 0) textureEntries.push(entry);
            }
            const totalFiles = objJobs.length + textureEntries.length;
            if (!totalFiles) {
                warn('nothing captured yet - wait for the model to load and try again');
                return;
            }

            log(`packing ${objJobs.length} mesh(es) and ${textureEntries.length} texture(s)...`);
            const entries = [];
            let done = 0;
            const setProgress = () => {
                state.exportStatus = `PACKING ${done}/${totalFiles}...`;
                updateButton();
            };

            for (const job of objJobs) {
                setProgress();
                await new Promise((r) => setTimeout(r, 0));
                const raw = textEncoder.encode(job.text);
                const crc = crc32Bytes(raw);
                const deflated = await deflateRaw(raw);
                const useDeflate = !!(deflated && deflated.length < raw.length);
                entries.push({
                    name: job.name,
                    data: useDeflate ? deflated : raw,
                    method: useDeflate ? 8 : 0,
                    crc,
                    compSize: useDeflate ? deflated.length : raw.length,
                    uncompSize: raw.length,
                });
                done++;
            }

            for (const entry of textureEntries) {
                setProgress();
                await new Promise((r) => setTimeout(r, 0));
                const blob = entry.blob;
                const crc = await crc32Blob(blob);
                entries.push({
                    name: entry.name + entry.ext,
                    data: blob,
                    method: 0,
                    crc,
                    compSize: blob.size,
                    uncompSize: blob.size,
                });
                done++;
            }

            state.exportStatus = `WRITING ZIP (${totalFiles} FILES)...`;
            updateButton();
            await new Promise((r) => setTimeout(r, 0));

            const blob = buildZipBlob(entries);
            saveBlob(blob, getModelTitle() + '.zip');
            log(`saved ZIP: ${objJobs.length} mesh(es), ${textureEntries.length} texture(s), ${(blob.size / 1048576).toFixed(1)} MB`);
        } catch (err) {
            error('export failed', err);
        } finally {
            state.exporting = false;
            state.exportStatus = '';
            updateButton();
        }
    }

    // ------------------------------------------------------------------------
    // UI
    // ------------------------------------------------------------------------
    let buttonEl = null;
    let buttonPoll = null;

    function buttonLabel() {
        if (state.exporting) return state.exportStatus || 'PACKING...';
        const c = textureCounts();
        let tex = `textures: ${c.done}`;
        if (c.total > c.done) tex += '/' + c.total;
        return `DOWNLOAD  (meshes: ${state.models.length}, ${tex})`;
    }

    function updateButton() {
        if (!buttonEl) return;
        const label = buttonLabel();
        if (buttonEl.__label === label) return;
        buttonEl.__label = label;
        const span = buttonEl.querySelector('[data-label]') || buttonEl;
        span.textContent = label;
        if ('disabled' in buttonEl) buttonEl.disabled = state.exporting;
        buttonEl.style.opacity = state.exporting ? '0.7' : '1';
    }

    function addButton() {
        if (buttonEl && buttonEl.isConnected) return true;
        if (!DOC.body) return false;
        const titlebar = DOC.querySelector('.titlebar');

        const btn = DOC.createElement('button');
        btn.type = 'button';
        btn.id = 'skfb-ripper-btn';
        btn.title = 'Build a ZIP with the captured OBJ meshes and textures';
        const label = DOC.createElement('span');
        label.setAttribute('data-label', '');
        btn.appendChild(label);
        btn.addEventListener('click', (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            exportAll();
        });

        if (titlebar) {
            // Sketchfab's .titlebar overlay uses pointer-events:none (children opt back in),
            // so the button must explicitly re-enable pointer events or clicks fall through
            // to the canvas.
            btn.className = 'control';
            btn.style.cssText = 'pointer-events:auto;position:relative;z-index:10;background:transparent;border:0;color:#ff4d4d;font:700 13px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;letter-spacing:.04em;cursor:pointer;padding:8px 12px;';
            label.style.pointerEvents = 'auto';
            titlebar.appendChild(btn);
        } else {
            btn.style.cssText = 'pointer-events:auto;position:fixed;top:64px;right:16px;z-index:2147483647;background:rgba(20,20,24,.92);color:#ffb454;border:1px solid #555;border-radius:8px;padding:10px 14px;font:700 12px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;cursor:pointer;box-shadow:0 4px 18px rgba(0,0,0,.45);';
            DOC.body.appendChild(btn);
        }
        buttonEl = btn;
        updateButton();
        return true;
    }

    function scheduleButton() {
        if (buttonPoll) return;
        let tries = 0;
        const tick = () => {
            if (buttonEl && buttonEl.isConnected) {
                clearInterval(buttonPoll);
                buttonPoll = null;
                return;
            }
            tries++;
            if (DOC.body) {
                const titlebar = DOC.querySelector('.titlebar');
                // Give the site header a few seconds to render before falling back to a floating button.
                if (titlebar || tries >= 8) {
                    addButton();
                    if (buttonEl && buttonEl.isConnected) {
                        clearInterval(buttonPoll);
                        buttonPoll = null;
                        return;
                    }
                }
            }
            if (tries > 240) {
                clearInterval(buttonPoll);
                buttonPoll = null;
            }
        };
        buttonPoll = setInterval(tick, 500);
        tick();
    }

    // ------------------------------------------------------------------------
    // Page-context probe (detects isolated sandboxes that break the hooks)
    // ------------------------------------------------------------------------
    let pageAccessCache;
    function pageAccess() {
        if (pageAccessCache !== undefined) return pageAccessCache;
        const root = DOC.documentElement;
        if (!root) return null;
        const attr = 'data-skfb-ripper-probe';
        try {
            W.__skfbRipperProbe = () => 'ok';
            const s = DOC.createElement('script');
            s.__skfbOwn = true;
            s.textContent = `try{document.documentElement.setAttribute(${JSON.stringify(attr)},window.__skfbRipperProbe())}` +
                `catch(e){document.documentElement.setAttribute(${JSON.stringify(attr)},'denied')}`;
            (DOC.head || root).appendChild(s);
            s.remove();
            const v = root.getAttribute(attr);
            root.removeAttribute(attr);
            try { delete W.__skfbRipperProbe; } catch (_) { /* page property */ }
            pageAccessCache = v === 'ok' ? true : v === 'denied' ? false : null;
        } catch (_) {
            pageAccessCache = null;
        }
        return pageAccessCache;
    }

    // ------------------------------------------------------------------------
    // <script> interceptor (shim for Firefox's removed beforescriptexecute)
    // ------------------------------------------------------------------------
    (() => {
        const callbacks = [];
        W.addBeforeScriptExecuteListener = (f) => {
            if (typeof f !== 'function') throw new Error('Event handler must be a function.');
            callbacks.push(f);
        };
        W.removeBeforeScriptExecuteListener = (f) => {
            for (let i = callbacks.length - 1; i >= 0; i--) {
                if (callbacks[i] === f) callbacks.splice(i, 1);
            }
        };

        class BeforeScriptExecuteEvent {
            constructor(script, target) {
                this.script = script;
                this.target = target;
                this._cancel = false;
                this._replace = null;
                this._stop = false;
            }
            preventDefault() { this._cancel = true; }
            stopPropagation() { this._stop = true; }
            replacePayload(payload) { this._replace = payload; }
        }

        const dispatch = (script, target) => {
            if (!script || script.tagName !== 'SCRIPT' || script.__skfbOwn) return;
            const e = new BeforeScriptExecuteEvent(script, target);
            if (typeof W.onbeforescriptexecute === 'function') {
                try { W.onbeforescriptexecute(e); } catch (err) { error(err); }
            }
            for (let i = 0; i < callbacks.length && !e._stop; i++) {
                try { callbacks[i](e); } catch (err) { error(err); }
            }
            if (e._cancel) {
                script.textContent = '';
                script.remove();
            } else if (typeof e._replace === 'string') {
                script.textContent = e._replace;
            }
        };

        const observer = new MutationObserver((mutations) => {
            for (let i = 0; i < mutations.length; i++) {
                const added = mutations[i].addedNodes;
                for (let j = 0; j < added.length; j++) {
                    const n = added[j];
                    if (n && n.tagName === 'SCRIPT') dispatch(n, mutations[i].target);
                }
            }
        });
        observer.observe(DOC, { childList: true, subtree: true });
    })();

    // ------------------------------------------------------------------------
    // Viewer bundle patching
    // ------------------------------------------------------------------------
    // Non-global regexes: exec() is stateless, no lastIndex leaks between bundles.
    // Verified against the 2026-12 viewer bundles (/web/dist/2b5a...-v2.js and 5754...-v2.js).
    const PATCHES = [
        { id: 'patch_0', anchor: /A\.renderInto\(n,E,R/, insert: () => ',i' },
        { id: 'patch_1', anchor: /g\.renderInto=function\(e,i,r/, insert: () => ',image_data' },
        { id: 'patch_2', anchor: /t\.drawArrays\(t\.TRIANGLES,0,6\)/, insert: () => ',window.drawhookimg(t,image_data)' },
        { id: 'patch_3', anchor: /getResourceImage:function\(e,t\)\{/, insert: () => 'e = window.drawhookcanvas(e,this._imageModel);' },
        { id: 'patch_4', anchor: /(this\._stateCache\.drawGeometry\(this\._graphicContext,t\))/, insert: () => ';try{window.attachbody(t);}catch(_){}' },
    ];
    const TOTAL_PATCHES = PATCHES.length;

    const patchedSrc = new Set();
    const appliedPatches = new Set();

    function patchBundle(js) {
        const applied = [];
        for (let i = 0; i < PATCHES.length; i++) {
            const p = PATCHES[i];
            const m = p.anchor.exec(js);
            if (!m) continue;
            const at = m.index + m[0].length;
            js = js.slice(0, at) + p.insert() + js.slice(at);
            applied.push(p.id);
        }
        return { js, applied };
    }

    W.onbeforescriptexecute = (e) => {
        try {
            const node = e.script || e.target;
            if (!node || node.tagName !== 'SCRIPT' || node.__skfbOwn) return;
            const src = node.src || '';
            if (!src || (src.indexOf('/web/dist/') < 0 && src.indexOf('standaloneViewer') < 0)) return;

            if (pageAccess() === false) {
                error('the userscript manager runs this script in an isolated sandbox; ' +
                    'run it in page context (Tampermonkey/Violentmonkey, @inject-into page)');
                return;
            }

            if (patchedSrc.has(src)) {
                // The viewer bundle is being inserted a second time (viewer re-init):
                // drop it so a second WebGL context / model is not created.
                e.preventDefault();
                e.stopPropagation();
                return;
            }

            // All hooks already placed: leave the remaining bundles untouched.
            if (appliedPatches.size >= TOTAL_PATCHES) return;

            let js = '';
            try {
                const req = new XMLHttpRequest();
                req.open('GET', src, false);
                req.send(null);
                if (req.status >= 200 && req.status < 300) js = req.responseText || '';
                else warn('viewer bundle fetch status', req.status, src.split('/').pop());
            } catch (fe) {
                warn('viewer bundle fetch failed:', fe && fe.message, src.split('/').pop());
            }
            if (!js) return; // leave the original script alone

            const result = patchBundle(js);
            if (!result.applied.length) return; // no anchors: let the original run normally

            patchedSrc.add(src);
            e.preventDefault();
            e.stopPropagation();

            for (const id of result.applied) appliedPatches.add(id);
            const short = src.split('/').pop().split('?')[0];
            log(`patched ${short} -> ${result.applied.join(', ')}`);

            // Run marker: an inline script executes synchronously on appendChild, so if the
            // marker is missing afterwards the bundle threw or CSP blocked the inline script.
            const runKey = short + '#' + Date.now();
            const marker = `\n;(window.__skfbRipperRan=window.__skfbRipperRan||{})[${JSON.stringify(runKey)}]=1;`;
            const s = DOC.createElement('script');
            s.__skfbOwn = true;
            s.type = 'text/javascript';
            s.textContent = result.js + marker;
            (DOC.head || DOC.documentElement).appendChild(s);

            if (
                !(W.__skfbRipperRan && W.__skfbRipperRan[runKey])
            ) {
                warn(`patched bundle did not run to the end (${short}); the page may block inline scripts (CSP). Loading the original bundle.`);
                const fallback = DOC.createElement('script');
                fallback.__skfbOwn = true;
                fallback.src = src;
                (DOC.head || DOC.documentElement).appendChild(fallback);
            }

            scheduleButton();
        } catch (err) {
            error('script interceptor failed', err);
        }
    };

    // Button can also be scheduled early on viewer pages (e.g. if fewer patches match).
    if (W.self !== W.top || /^\/models\//.test(location.pathname)) {
        if (DOC.readyState === 'loading') {
            DOC.addEventListener('DOMContentLoaded', () => scheduleButton(), { once: true });
        } else {
            scheduleButton();
        }
    }

    log('ready');
})();
