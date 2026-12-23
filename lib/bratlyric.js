'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { execFile } = require('child_process');
const yts = require('yt-search');

const CNV_BASE = 'https://cnvmp3.yt';
const ROOT_DIR = path.join(__dirname, '..');
const TMP_ROOT = path.join(ROOT_DIR, 'temp');

// Bratify-style color presets
const COLOR_PRESETS = {
    classic: { label: 'brat', bg: '#8ACE00', text: '#000000' },
    white: { label: 'white', bg: '#FFFFFF', text: '#000000' },
    black: { label: 'black', bg: '#000000', text: '#FFFFFF' },
    pumpkin: { label: 'pumpkin', bg: '#febb00', text: '#000000' },
    pink: { label: 'pink', bg: '#fb0080', text: '#000000' }
};

function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }

function run(cmd, args, opts = {}) {
    return new Promise((resolve, reject) => {
        execFile(cmd, args, { ...opts, maxBuffer: 30 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) { err.stderr = stderr; err.stdout = stdout; return reject(err); }
            resolve({ stdout, stderr });
        });
    });
}


// ---------- YouTube audio downloader (same flow as music.js) ----------

async function createSession() {
    const page = await axios.get(`${CNV_BASE}/`, {
        timeout: 20000,
        headers: { 'user-agent': 'Mozilla/5.0' }
    });
    const html = String(page.data || '');
    const csrf = (html.match(/meta name="csrf-token" content="([^"]+)"/i) || [])[1];
    const cookies = (page.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
    if (!csrf) throw new Error('Could not get cnvmp3 session token');

    const headers = {
        'user-agent': 'Mozilla/5.0',
        'x-csrf-token': csrf,
        'content-type': 'application/x-www-form-urlencoded',
        cookie: cookies,
        referer: `${CNV_BASE}/`
    };

    const post = (p, data) => axios.post(`${CNV_BASE}${p}`, new URLSearchParams({ ...data, csrf_token: csrf }).toString(), {
        headers,
        timeout: 30000
    });

    return { headers, post, cookies };
}

async function cnvmp3Download(youtubeUrl) {
    const session = await createSession();

    const analyze = await session.post('/analyze', { url: youtubeUrl, format: 'mp3' });
    const a = analyze.data || {};
    if (!a.success) throw new Error(a.error || 'Analyze failed');

    const download = await session.post('/download', {
        url: a.url || youtubeUrl,
        media_type: 'audio',
        format: 'mp3',
        quality: '320'
    });
    const d = download.data || {};
    if (!d.success || !d.job_id) throw new Error(d.error || 'Download request failed');

    let done = null;
    for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        const s = await axios.get(`${CNV_BASE}/status`, {
            params: { id: d.job_id },
            headers: { 'user-agent': 'Mozilla/5.0', cookie: session.cookies, referer: `${CNV_BASE}/` },
            timeout: 20000
        });
        const data = s.data || {};
        if (data.status === 'completed' && data.download_url) {
            done = data;
            break;
        }
        if (data.status === 'failed' || data.status === 'cancelled') {
            throw new Error(data.error || 'Conversion failed');
        }
    }
    if (!done) throw new Error('Conversion timeout');

    const fileRes = await axios.get(done.download_url, {
        responseType: 'arraybuffer',
        timeout: 120000,
        maxBodyLength: Infinity,
        maxContentLength: 100 * 1024 * 1024,
        headers: { 'user-agent': 'Mozilla/5.0', cookie: session.cookies, referer: `${CNV_BASE}/` }
    });

    return {
        buffer: Buffer.from(fileRes.data),
        title: done.title || a.title || 'YouTube Audio',
        uploader: a.uploader || '',
        duration: a.duration || 0,
        thumbnail: a.thumbnail || (a.thumbnail_alt && a.thumbnail_alt[0]) || null,
        sourceUrl: a.url || youtubeUrl,
        downloadUrl: done.download_url
    };
}

// ---------- Lyrics + chorus detection ----------

function normalizeText(text) {
    return String(text || '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[\u2018\u2019\u0060\u00b4]/g, "'")
        .replace(/[\u201c\u201d]/g, '"')
        .replace(/[\u2013\u2014]/g, '-')
        .replace(/\u2026/g, '...')
        .toLowerCase();
}

function renderableText(text) {
    // Keep chars our ASCII glyph atlas can render; drop unsupported scripts.
    return normalizeText(text).replace(/[^\x20-\x7E]/g, '').replace(/\s+/g, ' ').trim();
}

function renderableRatio(text) {
    const raw = String(text || '').replace(/\s+/g, '').trim();
    if (!raw) return 0;
    const rend = renderableText(text).replace(/\s+/g, '');
    return rend.length / raw.length;
}

function normalizeLineForChorus(text) {
    return normalizeText(text)
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^(?:so|but|oh|yeah|and|well|now|then|just)\s+/, '')
        .trim();
}

