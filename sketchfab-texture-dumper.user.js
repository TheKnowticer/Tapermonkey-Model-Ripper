// ==UserScript==
// @name         Sketchfab Texture Dumper V5+
// @namespace    Violentmonkey Scripts
// @version      1.0.0
// @description  Dump all textures of a Sketchfab model at full resolution
// @author       Risk (updated)
// @license      MIT
// @match        *://*.sketchfab.com/3d-models/*
// @match        *://*.sketchfab.com/models/*
// @match        *://sketchfab.com/3d-models/*
// @match        *://sketchfab.com/models/*
// @grant        none
// @run-at       document-start
// ==/UserScript==

/*
 * How it works (updated for the 2026 Sketchfab viewer)
 * -----------------------------------------------------
 * On the embed page (https://sketchfab.com/models/<uid>/embed):
 *  1. The prefetched texture list (/i/models/<uid>/textures) is read from
 *     #js-dom-data-prefetched-data as early as possible and every texture's
 *     image list is replaced by its highest-quality variant, so the viewer
 *     requests the full-resolution image.
 *  2. WebGL is hooked (WebGL1 + WebGL2):
 *       - Plain textures (images without a protection key "pk") are simply
 *         fetched from their original URL and saved with their original format.
 *       - Protected textures ("pk" present) are decoded by the viewer on the GPU
 *         into a render target. The texImage2D hook links that render target to
 *         the source image it was decoded from; on download the target is attached
 *         to a framebuffer, read back with readPixels(), flipped and saved as PNG
 *         under the texture's real name.
 *
 * Fixes / improvements vs 0.0.3
 * -----------------------------
 * - Fixed crash in the texImage2D hook: lstTexture.lst was written before
 *   lstTexture was ever assigned (broke the first protected texture upload).
 * - Fixed readPixels size/format mismatch: always reads RGBA / UNSIGNED_BYTE
 *   (the old code read with the upload's format into an RGBA-sized buffer).
 * - Readback is vertically flipped like the model ripper (images were upside down).
 * - texture.src is now stored as a URL string (it was the HTMLImageElement, so
 *   originTex.src.split('/') threw) and handles currentSrc / src / blob images.
 * - coverTexture now picks the largest image by pixel area (it picked
 *   images[length - 2], which is a 64px thumbnail with today's data ordering).
 * - Prefetch data is injected before the viewer reads it (MutationObserver +
 *   DOMContentLoaded + load fallbacks) instead of overwriting window.onload.
 * - Wrong `window.prefetchedData` assumptions / missing texture key handled; the
 *   HTML-escaped JSON is decoded properly (entities via textarea, comment markers).
 * - Plain textures are downloaded directly (they never go through renderInto).
 * - Download button/panel is visible from the start, shows progress and never
 *   touches Sketchfab's own controls; exports the original filenames.
 * - WebGL1 and WebGL2 are both hooked (the embed page uses webgl2: true).
 * - Guarded every hook with try/catch so a failure can never break the viewer.
 * - Fixed infinite loop when an image has width 0, and a hook crash when the
 *   WebGL binding is null (Sketchfab's page could stop rendering).
 * - saveBlob() instead of huge data: URLs, reusable framebuffer, restores the
 *   previous framebuffer binding, waits for async toBlob() before saving.
 * - On normal model pages (and when embedded in an iframe) a "goto embed"
 *   button opens the standalone embed page where the dumper runs.
 */

