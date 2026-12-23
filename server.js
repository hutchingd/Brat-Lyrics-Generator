'use strict';

const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const path = require('path');
const { generateBratLyric } = require('./lib/bratlyric');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const TEMP_ROOT = path.join(__dirname, 'temp');
const VIDEO_DIR = path.join(TEMP_ROOT, 'videos');
const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const VIDEO_TTL_MS = Number(process.env.VIDEO_TTL_MS) || 5 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS) || 10 * 60 * 1000;
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX) || 5;
const DOWNLOAD_RATE_LIMIT_WINDOW_MS = Number(process.env.DOWNLOAD_RATE_LIMIT_WINDOW_MS) || 60 * 1000;
const DOWNLOAD_RATE_LIMIT_MAX = Number(process.env.DOWNLOAD_RATE_LIMIT_MAX) || 30;
const inFlightIds = new Set();

fs.mkdirSync(VIDEO_DIR, { recursive: true });

// Respect X-Forwarded-Proto / X-Forwarded-Host when deployed behind a proxy/tunnel.
app.set('trust proxy', true);
app.disable('x-powered-by');

function createRateLimiter({ windowMs, max }) {
    const hits = new Map();
    const cleanup = setInterval(() => {
        const now = Date.now();
        for (const [key, rec] of hits.entries()) {
            if (rec.resetAt <= now) hits.delete(key);
        }
    }, Math.min(windowMs, 60 * 1000));
    if (cleanup.unref) cleanup.unref();

    return (req, res, next) => {
        const ip = req.ip || req.socket?.remoteAddress || 'unknown';
        const now = Date.now();
        let rec = hits.get(ip);
        if (!rec || rec.resetAt <= now) {
            rec = { count: 0, resetAt: now + windowMs };
            hits.set(ip, rec);
        }
        rec.count++;
        const remaining = Math.max(0, max - rec.count);
        res.setHeader('X-RateLimit-Limit', String(max));
        res.setHeader('X-RateLimit-Remaining', String(remaining));
        res.setHeader('X-RateLimit-Reset', String(Math.ceil(rec.resetAt / 1000)));
        if (rec.count > max) {
            const retryAfter = Math.max(1, Math.ceil((rec.resetAt - now) / 1000));
            res.setHeader('Retry-After', String(retryAfter));
            return res.status(429).json({
                success: false,
                error: 'Rate limit exceeded. Please try again later.',
                retryAfter
            });
        }
        next();
    };
}

const generateLimiter = createRateLimiter({ windowMs: RATE_LIMIT_WINDOW_MS, max: RATE_LIMIT_MAX });
const downloadLimiter = createRateLimiter({ windowMs: DOWNLOAD_RATE_LIMIT_WINDOW_MS, max: DOWNLOAD_RATE_LIMIT_MAX });

function getVideoIfFresh(id) {
    const filePath = path.join(VIDEO_DIR, `${id}.mp4`);
    if (!fs.existsSync(filePath)) return { status: 'missing' };
    const stat = fs.statSync(filePath);
    if (Date.now() - stat.mtimeMs > VIDEO_TTL_MS) {
        try { fs.unlinkSync(filePath); } catch {}
        return { status: 'expired' };
    }
    return { status: 'ok', filePath };
}

function makeId() {
    for (let attempt = 0; attempt < 100; attempt++) {
        const bytes = crypto.randomBytes(7);
        let id = '';
        for (let i = 0; i < 7; i++) id += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
        if (inFlightIds.has(id)) continue;
        if (fs.existsSync(path.join(VIDEO_DIR, `${id}.mp4`))) continue;
        inFlightIds.add(id);
        return id;
    }
    throw new Error('Could not allocate a unique download id');
}