function parseLRC(lrc) {
    const lines = [];
    for (const raw of String(lrc || '').split(/\r?\n/)) {
        // Support lines with multiple [mm:ss.xx][mm:ss.xx] tags
        const tags = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
        if (!tags.length) continue;
        const text = raw.replace(/\[(\d+):(\d+(?:\.\d+)?)\]/g, '').trim();
        if (!text) continue;
        for (const m of tags) {
            const t = (parseInt(m[1], 10) * 60) + parseFloat(m[2]);
            lines.push({ time: t, text });
        }
    }
    lines.sort((a, b) => a.time - b.time);
    return lines;
}

function parseYamlScalar(raw) {
    let v = String(raw || '').trim();
    if (v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
    if (v.startsWith('"') && v.endsWith('"')) {
        try { return JSON.parse(v); } catch { return v.slice(1, -1); }
    }
    return v;
}

// Parse LRCLIB lyricsfile (YAML) with per-word start_ms timings.
function parseLyricsFile(text) {
    if (!text) return [];
    const result = [];
    let inLines = false;
    let current = null;
    let inWords = false;
    for (const raw of String(text).split(/\r?\n/)) {
        if (!inLines) {
            if (/^lines:\s*$/.test(raw.trim()) && !raw.startsWith(' ')) inLines = true;
            continue;
        }
        if (/^[A-Za-z_]+:/.test(raw) && !raw.startsWith('lines:')) break;
        let m = raw.match(/^-\s+text:\s*(.*)$/);
        if (m) {
            current = { text: parseYamlScalar(m[1]), startMs: null, endMs: null, words: [] };
            result.push(current);
            inWords = false;
            continue;
        }
        if (!current) continue;
        if (/^  words:\s*$/.test(raw)) { inWords = true; continue; }
        m = raw.match(/^  -\s+text:\s*(.*)$/);
        if (m) {
            current.words.push({ text: parseYamlScalar(m[1]), startMs: null, endMs: null });
            continue;
        }
        m = raw.match(/^    (start_ms|end_ms):\s*(\d+)/);
        if (m && inWords && current.words.length) {
            current.words[current.words.length - 1][m[1] === 'start_ms' ? 'startMs' : 'endMs'] = Number(m[2]);
            continue;
        }
        m = raw.match(/^  (start_ms|end_ms):\s*(\d+)/);
        if (m) {
            current[m[1] === 'start_ms' ? 'startMs' : 'endMs'] = Number(m[2]);
            inWords = false;
        }
    }
    return result
        .filter((l) => l.text && l.startMs != null)
        .map((l) => ({
            text: l.text,
            startMs: l.startMs,
            endMs: l.endMs,
            words: l.words.filter((w) => w.text && w.startMs != null)
        }));
}

function cleanName(s) {
    return String(s || '')
        .replace(/\([^)]*\)/g, ' ')
        .replace(/\[[^\]]*\]/g, ' ')
        .replace(/\b(official|visualizer|visualiser|lyric|lyrics|audio|video|music|hd|hq|4k|mv)\b/ig, ' ')
        .replace(/\|.*$/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function cleanLower(s) {
    return normalizeText(cleanName(s)).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

async function fetchLyrics(query, videoTitle, artist) {
    const rawTitle = String(videoTitle || '').trim();
    let titleCandidate = cleanName(rawTitle);
    let artistCandidate = cleanName(artist || '');

    // Handle "Artist - Track (Visualizer)" style YouTube titles.
    if (titleCandidate.includes(' - ')) {
        const parts = titleCandidate.split(' - ').map((p) => p.trim()).filter(Boolean);
        if (parts.length >= 2) {
            if (!artistCandidate) artistCandidate = parts[0];
            titleCandidate = parts.slice(1).join(' - ');
        }
    }
    if (artistCandidate && titleCandidate.toLowerCase().startsWith(artistCandidate.toLowerCase())) {
        titleCandidate = titleCandidate.slice(artistCandidate.length).replace(/^\s*[-:|]+\s*/, '').trim();
    }

    const queryClean = cleanName(query || '');
    const tries = [];
    if (titleCandidate && artistCandidate) tries.push(`${titleCandidate} ${artistCandidate}`);
    if (titleCandidate) tries.push(titleCandidate);
    if (queryClean && !tries.includes(queryClean)) tries.push(queryClean);
    if (rawTitle && !tries.includes(rawTitle)) tries.push(rawTitle);

    const needleTitle = cleanLower(titleCandidate);
    const needleArtist = cleanLower(artistCandidate);
    let best = null;
    let bestScore = -1;

    for (const q of tries) {
        try {
            const r = await axios.get('https://lrclib.net/api/search', {
                params: { q },
                timeout: 15000,
                headers: { 'user-agent': 'RGD-WA-Bot/1.0 (https://github.com/hutchingd/WA-Bot)' }
            });
            const items = Array.isArray(r.data) ? r.data : [];
            for (const it of items) {
                if (!it.syncedLyrics && !it.plainLyrics) continue;
                const t = cleanLower(it.trackName || '');
                const a = cleanLower(it.artistName || '');
                let score = 0;
                if (it.syncedLyrics) score += 10;
                else score += 1;
                if (needleTitle) {
                    if (t === needleTitle) score += 8;
                    else if (t.includes(needleTitle) || needleTitle.includes(t)) score += 5;
                }
                if (needleArtist && a) {
                    const fa = needleArtist.split(' ')[0];
                    const aa = a.split(' ')[0];
                    if (a === needleArtist) score += 5;
                    else if (a.includes(fa) || needleArtist.includes(aa)) score += 3;
                }
                if (score > bestScore) { bestScore = score; best = it; }
            }
        } catch {}
    }
    return best;
}

function findRepeatedBlocks(normLines) {
    const n = normLines.length;
    const blocks = new Map();

    for (let i = 0; i < n; i++) {
        if (!normLines[i]) continue;
        for (let j = i + 1; j < n; j++) {
            if (!normLines[j] || normLines[i] !== normLines[j]) continue;
            let len = 1;
            while (i + len < n && j + len < n && normLines[i + len] && normLines[i + len] === normLines[j + len]) len++;
            if (len >= 2) {
                const key = normLines.slice(i, i + len).join('|');
                if (!blocks.has(key)) blocks.set(key, { startIndex: i, length: len, times: [], key });
                const b = blocks.get(key);
                if (!b.times.includes(i)) b.times.push(i);
                if (!b.times.includes(j)) b.times.push(j);
            }
        }
    }

    const result = Array.from(blocks.values())
        .filter((b) => b.times.length >= 2)
        .map((b) => ({ ...b, times: Array.from(new Set(b.times)).sort((x, y) => x - y), score: b.length * b.times.length }));

    // Also consider single repeated lines when no longer block exists (or as extra candidates).
    const occ = new Map();
    for (let i = 0; i < n; i++) {
        if (!normLines[i]) continue;
        if (!occ.has(normLines[i])) occ.set(normLines[i], []);
        occ.get(normLines[i]).push(i);
    }
    for (const [key, idxs] of occ.entries()) {
        if (idxs.length < 2) continue;
        if (result.some((b) => b.length === 1 && b.startIndex === idxs[0] && b.key === key)) continue;
        result.push({ startIndex: idxs[0], length: 1, times: idxs, key, score: idxs.length });
    }
    result.sort((a, b) => b.score - a.score);
    return result;
}

function findChorusClip(lines, duration) {
    const dur = Math.max(20, Number(duration) || 180);
    const synced = (lines || [])
        .filter((l) => l && Number.isFinite(Number(l.time)) && String(l.text || '').trim())
        .map((l) => ({ ...l, time: Math.max(0, Number(l.time)), text: String(l.text).trim() }))
        .sort((a, b) => a.time - b.time);

    const defaultLen = Math.min(26, Math.max(12, dur * 0.25));
    const fallback = () => {
        const start = Math.max(0, Math.min(Math.max(0, dur - defaultLen), dur * 0.28));
        const end = Math.min(dur, start + defaultLen);
        return { start, end, lines: synced.filter((l) => l.time >= start - 0.2 && l.time < end) };
    };

    if (synced.length < 4) return fallback();

    const norm = synced.map((l) => normalizeLineForChorus(l.text));
    const blocks = findRepeatedBlocks(norm);
    if (!blocks.length) return fallback();

    const MAX_CLIP = 32;
    const MIN_CLIP = 6;

    const makeCandidate = (block, occIndex) => {
        const start = Math.max(0, synced[occIndex].time - 0.2);
        const endLineIdx = Math.min(synced.length - 1, occIndex + block.length - 1);
        const lastLineTime = synced[endLineIdx].time;
        let end = endLineIdx + 1 < synced.length ? synced[endLineIdx + 1].time : dur;
        if (!(end > lastLineTime + 0.5)) end = lastLineTime + 3;
        end = Math.min(dur, end);
        let clipEnd = end;
        let complete = true;
        if (clipEnd - start > MAX_CLIP) {
            clipEnd = Math.min(dur, start + MAX_CLIP);
            complete = false;
        }
        if (clipEnd - start < MIN_CLIP) return null;
        return {
            start,
            end: clipEnd,
            complete,
            blockLen: block.length,
            count: block.times.length,
            occIndex
        };
    };

    let best = null;
    let bestIncomplete = null;
    for (const block of blocks) {
        // Evaluate the first occurrence (and later ones if the first is too early/late).
        for (const occIndex of block.times) {
            const cand = makeCandidate(block, occIndex);
            if (!cand) continue;
            const candLines = synced.slice(occIndex, Math.min(synced.length, occIndex + block.length));
            const ratios = candLines.map((l) => renderableRatio(l.text));
            const avgRenderable = ratios.length ? ratios.reduce((a,b)=>a+b,0) / ratios.length : 0;
            const renderPenalty = avgRenderable < 0.55 ? -6 : (avgRenderable < 0.75 ? -2 : 0);
            const earlyBonus = cand.start <= 12 ? 2 : 0;
            if (cand.complete) {
                const score = block.length * block.times.length + Math.min(4, block.length) + (block.length >= 2 ? 2 : 0) + earlyBonus - cand.start * 0.005 + renderPenalty;
                if (!best || score > best.score) best = { ...cand, score };
            } else {
                const score = block.length * block.times.length + earlyBonus - cand.start * 0.005 + renderPenalty;
                if (!bestIncomplete || score > bestIncomplete.score) bestIncomplete = { ...cand, score };
            }
        }
    }

    let chosen = best || bestIncomplete;

    // If the picked chorus is mostly unrenderable (non-Latin script we can't draw),
    // fall back to the most renderable lyric window so the video still shows text.
    const pickRenderableWindow = () => {
        let wBest = null;
        for (let i = 0; i < synced.length; i++) {
            if (renderableRatio(synced[i].text) < 0.5) continue;
            let j = i;
            let endT = Math.min(dur, synced[i].time + 24);
            while (j + 1 < synced.length && synced[j + 1].time < endT) j++;
            const win = synced.slice(i, j + 1);
            const ratios = win.map((l) => renderableRatio(l.text));
            const avg = ratios.reduce((a,b)=>a+b,0) / Math.max(1, ratios.length);
            const good = ratios.filter((r) => r >= 0.5).length;
            const span = (synced[j].time - synced[i].time) || 1;
            const score = avg * 10 + good + Math.min(8, span) - synced[i].time * 0.01;
            if (!wBest || score > wBest.score) wBest = { i, j, score };
        }
        if (!wBest) return null;
        const startW = Math.max(0, synced[wBest.i].time - 0.2);
        let endW = wBest.j + 1 < synced.length ? synced[wBest.j + 1].time : Math.min(dur, synced[wBest.j].time + 4);
        endW = Math.min(dur, endW);
        if (endW - startW < MIN_CLIP) endW = Math.min(dur, startW + defaultLen);
        return { start: startW, end: endW, lines: synced.filter((l) => l.time >= startW - 0.2 && l.time < endW - 0.05) };
    };

    if (chosen) {
        const chosenLines = synced.filter((l) => l.time >= chosen.start - 0.2 && l.time < chosen.end - 0.05);
        const avgR = chosenLines.length ? chosenLines.reduce((a,l)=>a+renderableRatio(l.text),0)/chosenLines.length : 0;
        if (avgR < 0.55) {
            const rw = pickRenderableWindow();
            if (rw) return rw;
        }
    }

    if (!chosen) {
        const rw = pickRenderableWindow();
        if (rw) return rw;
        return fallback();
    }

    let start = chosen.start;
    const end = chosen.end;

    // If the chorus block is preceded right away by a repeated pickup line
    // (e.g. "But you should know that I died slow" before the main hook),
    // include it so the clip starts at the full, natural sing-along moment.
    const firstIdx = chosen.occIndex;
    if (firstIdx > 0) {
        const prevIdx = firstIdx - 1;
        const prevNorm = norm[prevIdx];
        const repeatedCount = prevNorm ? norm.filter((x) => x && x === prevNorm).length : 0;
        const gap = synced[firstIdx].time - synced[prevIdx].time;
        const extendedStart = Math.max(0, synced[prevIdx].time - 0.2);
        if (repeatedCount >= 2 && gap > 0 && gap <= 8 && end - extendedStart <= MAX_CLIP) {
            start = extendedStart;
        }
    }

    const clipLines = synced.filter((l) => l.time >= start - 0.2 && l.time < end - 0.05);
    return { start, end, lines: clipLines };
}

// ---------- Bratify-style renderer (scraped from bratify.app) ----------

let _glyphBundle = null;
function loadGlyphs() {
    if (_glyphBundle) return _glyphBundle;
    const file = path.join(__dirname, '../assets/bratfont/glyphs.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const chars = {};
    for (const [ch, info] of Object.entries(raw.chars)) {
        chars[ch] = {
            advance: info.advance,
            left: info.left,
            top: info.top,
            w: info.w,
            h: info.h,
            png: info.png ? Buffer.from(info.png, 'base64') : null
        };
    }
    _glyphBundle = { refSize: raw.refSize, capRatio: raw.capRatio || 0.73, chars };
    return _glyphBundle;
}

function hexToRgb(hex) {
    const h = String(hex || '#000000').replace('#', '');
    const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h.padEnd(6, '0').slice(0, 6);
    return [
        parseInt(full.slice(0, 2), 16) || 0,
        parseInt(full.slice(2, 4), 16) || 0,
        parseInt(full.slice(4, 6), 16) || 0
    ];
}

function getBackgroundRaw(width, height, hex, cache) {
    const key = `${width}x${height}:${hex}`;
    if (cache.bg.has(key)) return cache.bg.get(key);
    const [r, g, b] = hexToRgb(hex);
    const buf = Buffer.alloc(width * height * 4);
    // Static subtle grain baked into the background for a lo-fi brat look
    let seed = 0x9e3779b9;
    for (let i = 0; i < width * height; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const d = (seed >>> 24) % 9 - 8; // -8..0 subtle brat grain
        const o = i * 4;
        buf[o] = Math.max(0, Math.min(255, r + d));
        buf[o + 1] = Math.max(0, Math.min(255, g + d));
        buf[o + 2] = Math.max(0, Math.min(255, b + d));
        buf[o + 3] = 255;
    }
    cache.bg.set(key, buf);
    return buf;
}

function decodePng(buf) {
    const { PNG } = require('pngjs');
    return PNG.sync.read(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
}

function encodePng(rgba, width, height) {
    const { PNG } = require('pngjs');
    const png = new PNG({ width, height, deflateLevel: 1, deflateStrategy: 0, filterType: 0 });
    png.data = Buffer.from(rgba);
    return PNG.sync.write(png, { deflateLevel: 1, deflateStrategy: 0, filterType: 0 });
}

function resizeRgba(src, sw, sh, dw, dh) {
    const out = Buffer.alloc(dw * dh * 4);
    for (let y = 0; y < dh; y++) {
        const sy = Math.min(sh - 1, Math.floor((y * sh) / dh));
        for (let x = 0; x < dw; x++) {
            const sx = Math.min(sw - 1, Math.floor((x * sw) / dw));
            const si = (sy * sw + sx) * 4;
            const di = (y * dw + x) * 4;
            out[di] = src[si];
            out[di + 1] = src[si + 1];
            out[di + 2] = src[si + 2];
            out[di + 3] = src[si + 3];
        }
    }
    return out;
}

function blurAlpha(rgba, w, h, radius) {
    const r = Math.max(0, Math.round(radius));
    if (r <= 0) return rgba;
    const tmp = Buffer.alloc(rgba.length);
    const out = Buffer.alloc(rgba.length);
    const size = r * 2 + 1;
    // horizontal
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            let a = 0, c = 0;
            for (let k = -r; k <= r; k++) {
                const xx = Math.min(w - 1, Math.max(0, x + k));
                a += rgba[(y * w + xx) * 4 + 3];
                c++;
            }
            const i = (y * w + x) * 4;
            tmp[i] = rgba[i]; tmp[i + 1] = rgba[i + 1]; tmp[i + 2] = rgba[i + 2];
            tmp[i + 3] = Math.round(a / c);
        }
    }
    // vertical
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            let a = 0, c = 0;
            for (let k = -r; k <= r; k++) {
                const yy = Math.min(h - 1, Math.max(0, y + k));
                a += tmp[(yy * w + x) * 4 + 3];
                c++;
            }
            const i = (y * w + x) * 4;
            out[i] = tmp[i]; out[i + 1] = tmp[i + 1]; out[i + 2] = tmp[i + 2];
            out[i + 3] = Math.round(a / c);
        }
    }
    return out;
}

