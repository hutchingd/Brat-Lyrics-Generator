# Brat Lyrics Generator

Small API that turns a song search into a short brat-style lyric video.

It searches YouTube, grabs the audio, pulls synced lyrics (when available), picks a chorus-like section (or uses the range you give it), renders the lyric frames, then returns a temporary download link.

Live demo: https://bratlyrics.wasmer.app

## API

### Generate a video

```http
GET /api/bratlyrics?search=<song name>
```

Optional range (seconds):

```http
GET /api/bratlyrics?search=<song name>&start=20&end=60
```

Query params:

- `search` (required) — song name / search query
- `start` (optional) — clip start in seconds
- `end` (optional) — clip end in seconds

If `start`/`end` are not provided, the API auto-picks a chorus-like section from synced lyrics.

Example response:

```json
{
  "success": true,
  "title": "What If I Call (Merry Christmas, i miss you too)",
  "artist": "Alex Crichton & Victoria Justice",
  "start": 45.2,
  "end": 65.8,
  "duration": 20.6,
  "time": "2026-12-23T00:10:05.925Z",
  "download": "https://bratlyrics.wasmer.app/api/download/Awcp27a.mp4"
}
```

### Download

```http
GET /api/download/:id.mp4
```

- Download IDs are 7 characters (`A-Z a-z 0-9`)
- Links expire after **5 minutes** (returns `410` when expired)

## Validation / errors

The API returns clear `400` errors for bad ranges, for example:

- `start` or `end` is not a valid number
- `end <= start`
- `start` is beyond the song duration
- `end` is beyond the song duration
- clip is too short (< 2s) or too long (> 60s)

Example:

```json
{
  "success": false,
  "error": "Invalid end: 999s is beyond music duration (223.00s). Choose an end <= 223s.",
  "code": "INVALID_RANGE"
}
```

## Limits

- Generate endpoint: `5 requests / 10 minutes / IP`
- Download endpoint: `30 requests / minute / IP`
- Rate-limited responses return `429` with `Retry-After` and `X-RateLimit-*` headers

## Run locally

```bash
npm install
npm start
```

Server defaults to `http://localhost:3000`.

Quick test:

```bash
curl "http://localhost:3000/api/bratlyrics?search=what%20if%20i%20called%20alex%20crichton"
```

## Notes

- Video rendering is ffmpeg-based. The output is intentionally simple/lo-fi.
- On Wasmer Edge, ffmpeg is provided via `Anybuild`/Wasmer packages, so the deployed build uses codecs compatible with that runtime.
- For WhatsApp/browser-friendly H.264/AAC output on a full ffmpeg host, you can set:

```bash
FFMPEG_VCODEC=libx264
FFMPEG_ACODEC=aac
```

## Project files

- `server.js` — Express API, rate limits, temp-file expiry/cleanup
- `lib/bratlyric.js` — search/download/lyrics/clip selection/render pipeline
- `assets/bratfont/glyphs.json` — glyph atlas used by the renderer
- `app.yaml` / `Anybuild` — Wasmer deploy config