function cleanupOldVideos() {
    try {
        const now = Date.now();
        for (const file of fs.readdirSync(VIDEO_DIR)) {
            if (!file.endsWith('.mp4')) continue;
            const full = path.join(VIDEO_DIR, file);
            const stat = fs.statSync(full);
            if (now - stat.mtimeMs > VIDEO_TTL_MS) fs.unlinkSync(full);
        }
    } catch {}
}
const cleanupTimer = setInterval(cleanupOldVideos, 30 * 1000);
if (cleanupTimer.unref) cleanupTimer.unref();

app.get('/', (req, res) => {
    res.json({
        success: true,
        name: 'bratlyrics-api',
        endpoints: {
            generate: '/api/bratlyrics?search=song search',
            download: '/api/download/:id.mp4 (expires in 5 minutes)'
        }
    });
});

app.get('/api/bratlyrics', generateLimiter, async (req, res) => {
    const search = String(req.query.search || '').trim();
    if (!search) {
        return res.status(400).json({
            success: false,
            error: 'Missing required query parameter: search'
        });
    }

    const parseTimeParam = (name, raw) => {
        if (raw === undefined || raw === null || String(raw).trim() === '') return null;
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0) {
            const err = new Error(`Invalid "${name}" parameter: "${raw}". Use seconds as a number (e.g. ${name}=30).`);
            err.statusCode = 400; err.code = 'INVALID_PARAM';
            throw err;
        }
        return n;
    };

    let startSec = null;
    let endSec = null;
    try {
        startSec = parseTimeParam('start', req.query.start);
        endSec = parseTimeParam('end', req.query.end);
        if (startSec !== null && endSec !== null && endSec <= startSec) {
            const err = new Error(`Invalid range: end (${endSec}s) must be greater than start (${startSec}s).`);
            err.statusCode = 400; err.code = 'INVALID_RANGE';
            throw err;
        }
    } catch (err) {
        return res.status(err.statusCode || 400).json({ success: false, error: err.message, code: err.code || 'INVALID_PARAM' });
    }

    let id;
    try {
        id = makeId();
        cleanupOldVideos();
        const outPath = path.join(VIDEO_DIR, `${id}.mp4`);
        const result = await generateBratLyric({ search, outPath, startSec, endSec });
        const forwardedHost = req.get('x-forwarded-host');
        const host = forwardedHost ? forwardedHost.split(',')[0].trim() : req.get('host');
        const baseUrl = `${req.protocol}://${host}`;
        return res.json({
            success: true,
            title: result.title,
            artist: result.artist,
            start: result.chorusStart,
            end: result.chorusEnd,
            duration: result.duration,
            time: new Date().toISOString(),
            download: `${baseUrl}/api/download/${id}.mp4`
        });
    } catch (err) {
        console.error('[GET /api/bratlyrics]', err?.stack || err);
        const status = Number(err?.statusCode) || 500;
        return res.status(status).json({
            success: false,
            error: String(err?.message || 'Failed to generate brat lyric video'),
            ...(err?.code ? { code: err.code } : {})
        });
    } finally {
        if (id) inFlightIds.delete(id);
    }
});

app.get('/api/download/:file', downloadLimiter, (req, res) => {
    const file = String(req.params.file || '');
    const match = file.match(/^([A-Za-z0-9]{7})\.mp4$/);
    if (!match) return res.status(404).json({ success: false, error: 'Video not found' });

    const id = match[1];
    const state = getVideoIfFresh(id);
    if (state.status === 'expired') {
        return res.status(410).json({ success: false, error: 'Download link has expired (5 minute limit)' });
    }
    if (state.status !== 'ok') {
        return res.status(404).json({ success: false, error: 'Video not found or expired' });
    }
    const filePath = state.filePath;

    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Disposition', `inline; filename="bratlyrics-${id}.mp4"`);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.sendFile(filePath);
});

app.use((req, res) => {
    res.status(404).json({ success: false, error: 'Not found' });
});

if (require.main === module) {
    app.listen(PORT, '0.0.0.0', () => {
        console.log(`bratlyrics-api listening on http://0.0.0.0:${PORT}`);
    });
}

module.exports = app;