function measureLine(text, fontSize, glyphs) {
    const scale = fontSize / glyphs.refSize;
    let width = 0;
    for (const ch of text) {
        const g = glyphs.chars[ch] || glyphs.chars['?'];
        width += g.advance * scale;
    }
    return width;
}

function wrapWords(words, fontSize, maxWidth, glyphs) {
    const lines = [];
    let current = '';
    for (const word of words) {
        const candidate = current ? `${current} ${word}` : word;
        if (current && measureLine(candidate, fontSize, glyphs) > maxWidth) {
            lines.push(current);
            current = word;
        } else {
            current = candidate;
        }
    }
    if (current) lines.push(current);
    return lines;
}

function layoutPhrase(words, width, height) {
    const glyphs = loadGlyphs();
    const pad = Math.max(20, 0.08 * Math.min(width, height));
    const maxW = width - 2 * pad;
    const maxH = height - 2 * pad;
    let fontSize = 0.18 * Math.min(width, height);
    let lines = [];

    const overflow = (fs, ls) => {
        if (ls.length * 1.2 * fs > maxH + 0.5) return true;
        for (const l of ls) if (measureLine(l, fs, glyphs) > maxW + 0.5) return true;
        return false;
    };

    do {
        lines = wrapWords(words, fontSize, maxW, glyphs);
        if (!overflow(fontSize, lines)) break;
        fontSize *= 0.95;
    } while (fontSize > 10);

    const lineHeight = 1.2 * fontSize;
    const totalH = lines.length * lineHeight;
    const startY = (height - totalH) / 2;
    const scale = fontSize / glyphs.refSize;
    const placements = [];

    lines.forEach((line, i) => {
        const widthPx = measureLine(line, fontSize, glyphs);
        let x = (width - widthPx) / 2;
        const lineTop = startY + i * lineHeight;
        const baseline = lineTop + lineHeight / 2 + (glyphs.capRatio * fontSize) / 2;
        for (const ch of line) {
            const g = glyphs.chars[ch] || glyphs.chars['?'];
            if (g.png && g.w > 0 && g.h > 0) {
                placements.push({
                    ch,
                    x: x + g.left * scale,
                    y: baseline + g.top * scale,
                    w: Math.max(1, Math.round(g.w * scale)),
                    h: Math.max(1, Math.round(g.h * scale))
                });
            }
            x += g.advance * scale;
        }
    });

    return { fontSize, lines, placements };
}

