// ==UserScript==
// @name         Video/Audio Downloader LITE
// @namespace    http://tampermonkey.net/
// @version      1.1.3
// @description  Giao diện LITE cổ điển, đặt góc phải trên; phát hiện media và tải nguồn trực tiếp.
// @match        *://*/*
// @grant        GM_addStyle
// @run-at       document-start
// ==/UserScript==

(function () {
    'use strict';

    // -------------------------------------------------------------------------
    // Core state
    // -------------------------------------------------------------------------
    const CHANNEL = '__VCP_LITE_110__';
    const IS_TOP_FRAME = (() => {
        try { return window.top === window; }
        catch (_) { return false; }
    })();

    const frameId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
    // Strong references are kept only while nodes are connected (plus a short grace period).
    const mediaById = new Map();
    const frameIdentity = new WeakMap();
    const elementIds = new WeakMap();
    const attachedMedia = new WeakSet();
    const lastTimeUpdate = new WeakMap();
    const disconnectedAt = new WeakMap();
    let nextMediaId = 1;

    // Only the top frame owns the panel and this record map.
    const records = IS_TOP_FRAME ? new Map() : null;
    let selectedKey = null;
    let panel = null;
    let panelVisible = false;
    let statusTimer = null;
    let customStatus = null;

    // -------------------------------------------------------------------------
    // Small helpers
    // -------------------------------------------------------------------------
    function safeText(value) {
        return String(value == null ? '' : value).replace(/[\u0000-\u001f]/g, ' ').trim();
    }

    function getMediaId(media) {
        let id = elementIds.get(media);
        if (!id) {
            id = nextMediaId++;
            elementIds.set(media, id);
        }
        // Map is intentionally strong for cross-frame control, so only connected
        // nodes (or nodes inside the short detach grace period) are retained.
        if (media.isConnected) mediaById.set(id, media);
        return id;
    }

    function getMediaSource(media) {
        try { return media.currentSrc || media.src || ''; }
        catch (_) { return ''; }
    }

    function getMediaInfo(media, reason) {
        const source = getMediaSource(media);
        const duration = Number(media.duration);
        const currentTime = Number(media.currentTime);
        return {
            frameId,
            mediaId: getMediaId(media),
            tag: media.tagName.toLowerCase(),
            title: safeText(
                media.getAttribute('aria-label') ||
                media.getAttribute('title') ||
                media.getAttribute('data-title') || ''
            ),
            source,
            pageTitle: safeText(document.title),
            paused: Boolean(media.paused),
            ended: Boolean(media.ended),
            muted: Boolean(media.muted),
            volume: Number.isFinite(media.volume) ? media.volume : 1,
            currentTime: Number.isFinite(currentTime) ? currentTime : 0,
            duration: Number.isFinite(duration) ? duration : null,
            readyState: Number(media.readyState) || 0,
            reason: reason || 'update',
            updatedAt: Date.now()
        };
    }

    function sendToTop(message) {
        if (IS_TOP_FRAME) return;
        try {
            window.top.postMessage({ channel: CHANNEL, ...message }, '*');
        } catch (_) {
            // A restricted frame may not be able to contact its top window.
        }
    }

    function publishMedia(media, reason, force) {
        if (!media) return;
        const now = Date.now();
        if (reason === 'timeupdate' && !force) {
            const last = lastTimeUpdate.get(media) || 0;
            if (now - last < 900) return;
            lastTimeUpdate.set(media, now);
        }

        if (media.isConnected) disconnectedAt.delete(media);
        const info = getMediaInfo(media, reason);
        if (IS_TOP_FRAME) {
            upsertRecord(info, window, media);
        } else {
            sendToTop({ type: 'MEDIA_UPDATE', info });
        }
    }

    // -------------------------------------------------------------------------
    // Media Session API: useful for detection, but not a handle to the media.
    // -------------------------------------------------------------------------
    function readMediaSession() {
        try {
            const session = navigator.mediaSession;
            if (!session) return null;

            const metadata = session.metadata;
            const state = session.playbackState || 'none';
            const title = metadata ? safeText(metadata.title) : '';
            const artist = metadata ? safeText(metadata.artist) : '';
            const album = metadata ? safeText(metadata.album) : '';

            if (state === 'none' && !title && !artist && !album) return null;

            return {
                frameId,
                mediaId: 'session',
                tag: 'session',
                title,
                artist,
                album,
                source: '',
                pageTitle: safeText(document.title),
                playbackState: state,
                paused: state !== 'playing',
                ended: false,
                muted: false,
                volume: 1,
                reason: 'media-session',
                updatedAt: Date.now()
            };
        } catch (_) {
            return null;
        }
    }

    function publishMediaSession() {
        const info = readMediaSession();
        if (IS_TOP_FRAME) {
            upsertSessionRecord(info, window);
        } else if (info) {
            sendToTop({ type: 'SESSION_UPDATE', info });
        } else {
            sendToTop({ type: 'SESSION_CLEAR', frameId });
        }
    }

    // -------------------------------------------------------------------------
    // Observe audio/video elements, including open Shadow DOM roots.
    // Each matching iframe runs its own copy and reports to the top frame.
    // -------------------------------------------------------------------------
    function attachMedia(media) {
        if (!media) return;
        // Reinsert the same node if an SPA detached and later reattached it.
        getMediaId(media);
        disconnectedAt.delete(media);
        if (attachedMedia.has(media)) return;
        attachedMedia.add(media);

        const events = [
            'play', 'playing', 'pause', 'ended', 'emptied',
            'loadedmetadata', 'durationchange', 'volumechange',
            'ratechange', 'waiting', 'stalled', 'error'
        ];

        for (const eventName of events) {
            media.addEventListener(eventName, () => publishMedia(media, eventName, true), true);
        }
        media.addEventListener('timeupdate', () => publishMedia(media, 'timeupdate', false), true);
        publishMedia(media, 'discovered', true);
    }

    function scanRoot(root) {
        if (!root) return;

        try {
            if (root.nodeType === 1 && root.matches && root.matches('audio, video')) {
                attachMedia(root);
            }

            if (typeof root.querySelectorAll !== 'function') return;

            root.querySelectorAll('audio, video').forEach(attachMedia);

            // querySelectorAll does not cross Shadow DOM boundaries.
            root.querySelectorAll('*').forEach(element => {
                if (element.shadowRoot) scanRoot(element.shadowRoot);
            });
        } catch (_) {
            // Ignore inaccessible or transient DOM nodes.
        }
    }

    function startDocumentObserver() {
        const root = document.documentElement;
        if (!root) {
            document.addEventListener('DOMContentLoaded', startDocumentObserver, { once: true });
            return;
        }

        scanRoot(root);

        const observer = new MutationObserver(mutations => {
            for (const mutation of mutations) {
                for (const node of mutation.addedNodes) {
                    if (node.nodeType === 1 || node.nodeType === 11) scanRoot(node);
                }
            }
        });
        observer.observe(root, { childList: true, subtree: true });
    }

    // -------------------------------------------------------------------------
    // Top-frame media registry and cross-frame control
    // -------------------------------------------------------------------------
    function makeKey(info) {
        return `${info.frameId}:${info.mediaId}`;
    }

    function upsertRecord(info, sourceWindow, mediaElement) {
        if (!IS_TOP_FRAME || !info) return;
        const key = makeKey(info);
        const old = records.get(key) || {};
        const isPlaying = info.tag === 'session'
            ? info.playbackState === 'playing'
            : (!info.paused && !info.ended);

        const record = {
            ...old,
            ...info,
            key,
            sourceWindow,
            element: mediaElement || old.element || null,
            isLocal: sourceWindow === window,
            isPlaying,
            lastSeen: Date.now(),
            lastActive: (
                info.reason === 'play' ||
                info.reason === 'playing' ||
                (info.reason === 'discovered' && isPlaying) ||
                (isPlaying && !old.lastActive)
            ) ? Date.now() : (old.lastActive || 0)
        };

        const visibleFields = [
            'tag', 'title', 'artist', 'album', 'source', 'pageTitle',
            'playbackState', 'paused', 'ended', 'isPlaying', 'muted', 'volume'
        ];
        const needsRender = !old.key || visibleFields.some(field => old[field] !== record[field]);
        records.set(key, record);

        // The compact legacy UI has no source dropdown, so follow the most
        // recently activated real media element. A Media Session must not steal
        // selection from an actual audio/video element.
        const currentSelection = selectedKey ? records.get(selectedKey) : null;
        const newlyActiveElement = info.tag !== 'session' && isPlaying &&
            ['play', 'playing', 'discovered'].includes(info.reason);
        if (!currentSelection ||
            (currentSelection.tag === 'session' && info.tag !== 'session') ||
            newlyActiveElement) {
            selectedKey = key;
        }

        if (record.isPlaying && ['play', 'playing', 'discovered', 'media-session'].includes(info.reason)) {
            setPanelVisible(true);
        }
        if (needsRender) renderPanel();
    }

    function upsertSessionRecord(info, sourceWindow, clearedFrameId) {
        if (!IS_TOP_FRAME) return;
        const ownerFrameId = info ? info.frameId : (clearedFrameId || frameId);
        const key = `${ownerFrameId}:session`;
        if (!info) {
            const existed = records.delete(key);
            if (existed && selectedKey === key) selectedKey = null;
            if (existed) renderPanel();
            return;
        }

        // Keep each frame's Media Session independently. Element playback state
        // and Media Session playbackState can legitimately update at different times.
        upsertRecord(info, sourceWindow, null);
    }

    function isDescendantFrame(source) {
        if (!source || source === window) return false;
        const visited = new Set();
        const visit = parentWindow => {
            let length = 0;
            try { length = parentWindow.frames.length; }
            catch (_) { return false; }
            for (let i = 0; i < length; i++) {
                let child;
                try { child = parentWindow.frames[i]; }
                catch (_) { continue; }
                if (!child) continue;
                if (child === source) return true;
                if (!visited.has(child)) {
                    visited.add(child);
                    if (visit(child)) return true;
                }
            }
            return false;
        };
        return visit(window);
    }

    function validFrameId(value) {
        return typeof value === 'string' && /^[a-z0-9-]{8,80}$/i.test(value);
    }

    function validMediaInfo(info) {
        if (!info || typeof info !== 'object' || !validFrameId(info.frameId)) return false;
        if (typeof info.title !== 'string' || info.title.length > 1000) return false;
        if (typeof info.pageTitle !== 'string' || info.pageTitle.length > 1000) return false;

        if (info.tag === 'session') {
            return info.mediaId === 'session' &&
                ['none', 'paused', 'playing'].includes(info.playbackState) &&
                typeof info.artist === 'string' && info.artist.length <= 1000 &&
                typeof info.album === 'string' && info.album.length <= 1000;
        }
        if (!['audio', 'video'].includes(info.tag)) return false;
        if (!Number.isSafeInteger(info.mediaId) || info.mediaId < 1) return false;
        if (typeof info.source !== 'string' || info.source.length > 8192) return false;
        if (typeof info.paused !== 'boolean' || typeof info.ended !== 'boolean' ||
            typeof info.muted !== 'boolean') return false;
        if (!Number.isFinite(info.volume) || info.volume < 0 || info.volume > 1) return false;
        return true;
    }

    function bindFrameIdentity(sourceWindow, incomingFrameId) {
        const previous = frameIdentity.get(sourceWindow);
        if (previous && previous !== incomingFrameId) {
            // A WindowProxy survives iframe navigation. Drop records belonging to
            // the previous document identity before accepting the new document.
            for (const [key, record] of records) {
                if (record.sourceWindow === sourceWindow && record.frameId === previous) {
                    records.delete(key);
                    if (selectedKey === key) selectedKey = null;
                }
            }
        }
        frameIdentity.set(sourceWindow, incomingFrameId);
        return true;
    }

    function receiveFrameMessage(event) {
        if (!IS_TOP_FRAME || event.source === window || !isDescendantFrame(event.source)) return;
        const message = event.data;
        if (!message || message.channel !== CHANNEL || typeof message.type !== 'string') return;

        if (message.type === 'MEDIA_UPDATE' || message.type === 'SESSION_UPDATE') {
            const info = message.info;
            if (!validMediaInfo(info)) return;
            if (message.type === 'SESSION_UPDATE' && info.tag !== 'session') return;
            if (message.type === 'MEDIA_UPDATE' && info.tag === 'session') return;
            bindFrameIdentity(event.source, info.frameId);
            upsertRecord(info, event.source, null);
        } else if (message.type === 'SESSION_CLEAR') {
            if (!validFrameId(message.frameId)) return;
            const bound = frameIdentity.get(event.source);
            if (bound && bound !== message.frameId) return;
            bindFrameIdentity(event.source, message.frameId);
            upsertSessionRecord(null, event.source, message.frameId);
        }
    }

    function executeLocalControl(media, action, value) {
        if (!media) return;
        try {
            if (action === 'toggle') {
                if (media.paused) {
                    const result = media.play();
                    if (result && typeof result.catch === 'function') {
                        result.catch(() => setStatus('Trang web từ chối phát lại media.'));
                    }
                } else {
                    media.pause();
                }
            } else if (action === 'play') {
                const result = media.play();
                if (result && typeof result.catch === 'function') {
                    result.catch(() => setStatus('Trang web từ chối phát lại media.'));
                }
            } else if (action === 'pause') {
                media.pause();
            } else if (action === 'mute') {
                media.muted = !media.muted;
            } else if (action === 'volume') {
                media.volume = Math.max(0, Math.min(1, Number(value)));
                if (media.volume > 0 && media.muted) media.muted = false;
            }
            publishMedia(media, 'control', true);
        } catch (_) {
            setStatus('Không thể điều khiển nguồn media này.');
        }
    }

    function executeControl(record, action, value) {
        if (!record || record.tag === 'session') {
            setStatus('Chrome nhận diện Media Session, nhưng trang không cung cấp phần tử media để điều khiển trực tiếp.');
            return;
        }

        if (record.isLocal && record.element) {
            executeLocalControl(record.element, action, value);
            return;
        }

        try {
            record.sourceWindow.postMessage({
                channel: CHANNEL,
                type: 'CONTROL',
                frameId: record.frameId,
                mediaId: record.mediaId,
                action,
                value
            }, '*');
        } catch (_) {
            setStatus('Không gửi được lệnh tới iframe chứa media.');
        }
    }

    function receiveControlMessage(event) {
        if (IS_TOP_FRAME || event.source !== window.top) return;
        const message = event.data;
        if (!message || message.channel !== CHANNEL || message.type !== 'CONTROL') return;
        if (message.frameId !== frameId) return;
        if (!Number.isSafeInteger(message.mediaId) || message.mediaId < 1) return;
        if (!['toggle', 'play', 'pause', 'mute', 'volume'].includes(message.action)) return;
        if (message.action === 'volume' && (!Number.isFinite(message.value) || message.value < 0 || message.value > 1)) return;

        const media = mediaById.get(message.mediaId);
        if (media && media.isConnected) executeLocalControl(media, message.action, message.value);
    }

    // -------------------------------------------------------------------------
    // Panel UI (top frame only)
    // -------------------------------------------------------------------------
    const CSS = `
        #vcp-panel {
            position: fixed;
            top: 20px;
            right: 20px;
            z-index: 2147483647;
            display: flex;
            align-items: center;
            gap: 10px;
            padding: 8px 12px;
            color: #fff;
            background: #1e1e1e;
            border: 1px solid #444;
            border-radius: 20px;
            box-shadow: 0 4px 15px rgba(0,0,0,.5);
            font: 13px Arial, sans-serif;
            user-select: none;
        }
        #vcp-panel[hidden] { display: none !important; }
        #vcp-panel * { box-sizing: border-box; }
        #vcp-download { display: flex; gap: 6px; }
        #vcp-panel button {
            padding: 5px 10px;
            border: 0;
            border-radius: 5px;
            color: #fff;
            background: #333;
            cursor: pointer;
            font-size: 12px;
        }
        #vcp-panel button:hover:not(:disabled) { background: #555; }
        #vcp-panel button:disabled { opacity: .4; cursor: not-allowed; }
        #vcp-close {
            padding: 0 2px !important;
            color: #fff;
            background: transparent !important;
            font-size: 18px !important;
            line-height: 1;
        }
    `;

    function setStatus(message, temporary) {
        if (!IS_TOP_FRAME) return;
        const text = safeText(message);
        if (panel) panel.title = text;
        if (statusTimer) clearTimeout(statusTimer);
        statusTimer = null;
        customStatus = text;

        if (temporary !== false) {
            statusTimer = setTimeout(() => {
                statusTimer = null;
                customStatus = null;
                if (panel && panel.title === text) panel.removeAttribute('title');
            }, 4000);
        }
    }

    function setPanelVisible(show) {
        if (!IS_TOP_FRAME || !panel) return;
        panelVisible = Boolean(show);
        panel.hidden = !panelVisible;
    }

    function getSelectedRecord() {
        const selected = selectedKey ? records.get(selectedKey) : null;
        if (selected) return selected;

        const candidates = Array.from(records.values()).sort((a, b) => {
            if (a.tag === 'session' && b.tag !== 'session') return 1;
            if (b.tag === 'session' && a.tag !== 'session') return -1;
            if (a.isPlaying !== b.isPlaying) return a.isPlaying ? -1 : 1;
            return (b.lastActive || b.lastSeen) - (a.lastActive || a.lastSeen);
        });
        const fallback = candidates[0] || null;
        selectedKey = fallback ? fallback.key : null;
        return fallback;
    }

    function shortSource(source) {
        if (!source) return '';
        try {
            const url = new URL(source, location.href);
            const tail = url.pathname.split('/').filter(Boolean).pop() || url.hostname;
            return tail.length > 34 ? `${tail.slice(0, 31)}…` : tail;
        } catch (_) {
            return source.slice(0, 34);
        }
    }

    function recordLabel(record) {
        const kind = record.tag === 'audio' ? 'Audio' :
            record.tag === 'video' ? 'Video' : 'Media Session';
        const title = record.title || record.artist || shortSource(record.source) || record.pageTitle || 'Media chưa có tên';
        const state = record.isPlaying ? '▶' : 'Ⅱ';
        return `${state} ${kind} · ${title}`;
    }

    function sortedRecords() {
        return Array.from(records.values()).sort((a, b) => {
            if (a.isPlaying !== b.isPlaying) return a.isPlaying ? -1 : 1;
            return (b.lastActive || b.lastSeen) - (a.lastActive || a.lastSeen);
        });
    }

    function renderPanel() {
        if (!IS_TOP_FRAME || !panel) return;

        const videoButton = panel.querySelector('#vcp-dl-mp4');
        const audioButton = panel.querySelector('#vcp-dl-mp3');
        if (!videoButton || !audioButton) return;

        const record = getSelectedRecord();
        const hasSource = Boolean(record && record.source);
        const blobSource = Boolean(record && /^blob:/i.test(record.source || ''));
        const manifestSource = Boolean(record && isManifestSource(record.source));
        const directSource = hasSource && !blobSource && !manifestSource;

        videoButton.disabled = !(directSource && record.tag === 'video');
        audioButton.disabled = !(directSource && record.tag === 'audio');

        videoButton.title = !record ? 'Chưa phát hiện media' :
            record.tag !== 'video' ? 'Nguồn đang chọn không phải video' :
            blobSource ? 'Nguồn Blob/MediaSource không tải trực tiếp được' :
            manifestSource ? 'Nguồn HLS/DASH là playlist, không phải video hoàn chỉnh' : 'Tải video (định dạng gốc)';
        audioButton.title = !record ? 'Chưa phát hiện media' :
            record.tag !== 'audio' ? 'Nguồn đang chọn không phải audio' :
            blobSource ? 'Nguồn Blob/MediaSource không tải trực tiếp được' :
            manifestSource ? 'Nguồn HLS/DASH là playlist, không phải audio hoàn chỉnh' : 'Tải audio (định dạng gốc)';
    }

    function mountPanel() {
        if (!IS_TOP_FRAME || !panel) return;
        const fullscreen = document.fullscreenElement;
        const target = fullscreen && !/^(VIDEO|AUDIO)$/i.test(fullscreen.tagName)
            ? fullscreen
            : document.documentElement;
        if (target && !target.contains(panel)) target.appendChild(panel);
    }

    function createPanel() {
        if (!IS_TOP_FRAME || panel) return;

        try { GM_addStyle(CSS); }
        catch (_) {
            const style = document.createElement('style');
            style.textContent = CSS;
            (document.head || document.documentElement).appendChild(style);
        }

        panel = document.createElement('div');
        panel.id = 'vcp-panel';
        panel.hidden = true;
        panel.innerHTML = `
            <div id="vcp-download">
                <button id="vcp-dl-mp4" title="Tải Video (MP4)">🎬 MP4</button>
                <button id="vcp-dl-mp3" title="Tải Audio (định dạng gốc)">🎵 MP3</button>
            </div>
            <button id="vcp-close" title="Ẩn panel">×</button>
        `;

        panel.querySelector('#vcp-dl-mp4').addEventListener('click', () => downloadSelected('video'));
        panel.querySelector('#vcp-dl-mp3').addEventListener('click', () => downloadSelected('audio'));
        panel.querySelector('#vcp-close').addEventListener('click', () => setPanelVisible(false));

        mountPanel();
        renderPanel();
        if (Array.from(records.values()).some(record => record.isPlaying)) {
            setPanelVisible(true);
        }
    }

    // -------------------------------------------------------------------------
    // Direct-resource download. This does not transcode formats or reconstruct
    // segmented/DRM-protected streams.
    // -------------------------------------------------------------------------
    function extensionFromMime(mime) {
        const value = (mime || '').split(';')[0].trim().toLowerCase();
        const map = {
            'audio/mpeg': 'mp3',
            'audio/mp4': 'm4a',
            'audio/aac': 'aac',
            'audio/ogg': 'ogg',
            'audio/opus': 'opus',
            'audio/wav': 'wav',
            'audio/x-wav': 'wav',
            'audio/flac': 'flac',
            'video/mp4': 'mp4',
            'video/webm': 'webm',
            'video/ogg': 'ogv'
        };
        return map[value] || '';
    }

    function extensionFromUrl(source) {
        try {
            const pathname = new URL(source, location.href).pathname;
            const match = pathname.match(/\.([a-z0-9]{2,6})$/i);
            if (!match) return '';
            const ext = match[1].toLowerCase();
            const allowed = new Set([
                'mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac',
                'mp4', 'm4v', 'webm', 'ogv', 'mov', 'mkv', 'avi'
            ]);
            return allowed.has(ext) ? ext : '';
        } catch (_) {
            return '';
        }
    }

    function isManifestSource(source) {
        if (!source) return false;
        try {
            const pathname = new URL(source, location.href).pathname.toLowerCase();
            return /\.(m3u8|mpd)$/.test(pathname);
        } catch (_) {
            return /\.(m3u8|mpd)(?:$|[?#])/i.test(source);
        }
    }

    function isManifestMime(mime) {
        const value = (mime || '').split(';')[0].trim().toLowerCase();
        return value.includes('mpegurl') || value === 'application/dash+xml';
    }

    async function downloadSelected(kind) {
        const record = getSelectedRecord();
        if (!record) return setStatus('Chưa chọn nguồn media.');
        if (record.tag !== kind) {
            return setStatus(kind === 'audio'
                ? 'Chỉ tải được nguồn audio riêng; không tách âm thanh khỏi video.'
                : 'Nguồn đang chọn không phải thẻ video.');
        }
        if (!record.source) return setStatus('Nguồn này không có URL trực tiếp để tải.');

        const source = record.source;
        if (/^blob:/i.test(source)) {
            return setStatus('Đây là URL Blob/MediaSource, không phải file gốc có thể tải trực tiếp.');
        }
        if (isManifestSource(source)) {
            return setStatus('Đây là playlist HLS/DASH (.m3u8/.mpd), không phải tệp video hoàn chỉnh.');
        }

        let parsed;
        try { parsed = new URL(source, location.href); }
        catch (_) { return setStatus('URL nguồn không hợp lệ.'); }
        if (!/^https?:$/i.test(parsed.protocol)) {
            return setStatus('Giao thức nguồn này không hỗ trợ tải trực tiếp.');
        }

        const mediaLabel = kind === 'audio' ? 'audio' : 'video';
        if (!window.confirm(`Tải ${mediaLabel} từ nguồn trực tiếp này? Tệp sẽ được lưu ở định dạng gốc.`)) {
            return;
        }

        setStatus('Đang tải nguồn trực tiếp…', false);
        let resultMessage = '';
        try {
            const sameOrigin = parsed.origin === location.origin;
            const response = await fetch(parsed.href, {
                method: 'GET',
                credentials: sameOrigin ? 'include' : 'omit'
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);

            const mime = response.headers.get('content-type') || '';
            if (isManifestMime(mime)) {
                resultMessage = 'Máy chủ trả về playlist HLS/DASH, không phải tệp media hoàn chỉnh.';
                return;
            }
            let extension = extensionFromUrl(parsed.href) || extensionFromMime(mime);
            if (!extension) extension = kind === 'audio' ? 'audio' : 'video';

            const blob = await response.blob();
            if (!blob.size) throw new Error('Tệp tải về rỗng');

            const objectUrl = URL.createObjectURL(blob);
            const anchor = document.createElement('a');
            anchor.href = objectUrl;
            anchor.download = `media_${Date.now()}.${extension}`;
            anchor.style.display = 'none';
            (document.body || document.documentElement).appendChild(anchor);
            anchor.click();
            anchor.remove();
            setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
            resultMessage = `Đã gửi yêu cầu tải .${extension}`;
        } catch (error) {
            console.warn('[VCP LITE] Direct download failed:', error);
            resultMessage = 'Không tải trực tiếp được (CORS, quyền truy cập hoặc luồng phân đoạn). Không tự mở tab mới.';
            window.alert(resultMessage);
        } finally {
            // Always release the persistent loading status, including unexpected errors.
            setStatus(resultMessage || 'Tác vụ tải đã kết thúc.', true);
        }
    }

    // -------------------------------------------------------------------------
    // Keyboard shortcuts and housekeeping
    // -------------------------------------------------------------------------
    if (IS_TOP_FRAME) {
        window.addEventListener('message', receiveFrameMessage);
        document.addEventListener('fullscreenchange', mountPanel);
        document.addEventListener('keydown', event => {
            const target = event.target;
            const editing = target && (
                target.isContentEditable ||
                /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)
            );
            if (editing) return;

            if (event.key === '*' || event.key === 'Escape') {
                if (event.key === 'Escape' && !panelVisible) return;
                event.preventDefault();
                setPanelVisible(!panelVisible);
            }
        }, true);
    } else {
        window.addEventListener('message', receiveControlMessage);
    }

    function housekeeping() {
        const now = Date.now();
        if (IS_TOP_FRAME) {
            let changed = false;
            for (const [key, record] of records) {
                let disconnectedLocal = false;
                if (record.isLocal && record.element) {
                    if (!record.element.isConnected) {
                        let since = disconnectedAt.get(record.element);
                        if (!since) {
                            since = now;
                            disconnectedAt.set(record.element, since);
                        }
                        // SPA players commonly detach and reattach the same node.
                        disconnectedLocal = now - since > 15_000;
                    } else {
                        disconnectedAt.delete(record.element);
                    }
                }
                const staleRemote = !record.isLocal && now - record.lastSeen > 15_000;
                const staleEnded = record.ended && now - record.lastSeen > 30_000;
                if (disconnectedLocal || staleRemote || staleEnded) {
                    records.delete(key);
                    if (selectedKey === key) selectedKey = null;
                    changed = true;
                }
            }
            if (changed) renderPanel();
        }

        for (const [id, media] of mediaById) {
            if (!media.isConnected) {
                let since = disconnectedAt.get(media);
                if (!since) {
                    since = now;
                    disconnectedAt.set(media, since);
                }
                // Bound strong references on infinite-scroll/SPAs while allowing
                // short detach/reattach cycles to preserve their controls.
                if (now - since > 15_000) mediaById.delete(id);
                continue;
            }
            disconnectedAt.delete(media);
            // Heartbeat still refreshes remote liveness/session metadata, but
            // upsertRecord now avoids rendering when visible state is unchanged.
            publishMedia(media, 'heartbeat', true);
        }
        publishMediaSession();
    }

    // Start as early as possible, but wait until documentElement exists.
    if (document.documentElement) startDocumentObserver();
    else document.addEventListener('DOMContentLoaded', startDocumentObserver, { once: true });

    if (IS_TOP_FRAME) {
        const waitForDOM = () => {
            if (!document.documentElement) {
                document.addEventListener('DOMContentLoaded', waitForDOM, { once: true });
                return;
            }
            createPanel();
        };
        waitForDOM();
    }

    // Periodic heartbeat catches late-created media and pages with changing
    // Media Session metadata. The MutationObserver handles normal DOM changes.
    setInterval(housekeeping, 4000);
})();