(() => {
    'use strict';

    const W = window;
    const DOC = document;
    const TAG = '[SketchfabTextureDumper]';
    const log = (...a) => console.log(TAG, ...a);
    const warn = (...a) => console.warn(TAG, ...a);
    const error = (...a) => console.error(TAG, ...a);

    if (W.__skfbTextureDumperInstalled) return;
    W.__skfbTextureDumperInstalled = true;

    const MIN_TEXTURE_WIDTH = 256;
    const MIN_TEXTURE_HEIGHT = 256;
    const READBACK_MIN_SIDE = 16;

    // ------------------------------------------------------------------------
    // Routing: model page / iframe -> "goto embed" button, embed page -> dumper
    // ------------------------------------------------------------------------
    function getModelId() {
        const parts = location.pathname.split('/').filter(Boolean);
        if (parts[0] === 'models' && parts[1]) {
            const m = /^([0-9a-f]{32})$/i.exec(parts[1]);
            return m ? m[1] : parts[1];
        }
        if (parts[0] === '3d-models' && parts[1]) {
            const m = /-([0-9a-f]{32})$/i.exec(parts[1]);
            return m ? m[1] : parts[1];
        }
        return '';
    }

    function whenBody(cb) {
        if (DOC.body) {
            cb();
            return;
        }
        DOC.addEventListener('DOMContentLoaded', () => cb(), { once: true });
    }

    function makeButton(id, text, title, extraCss) {
        const btn = DOC.createElement('button');
        btn.id = id;
        btn.type = 'button';
        btn.textContent = text;
        btn.title = title;
        btn.style.cssText = 'position:fixed;top:12px;left:12px;z-index:2147483647;background:#1a73e8;color:#fff;' +
            'border:0;border-radius:8px;padding:10px 14px;font:700 12px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;' +
            'cursor:pointer;box-shadow:0 4px 18px rgba(0,0,0,.45);' + (extraCss || '');
        return btn;
    }

    function addGotoButton(modelId) {
        if (DOC.getElementById('skfb-tex-goto-btn')) return;
        const btn = makeButton('skfb-tex-goto-btn', 'DOWNLOAD TEXTURES (EMBED)',
            'Open the Sketchfab embed page where textures can be dumped');
        btn.addEventListener('click', () => {
            const url = `https://sketchfab.com/models/${modelId}/embed?autostart=1&internal=1&tracking=0&ui_ar=0&ui_infos=0&ui_snapshots=1&ui_stop=0&ui_theatre=1&ui_watermark=0`;
            W.open(url, '_blank', 'noopener');
        });
        DOC.body.appendChild(btn);
    }

    const modelId = getModelId();
    if (!modelId) {
        warn('cannot find model id in URL:', location.pathname);
        return;
    }

    const isEmbedPath = /\/embed\/?$/.test(location.pathname);
    const inIframe = W.self !== W.top;
    if (!isEmbedPath || inIframe) {
        whenBody(() => addGotoButton(modelId));
        return;
    }

    log('embed page detected, model id:', modelId);

    // ------------------------------------------------------------------------
    // State
    // ------------------------------------------------------------------------
    const texturesByUid = new Map();   // texture uid -> { uid, name, keyed, ext, blob, status, pending }
    const imageUrlToUid = new Map();   // normalized image url -> texture uid
    const seenProtectedUids = new Set();
    const textureMap = new Map();      // numeric id -> WebGLTexture
    const fbByGl = new WeakMap();      // gl -> framebuffer for readback
    const lastBigByGl = new WeakMap(); // gl -> last big POT TEXTURE_2D upload

    let originTextureArr = [];
    let prefetchApplied = false;
    let nextTextureId = 0;
    let dumping = false;
    let panel = null;
    let panelBtn = null;
    let panelStatus = null;

    // ------------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------------
    const normUrl = (u) => String(u || '').split('#')[0].split('?')[0];
    const isPow2 = (n) => Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
    const delay = (ms) => new Promise((r) => setTimeout(r, ms));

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
        const t = String(mime || '');
        if (/jpe?g/i.test(t)) return '.jpg';
        if (/webp/i.test(t)) return '.webp';
        if (/gif/i.test(t)) return '.gif';
        if (/bmp/i.test(t)) return '.bmp';
        return '.png';
    }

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

    function uidForUrl(url) {
        if (!url) return '';
        const clean = normUrl(url);
        const byPath = clean.split('/');
        const i = byPath.lastIndexOf('textures');
        if (i >= 0 && byPath.length > i + 2) return byPath[i + 1];
        return imageUrlToUid.get(clean) || '';
    }

    function hasProtectionKey(img, tex) {
        const k = (img && Object.prototype.hasOwnProperty.call(img, 'pk')) ? img.pk : (tex && tex.pk);
        return !(k === undefined || k === null || k === '');
    }

    // ------------------------------------------------------------------------
    // Prefetched data: parse, inject before the viewer reads it, force HQ images
    // ------------------------------------------------------------------------
    function rawPrefetchText(el) {
        // Sketchfab wraps the JSON in an HTML comment: <div id="..."><!--{...}--></div>.
        // Element.textContent ignores comment nodes, so read the comment's data directly.
        const node = el.firstChild;
        if (!node) return '';
        if (node.nodeType === 8) return node.data || ''; // Comment node
        return el.textContent || '';
    }

    function parsePrefetchText(raw) {
        raw = String(raw || '').replace(/SKFB_COMMENT_END/g, '-->').trim();
        raw = raw.replace(/^<!--/, '').replace(/-->$/, '').trim();
        if (!raw) throw new Error('empty prefetched data');
        const ta = DOC.createElement('textarea');
        ta.innerHTML = raw; // decode &#34; &amp; ...
        return JSON.parse(ta.value);
    }

    function pickBestImage(images) {
        let best = null;
        let bestArea = -1;
        let bestSize = -1;
        let bestOrig = false;
        for (let i = 0; i < images.length; i++) {
            const img = images[i];
            if (!img || !img.url) continue;
            const w = img.width | 0;
            const h = img.height | 0;
            if (w <= 0 || h <= 0) continue;
            const area = w * h;
            const size = img.size || 0;
            const orig = !(img.options && Object.keys(img.options).length);
            if (area > bestArea || (area === bestArea && ((orig && !bestOrig) || (orig === bestOrig && size > bestSize)))) {
                best = img;
                bestArea = area;
                bestSize = size;
                bestOrig = orig;
            }
        }
        return best;
    }

    function startPlainFetch(entry, url) {
        if (entry.blob || entry.pending) return;
        entry.status = 'pending';
        entry.pending = fetch(url, { credentials: 'omit' })
            .then((res) => {
                if (!res.ok) throw new Error('HTTP ' + res.status);
                return res.blob();
            })
            .then((blob) => {
                if (entry.blob) return;
                entry.blob = blob;
                entry.ext = extFromUrl(url, blob.type);
                entry.status = 'done';
            })
            .catch((e) => {
                entry.status = 'failed';
                warn(`direct download failed for ${entry.name}: ${e && e.message ? e.message : e}`);
            })
            .finally(() => {
                entry.pending = null;
                updatePanel();
            });
        updatePanel();
    }

    function coverTextures(results) {
        const usedNames = new Set();
        for (let i = 0; i < results.length; i++) {
            const tex = results[i];
            if (!tex || !Array.isArray(tex.images) || !tex.images.length) continue;

            // Record every image URL so texImage2D uploads can be mapped back to this texture.
            for (let k = 0; k < tex.images.length; k++) {
                const im = tex.images[k];
                if (im && im.url) imageUrlToUid.set(normUrl(im.url), tex.uid);
            }

            const best = pickBestImage(tex.images);
            if (!best) continue;

            const base = sanitizeName(tex.name || 'texture', 'texture');
            let name = base;
            let n = 1;
            while (usedNames.has(name.toLowerCase())) name = base + '_' + (n++);
            usedNames.add(name.toLowerCase());

            const keyed = hasProtectionKey(best, tex);
            const entry = {
                uid: tex.uid,
                name,
                keyed,
                ext: keyed ? '.png' : extFromUrl(best.url),
                blob: null,
                status: keyed ? 'waiting' : 'pending',
                pending: null,
            };
            texturesByUid.set(tex.uid, entry);

            // Make the viewer use the highest-quality variant for every slot.
            tex.url = best.url;
            for (let k = 0; k < tex.images.length; k++) tex.images[k] = best;

            if (!keyed) startPlainFetch(entry, best.url);
        }
    }

    function keyedTotal() {
        let n = 0;
        for (const e of texturesByUid.values()) if (e.keyed) n++;
        return n;
    }

    function applyPrefetch() {
        if (prefetchApplied) return true;

        let data = W.prefetchedData;
        if (!data) {
            const el = DOC.getElementById('js-dom-data-prefetched-data');
            if (!el) return false;
            const raw = rawPrefetchText(el);
            if (!raw || raw.length < 2) return false;
            try {
                data = parsePrefetchText(raw);
            } catch (e) {
                // Element may still be streaming in; retry on the next mutation.
                return false;
            }
        }
        if (!data || typeof data !== 'object') return false;
        if (!W.prefetchedData) {
            try { W.prefetchedData = data; } catch (_) { /* ignore */ }
        }

        let key = `/i/models/${modelId}/textures?optimized=1`;
        if (!data[key]) {
            const match = Object.keys(data).find((k) => k.indexOf(`/i/models/${modelId}/textures`) === 0);
            if (match) key = match;
        }
        const bucket = data[key];
        if (bucket && Array.isArray(bucket.results)) {
            originTextureArr = bucket.results;
            try {
                coverTextures(originTextureArr);
            } catch (e) {
                warn('coverTextures failed:', e);
            }
            try {
                Object.defineProperty(bucket, 'results', {
                    get: () => originTextureArr,
                    configurable: true,
                    enumerable: true,
                });
            } catch (_) { /* non-configurable property: in-place mutations are enough */ }
            const total = texturesByUid.size;
            log(`prefetched textures: ${total} (${keyedTotal()} protected, ${total - keyedTotal()} plain)`);
            prefetchApplied = true;
            whenBody(ensurePanel);
            updatePanel();
            return true;
        }
        warn('no texture list found in prefetched data for', modelId);
        prefetchApplied = true;
        whenBody(ensurePanel);
        updatePanel();
        return true;
    }

    const prefetchObserver = new MutationObserver(() => {
        if (applyPrefetch()) prefetchObserver.disconnect();
    });
    prefetchObserver.observe(DOC, { childList: true, subtree: true });
    applyPrefetch();
    DOC.addEventListener('DOMContentLoaded', () => { if (applyPrefetch()) prefetchObserver.disconnect(); }, { once: true });
    W.addEventListener('load', () => { if (applyPrefetch()) prefetchObserver.disconnect(); }, { once: true });

    // ------------------------------------------------------------------------
    // WebGL hooks
    // ------------------------------------------------------------------------
    function hookMethod(proto, name, factory) {
        const desc = Object.getOwnPropertyDescriptor(proto, name);
        if (!desc || typeof desc.value !== 'function' || !desc.configurable) return;
        try {
            Object.defineProperty(proto, name, { ...desc, value: factory(desc.value) });
        } catch (_) {
            try { proto[name] = factory(desc.value); } catch (e) { warn('could not hook', name, e); }
        }
    }

    function onTexImage2D(gl, args) {
        const target = args[0];
        if (target !== gl.TEXTURE_2D) return;
        const bound = gl.getParameter(gl.TEXTURE_BINDING_2D);
        if (!bound) return;
        if (bound.__skfbId === undefined) {
            // Texture created before the hook (unlikely): track it now.
            bound.__skfbId = nextTextureId++;
            bound.__skfbGl = gl;
            textureMap.set(bound.__skfbId, bound);
        }

        let info;
        if (args.length === 6) {
            const source = args[5];
            const w = source ? (source.videoWidth || source.naturalWidth || source.width || 0) | 0 : 0;
            const h = source ? (source.videoHeight || source.naturalHeight || source.height || 0) | 0 : 0;
            const src = source && (source.currentSrc || source.src) ? String(source.currentSrc || source.src) : '';
            info = { level: args[1] | 0, internalformat: args[2], width: w, height: h, format: args[3], type: args[4], src };
        } else if (args.length === 9) {
            info = {
                level: args[1] | 0, internalformat: args[2],
                width: args[3] | 0, height: args[4] | 0,
                format: args[6], type: args[7], src: '',
            };
        } else {
            return;
        }
        if (!(info.width > 0) || !(info.height > 0)) return;

        bound.__skfbArgs = info;
        bound.__skfbTarget = target;
        if (info.level !== 0) return; // keep level 0 (base image) for readback and linking
        bound.__skfbArgs0 = info;

        const isBig = info.width > MIN_TEXTURE_WIDTH && info.height > MIN_TEXTURE_HEIGHT &&
            isPow2(info.width) && isPow2(info.height);

        if (info.src) {
            bound.__skfbSrc = info.src;
            const uid = uidForUrl(info.src);
            if (uid && texturesByUid.has(uid)) {
                const entry = texturesByUid.get(uid);
                if (entry.keyed && !seenProtectedUids.has(uid)) {
                    seenProtectedUids.add(uid);
                    updatePanel();
                }
            }
            // The viewer uploads a temporary texture with the source image right after it
            // allocated/cleared the render target that receives the decoded (protected)
            // image: link the previous big texture to this upload so readback can name it.
            if (isBig) {
                const lastBig = lastBigByGl.get(gl);
                if (lastBig && lastBig !== bound) lastBig.__skfbLst = bound.__skfbId;
            }
        }
        if (isBig) lastBigByGl.set(gl, bound);
    }

    function installWebGLHooks() {
        const ctors = [W.WebGLRenderingContext, W.WebGL2RenderingContext];
        for (let i = 0; i < ctors.length; i++) {
            const Ctor = ctors[i];
            if (!Ctor || !Ctor.prototype) continue;
            const proto = Ctor.prototype;

            hookMethod(proto, 'createTexture', (orig) => function (...args) {
                const texture = orig.apply(this, args);
                if (texture) {
                    const id = nextTextureId++;
                    texture.__skfbId = id;
                    texture.__skfbGl = this;
                    textureMap.set(id, texture);
                }
                return texture;
            });

            hookMethod(proto, 'bindTexture', (orig) => function (target, texture) {
                if (texture) texture.__skfbTarget = target;
                return orig.apply(this, arguments);
            });

            hookMethod(proto, 'deleteTexture', (orig) => function (texture) {
                // Do not free GPU textures: they may still be needed for readback on download.
                if (texture && texture.__skfbId !== undefined) texture.__skfbDeleted = true;
            });

            hookMethod(proto, 'texImage2D', (orig) => function (...args) {
                try { onTexImage2D(this, args); } catch (e) { warn('texImage2D hook failed:', e); }
                return orig.apply(this, args);
            });
        }
    }

    installWebGLHooks();

    // ------------------------------------------------------------------------
    // Readback of protected (GPU-decoded) textures
    // ------------------------------------------------------------------------
    function readTextureToBlob(texture) {
        const gl = texture && texture.__skfbGl;
        const a = texture && (texture.__skfbArgs0 || texture.__skfbArgs);
        if (!gl || !a || a.src) return null;
        if (texture.__skfbTarget !== gl.TEXTURE_2D) return null;
        if ((a.level | 0) !== 0) return null;
        const width = a.width | 0;
        const height = a.height | 0;
        if (width < READBACK_MIN_SIDE || height < READBACK_MIN_SIDE) return null;

        let fb = fbByGl.get(gl);
        if (!fb) {
            fb = gl.createFramebuffer();
            if (!fb) return null;
            fbByGl.set(gl, fb);
        }
        const prevFb = gl.getParameter(gl.FRAMEBUFFER_BINDING);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);

        let promise = null;
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
            const pixels = new Uint8Array(width * height * 4);
            gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
            gl.bindFramebuffer(gl.FRAMEBUFFER, prevFb);
            flipRows(pixels, width, height);

            const canvas = DOC.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            const imageData = ctx.createImageData(width, height);
            imageData.data.set(pixels);
            ctx.putImageData(imageData, 0, 0);
            promise = new Promise((resolve) => {
                canvas.toBlob((blob) => {
                    canvas.width = 0;
                    canvas.height = 0;
                    resolve(blob || null);
                }, 'image/png');
            });
        } else {
            gl.bindFramebuffer(gl.FRAMEBUFFER, prevFb);
        }
        return promise;
    }

    function captureEntry(entry) {
        let best = null;
        let bestArea = 0;
        for (const tex of textureMap.values()) {
            if (!tex || tex.__skfbLst === undefined) continue;
            const srcTex = textureMap.get(tex.__skfbLst);
            const src = srcTex && srcTex.__skfbSrc;
            if (!src || uidForUrl(src) !== entry.uid) continue;
            const a = tex.__skfbArgs0 || tex.__skfbArgs;
            if (!a) continue;
            const area = (a.width | 0) * (a.height | 0);
            if (area > bestArea) {
                best = tex;
                bestArea = area;
            }
        }
        return best ? readTextureToBlob(best) : null;
    }

    async function dumpWebGLTextureData() {
        if (dumping) return;
        dumping = true;
        updatePanel();
        try {
            const jobs = [];
            for (const entry of texturesByUid.values()) {
                if (entry.pending) jobs.push(entry.pending);
            }
            if (jobs.length) await Promise.allSettled(jobs);

            for (const entry of texturesByUid.values()) {
                if (entry.blob || !entry.keyed) continue;
                const p = captureEntry(entry);
                if (!p) continue;
                jobs.push(p.then((blob) => {
                    if (blob && !entry.blob) {
                        entry.blob = blob;
                        entry.ext = '.png';
                        entry.status = 'done';
                    }
                }));
            }
            if (jobs.length) await Promise.allSettled(jobs);

            let saved = 0;
            for (const entry of texturesByUid.values()) {
                if (!entry.blob) continue;
                saveBlob(entry.blob, entry.name + entry.ext);
                saved++;
                await delay(150);
            }
            const total = texturesByUid.size;
            log(`dumped ${saved}/${total} texture(s)`);
            if (saved < total) {
                warn(`${total - saved} texture(s) were not captured yet. Let the viewer finish loading, rotate the model once, then click again.`);
            }
        } catch (e) {
            error('dump failed', e);
        } finally {
            dumping = false;
            updatePanel();
        }
    }

    // Legacy name kept for compatibility.
    W.dumpWebGLTextureData = dumpWebGLTextureData;

    // ------------------------------------------------------------------------
    // Panel
    // ------------------------------------------------------------------------
    function ensurePanel() {
        if (panel && panel.isConnected) return;
        if (!DOC.body) return;

        panel = DOC.createElement('div');
        panel.id = 'skfb-tex-dumper-panel';
        panel.style.cssText = 'position:fixed;top:64px;right:16px;z-index:2147483647;display:flex;flex-direction:column;gap:6px;' +
            'min-width:190px;padding:10px;background:rgba(20,20,24,.92);border:1px solid #555;border-radius:8px;' +
            'font:600 12px/1.3 system-ui,-apple-system,"Segoe UI",sans-serif;color:#e8eaed;box-shadow:0 4px 18px rgba(0,0,0,.45);';

        const title = DOC.createElement('div');
        title.textContent = 'SKETCHFAB TEXTURES';
        title.style.cssText = 'font-size:10px;letter-spacing:.08em;color:#9aa0a6;';
        panel.appendChild(title);

        panelBtn = DOC.createElement('button');
        panelBtn.type = 'button';
        panelBtn.style.cssText = 'background:#1a73e8;color:#fff;border:0;border-radius:6px;padding:8px 12px;' +
            'font:700 12px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;cursor:pointer;';
        panelBtn.addEventListener('click', dumpWebGLTextureData);
        panel.appendChild(panelBtn);

        panelStatus = DOC.createElement('div');
        panelStatus.style.cssText = 'font-size:10px;color:#9aa0a6;font-weight:500;';
        panel.appendChild(panelStatus);

        DOC.body.appendChild(panel);
        updatePanel();
    }

    function updatePanel() {
        if (!panel || !panel.isConnected) return;
        const total = texturesByUid.size;
        const keyed = keyedTotal();
        let done = 0;
        let active = 0;
        let waitingKeyed = 0;
        for (const e of texturesByUid.values()) {
            if (e.blob) done++;
            else if (e.pending) active++;
            else if (e.keyed) waitingKeyed++;
        }
        panelBtn.disabled = dumping;
        panelBtn.textContent = dumping ? 'SAVING...' : `Download textures (${done}/${total})`;
        panelBtn.style.opacity = dumping ? '0.7' : '1';

        let status;
        if (dumping) status = 'reading textures / saving files...';
        else if (!total) status = prefetchApplied ? 'no textures found for this model' : 'waiting for page data...';
        else if (done >= total) status = 'all textures ready';
        else if (active) status = 'downloading images...';
        else if (waitingKeyed) status = seenProtectedUids.size >= keyed
            ? 'textures uploaded - click to capture'
            : `waiting for viewer uploads (${seenProtectedUids.size}/${keyed})`;
        else status = 'some textures missing - click again after the viewer has loaded';
        panelStatus.textContent = status;
    }

    whenBody(ensurePanel);
})();