function getGlyphLayer(ch, fontSize, targetW, targetH, textColor, cache) {
    const key = `${ch}|${fontSize.toFixed(3)}|${textColor}|${targetW}x${targetH}`;
    if (cache.glyphs.has(key)) return cache.glyphs.get(key);
    const glyphs = loadGlyphs();
    const g = glyphs.chars[ch] || glyphs.chars['?'];
    const srcKey = `src:${ch}`;
    let decoded = cache.srcGlyphs.get(srcKey);
    if (!decoded) { decoded = decodePng(g.png); cache.srcGlyphs.set(srcKey, decoded); }
    let rgba = resizeRgba(decoded.data, decoded.width, decoded.height, targetW, targetH);
    // Text color: source glyphs are black; for white text invert RGB.
    const white = String(textColor).toUpperCase() === '#FFFFFF';
    if (white) {
        for (let i = 0; i < rgba.length; i += 4) {
            rgba[i] = 255 - rgba[i];
            rgba[i + 1] = 255 - rgba[i + 1];
            rgba[i + 2] = 255 - rgba[i + 2];
        }
    }
    // Intentional brat-style lo-fi: soft/inky edges.
    rgba = blurAlpha(rgba, targetW, targetH, 1);
    cache.glyphs.set(key, { data: rgba, width: targetW, height: targetH });
    return cache.glyphs.get(key);
}

function compositeRgba(dst, dw, dh, src, sw, sh, left, top) {
    for (let y = 0; y < sh; y++) {
        const dy = top + y;
        if (dy < 0 || dy >= dh) continue;
        for (let x = 0; x < sw; x++) {
            const dx = left + x;
            if (dx < 0 || dx >= dw) continue;
            const si = (y * sw + x) * 4;
            const sa = src[si + 3] / 255;
            if (sa <= 0) continue;
            const di = (dy * dw + dx) * 4;
            const da = dst[di + 3] / 255;
            const oa = sa + da * (1 - sa);
            if (oa <= 0) continue;
            dst[di] = Math.round((src[si] * sa + dst[di] * da * (1 - sa)) / oa);
            dst[di + 1] = Math.round((src[si + 1] * sa + dst[di + 1] * da * (1 - sa)) / oa);
            dst[di + 2] = Math.round((src[si + 2] * sa + dst[di + 2] * da * (1 - sa)) / oa);
            dst[di + 3] = Math.round(oa * 255);
        }
    }
}

async function renderFrameBuffer(words, opts, cache) {
    const width = opts.width;
    const height = opts.height;
    const frame = Buffer.from(getBackgroundRaw(width, height, opts.bg, cache)); // copy
    const { fontSize, placements } = words && words.length
        ? layoutPhrase(words, width, height)
        : { fontSize: 0, placements: [] };

    for (const p of placements) {
        const layer = getGlyphLayer(p.ch, fontSize, p.w, p.h, opts.text, cache);
        compositeRgba(frame, width, height, layer.data, layer.width, layer.height, Math.round(p.x), Math.round(p.y));
    }

    return encodePng(frame, width, height);
}

function buildFrameTimeline(lines, title, clipDur) {
    const normLines = [];
    for (const l of lines || []) {
        const words = renderableText(l.text).split(/\s+/).filter(Boolean);
        if (!words.length) continue;
        const t = Math.max(0, Math.min(Math.max(0, clipDur - 0.05), Number(l.time) || 0));
        let wordTimes = null;
        if (Array.isArray(l.words) && l.words.length >= words.length) {
            const times = l.words.map((w) => Number(w.time));
            if (times.every((x) => Number.isFinite(x))) wordTimes = times.slice(0, words.length);
        }
        normLines.push({ time: t, words, wordTimes });
    }
    normLines.sort((a, b) => a.time - b.time);

    if (!normLines.length) {
        const words = renderableText(title || 'brat lyric').split(/\s+/).filter(Boolean).slice(0, 10);
        normLines.push({ time: 0, words: words.length ? words : ['brat', 'lyric'] });
    }

    const segments = [];
    const firstTime = normLines[0].time;
    if (firstTime > 0.05) {
        segments.push({ start: 0, end: firstTime, words: [] });
    }

    let cursor = segments.length ? segments[0].end : 0;
    for (let i = 0; i < normLines.length; i++) {
        const cur = normLines[i];
        const lineStart = Math.min(clipDur, Math.max(cursor, cur.time));
        const nextTime = i + 1 < normLines.length ? Math.min(clipDur, normLines[i + 1].time) : clipDur;
        const lineEnd = Math.min(clipDur, Math.max(lineStart, nextTime));
        if (lineEnd - lineStart < 0.05) continue;

        const words = cur.words;
        const interval = lineEnd - lineStart;
        let starts;
        if (cur.wordTimes && cur.wordTimes.length >= words.length) {
            // Use real per-word timestamps from LRCLIB lyricsfile when available.
            starts = [];
            let prev = lineStart;
            for (let j = 0; j < words.length; j++) {
                let s = Number(cur.wordTimes[j]);
                if (!Number.isFinite(s)) s = prev;
                s = Math.max(lineStart, Math.min(lineEnd, s));
                if (s < prev) s = prev;
                starts.push(s);
                prev = s;
            }
        } else {
            const revealSpan = Math.min(interval, Math.max(1.0, words.length * 0.55));
            const step = revealSpan / words.length;
            starts = words.map((_, j) => lineStart + j * step);
        }
        for (let j = 0; j < words.length; j++) {
            const s = starts[j];
            const e = j === words.length - 1 ? lineEnd : Math.max(s, starts[j + 1]);
            if (e - s < 0.02) continue;
            segments.push({ start: s, end: e, words: words.slice(0, j + 1) });
        }
        cursor = lineEnd;
    }

    // Ensure there are no timeline gaps (extend previous frame if a tiny segment was skipped).
    for (let i = 1; i < segments.length; i++) {
        if (segments[i].start > segments[i - 1].end) {
            segments[i - 1].end = segments[i].start;
        }
    }

    if (cursor < clipDur - 0.02) {
        const lastWords = segments.length ? segments[segments.length - 1].words : [];
        segments.push({ start: cursor, end: clipDur, words: lastWords });
    }
    if (!segments.length) {
        const words = renderableText(title || 'brat lyric').split(/\s+/).filter(Boolean).slice(0, 10);
        segments.push({ start: 0, end: clipDur, words: words.length ? words : ['brat', 'lyric'] });
    }
    return segments;
}

async function makeBratLyricVideo({ audioPath, outPath, clipDur, lines, title, style }) {
    ensureDir(path.dirname(outPath));
    const work = path.dirname(outPath);
    const framesDir = path.join(work, 'frames');
    ensureDir(framesDir);

    const FPS = Number(process.env.BRAT_FPS || 15);
    const segments = buildFrameTimeline(lines, title, clipDur);
    const RENDER_SIZE = 540; // render low-res, then softly upscale for intentional brat lo-fi look
    const opts = { width: RENDER_SIZE, height: RENDER_SIZE, bg: style.bg, text: style.text };
    const cache = { glyphs: new Map(), bg: new Map(), srcGlyphs: new Map() };
    const concatLines = ['ffconcat version 1.0'];

    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        const dur = Math.max(0.03, seg.end - seg.start);
        const buf = await renderFrameBuffer(seg.words, opts, cache);
        const framePath = path.join(framesDir, `frame_${String(i).padStart(4, '0')}.png`);
        fs.writeFileSync(framePath, buf);
        const escaped = framePath.replace(/'/g, "'\\''");
        concatLines.push(`file '${escaped}'`);
        concatLines.push(`duration ${dur.toFixed(3)}`);
    }

    if (segments.length) {
        const lastPath = path.join(framesDir, `frame_${String(segments.length - 1).padStart(4, '0')}.png`);
        concatLines.push(`file '${lastPath.replace(/'/g, "'\\''")}'`);
    }

    const concatPath = path.join(work, 'concat.txt');
    fs.writeFileSync(concatPath, concatLines.join('\n') + '\n');

    const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
    const vcodec = process.env.FFMPEG_VCODEC || 'mpeg4';
    const acodec = process.env.FFMPEG_ACODEC || 'copy';
    const videoArgs = vcodec === 'libx264'
        ? ['-c:v', 'libx264', '-preset', 'medium', '-crf', '23', '-tune', 'animation', '-profile:v', 'high', '-level', '4.0', '-x264-params', 'keyint=120:min-keyint=60:ref=3:bframes=3']
        : ['-c:v', vcodec, '-q:v', process.env.FFMPEG_QV || '5'];
    const audioArgs = acodec === 'aac'
        ? ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000']
        : ['-c:a', acodec];
    await run(ffmpeg, [
        '-y',
        '-f', 'concat', '-safe', '0', '-i', concatPath,
        '-i', audioPath,
        '-vf', `fps=${FPS},scale=1080:1080:flags=bilinear,format=yuv420p`,
        ...videoArgs,
        ...audioArgs,
        '-t', String(clipDur),
        '-movflags', '+faststart',
        outPath
    ]);
}


// ---------- Public generation pipeline ----------

function splitTitleArtist(videoTitle, uploader) {
    let title = String(videoTitle || '').trim();
    let artist = String(uploader || '').trim();
    title = title
        .replace(/\s*[\(\[][^)\]]*(?:lyrics?|visuali[sz]er|official|audio|video|music)[^)\]]*[\)\]]/gi, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
    const m = title.match(/^(.{1,80}?)\s+-\s+(.+)$/);
    if (m) {
        artist = m[1].trim();
        title = m[2].trim();
    }
    return { title: title || String(videoTitle || 'Unknown Title').trim(), artist: artist || 'Unknown Artist' };
}

async function generateBratLyric({ search, outPath, startSec = null, endSec = null }) {
    const query = String(search || '').trim();
    if (!query) throw new Error('Missing search query');
    const hasStart = startSec !== null && startSec !== undefined && String(startSec).trim() !== '';
    const hasEnd = endSec !== null && endSec !== undefined && String(endSec).trim() !== '';

    const searchRes = await yts(query);
    const video = (searchRes.videos || [])[0];
    if (!video) throw new Error('No YouTube result found');

    const workDir = path.join(TMP_ROOT, 'work', `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
    ensureDir(workDir);
    ensureDir(path.dirname(outPath));
    const audioPath = path.join(workDir, 'audio.mp3');
    const clipPath = path.join(workDir, 'clip.mp3');
    const tmpOut = path.join(workDir, 'bratlyric.mp4');

    try {
        const dl = await cnvmp3Download(video.url);
        fs.writeFileSync(audioPath, dl.buffer);

        const fromTitle = splitTitleArtist(dl.title || video.title, dl.uploader || video.author?.name || '');
        const rawTitle = dl.title || video.title || 'Unknown Title';
        const uploader = dl.uploader || video.author?.name || '';
        const duration = Number(dl.duration) || Number(video.seconds) || 180;

        const lyricData = await fetchLyrics(query, rawTitle, uploader).catch(() => null);
        let synced = [];
        const wordLines = lyricData?.lyricsfile ? parseLyricsFile(lyricData.lyricsfile) : [];
        if (wordLines.length) {
            synced = wordLines.map((l) => ({
                time: l.startMs / 1000,
                endTime: l.endMs != null ? l.endMs / 1000 : null,
                text: l.text,
                words: l.words.length
                    ? l.words.map((w) => ({ text: w.text, time: w.startMs / 1000 }))
                    : undefined
            }));
        } else if (lyricData?.syncedLyrics) {
            synced = parseLRC(lyricData.syncedLyrics);
        }
        if (!synced.length && lyricData?.plainLyrics) {
            const plainLines = String(lyricData.plainLyrics).split(/\r?\n/).map((t) => t.trim()).filter(Boolean);
            const span = Math.max(15, duration - 10);
            const step = plainLines.length ? span / plainLines.length : 2;
            synced = plainLines.map((text, i) => ({ time: 5 + i * step, text }));
        }

        let start;
        let clipEnd;
        let linesSource = synced;
        if (hasStart || hasEnd) {
            const sVal = hasStart ? Number(startSec) : 0;
            const eVal = hasEnd ? Number(endSec) : null;
            if (!Number.isFinite(sVal) || sVal < 0) {
                const err = new Error('Invalid "start" parameter. Use seconds (number >= 0).');
                err.statusCode = 400; err.code = 'INVALID_START'; throw err;
            }
            if (hasEnd && (!Number.isFinite(eVal) || eVal <= 0)) {
                const err = new Error('Invalid "end" parameter. Use seconds (number > 0).');
                err.statusCode = 400; err.code = 'INVALID_END'; throw err;
            }
            start = sVal;
            clipEnd = hasEnd ? eVal : Math.min(duration, start + 20);
            if (start >= duration) {
                const err = new Error(`Invalid start: ${start}s is beyond music duration (${duration.toFixed(2)}s).`);
                err.statusCode = 400; err.code = 'INVALID_RANGE'; throw err;
            }
            if (clipEnd > duration) {
                const err = new Error(`Invalid end: ${clipEnd}s is beyond music duration (${duration.toFixed(2)}s). Choose an end <= ${Math.floor(duration)}s.`);
                err.statusCode = 400; err.code = 'INVALID_RANGE'; throw err;
            }
            if ((clipEnd - start) < 2) {
                const err = new Error('Invalid range: end must be at least 2 seconds after start.');
                err.statusCode = 400; err.code = 'INVALID_RANGE'; throw err;
            }
            if ((clipEnd - start) > 60) {
                const err = new Error('Invalid range: clip is too long (max 60 seconds).');
                err.statusCode = 400; err.code = 'INVALID_RANGE'; throw err;
            }
            // keep lyrics that fall inside requested window
            const windowLines = synced.filter((l) => l.time >= start - 0.5 && l.time < clipEnd + 0.5);
            linesSource = windowLines.length ? windowLines : [{ time: start, text: fromTitle.title || query }];
        } else {
            const chorus = findChorusClip(synced, duration);
            start = Math.max(0, chorus.start);
            clipEnd = Math.max(chorus.end, start + 1);
            linesSource = (chorus.lines || []);
        }
        const clipDur = Math.max(1, clipEnd - start);

        await run(process.env.FFMPEG_PATH || 'ffmpeg', [
            '-y',
            '-ss', String(start),
            '-t', String(clipDur),
            '-i', audioPath,
            '-vn',
            '-c:a', 'copy',
            clipPath
        ]);

        const LYRIC_LEAD = 0.05;
        const linesForVideo = (linesSource || [])
            .map((l) => {
                const base = Math.max(0, l.time - start - LYRIC_LEAD);
                let words;
                if (Array.isArray(l.words) && l.words.length) {
                    words = l.words.map((w) => ({
                        text: w.text,
                        time: Math.max(0, Number(w.time) - start - LYRIC_LEAD)
                    }));
                }
                return { ...l, time: base, words };
            })
            .filter((l) => l.time < clipDur - 0.05);

        await makeBratLyricVideo({
            audioPath: clipPath,
            outPath: tmpOut,
            clipDur,
            lines: linesForVideo,
            title: fromTitle.title,
            style: COLOR_PRESETS.white
        });

        try {
            fs.renameSync(tmpOut, outPath);
        } catch {
            fs.copyFileSync(tmpOut, outPath);
        }

        return {
            title: fromTitle.title,
            artist: fromTitle.artist,
            chorusStart: start,
            chorusEnd: clipEnd,
            duration: clipDur
        };
    } finally {
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
    }
}

module.exports = {
    generateBratLyric,
    cnvmp3Download,
    fetchLyrics,
    parseLRC,
    parseLyricsFile,
    findChorusClip,
    makeBratLyricVideo,
    COLOR_PRESETS
};
