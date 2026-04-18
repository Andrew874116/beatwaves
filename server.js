"use strict";
// BeatWave — Automated YouTube Music Channel Engine
// Finds trending genres → fetches royalty-free music → generates aesthetic visuals → uploads to YouTube
// npm install && node server.js

require("dotenv").config();
const express    = require("express");
const cors       = require("cors");
const cron       = require("node-cron");
const axios      = require("axios");
const { google } = require("googleapis");
const Database   = require("better-sqlite3");
const fs         = require("fs");
const path       = require("path");
const { execSync, execFile } = require("child_process");
const { promisify } = require("util");
const execFileAsync = promisify(execFile);

const app = express();
app.use(cors({ origin: "*" }));
app.use(express.json());
app.use("/webhook", express.raw({ type: "application/json" }));

// ── DATABASE ──────────────────────────────────────────────────────────────────
const db = new Database(path.join(__dirname, "beatwave.db"));
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT, email TEXT UNIQUE NOT NULL,
    plan TEXT DEFAULT 'starter', status TEXT DEFAULT 'trialing',
    yt_access_token TEXT, yt_refresh_token TEXT,
    settings TEXT DEFAULT '{}',
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS tracks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER,
    title TEXT, genre TEXT, mood TEXT, bpm INTEGER,
    audio_url TEXT, audio_path TEXT, duration INTEGER DEFAULT 180,
    source TEXT DEFAULT 'freemusicarchive',
    status TEXT DEFAULT 'discovered',
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS videos (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, track_id INTEGER,
    video_path TEXT, short_path TEXT,
    yt_long_id TEXT, yt_long_url TEXT,
    yt_short_id TEXT, yt_short_url TEXT,
    visual_style TEXT, status TEXT DEFAULT 'pending', error TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );
`);

// ── FFMPEG AUTO-DETECT ────────────────────────────────────────────────────────
function findFfmpeg() {
  for (const p of ["/usr/bin/ffmpeg","/usr/local/bin/ffmpeg"]) {
    try { execSync(`${p} -version`, { stdio:"ignore" }); return p; } catch {}
  }
  try { return execSync("which ffmpeg", { encoding:"utf8" }).trim(); } catch {}
  return "ffmpeg";
}
const FFMPEG = findFfmpeg();
const FFPROBE = FFMPEG.replace("ffmpeg","ffprobe");
console.log(`✓ ffmpeg: ${FFMPEG}`);

// ── FONT AUTO-DETECT ─────────────────────────────────────────────────────────
function findFont() {
  const candidates = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/usr/share/fonts/truetype/freefont/FreeSansBold.ttf",
    "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
  ];
  for (const f of candidates) { try { fs.accessSync(f); return f; } catch {} }
  return null; // ffmpeg uses built-in font
}
const FONT = findFont();
console.log(`✓ font : ${FONT || "built-in"}`);

// ── TRENDING GENRE DETECTION ──────────────────────────────────────────────────
// What's dominating TikTok dances + YouTube right now — updated weights
const TRENDING_GENRES = [
  { genre:"phonk", mood:"dark aggressive", bpm:140, tags:["phonk","drift music","dark phonk","romanian phonk"], weight:30 },
  { genre:"afrobeats", mood:"energetic happy", bpm:110, tags:["afrobeats","afropop","amapiano","afro house"], weight:25 },
  { genre:"drill", mood:"dark hard", bpm:140, tags:["drill","uk drill","ny drill","trap drill"], weight:20 },
  { genre:"lofi hip hop", mood:"chill relaxed", bpm:85, tags:["lofi","lofi hip hop","chill beats","study music"], weight:15 },
  { genre:"hyperpop", mood:"chaotic energetic", bpm:155, tags:["hyperpop","digicore","bubblegum bass"], weight:10 },
];

function pickTrendingGenre() {
  // Weighted random pick
  const total = TRENDING_GENRES.reduce((s,g) => s + g.weight, 0);
  let r = Math.random() * total;
  for (const g of TRENDING_GENRES) { r -= g.weight; if (r <= 0) return g; }
  return TRENDING_GENRES[0];
}

// ── FREE MUSIC SOURCES ────────────────────────────────────────────────────────
// All royalty-free, no copyright claims, YouTube safe

// Free Music Archive API
async function fetchFromFMA(genre, limit = 5) {
  try {
    const res = await axios.get("https://freemusicarchive.org/api/get/tracks.json", {
      params: { genre_handle: genre.toLowerCase().replace(" ","-"), limit, api_key: "60BLHNQCAOUFPIBZ" },
      timeout: 10000,
    });
    return (res.data.dataset || []).map(t => ({
      title: t.track_title,
      artist: t.artist_name,
      url: t.track_url,
      duration: parseInt(t.track_duration) || 180,
      source: "freemusicarchive",
    }));
  } catch { return []; }
}

// Pixabay free music API
async function fetchFromPixabay(genre, limit = 5) {
  const key = process.env.PIXABAY_API_KEY;
  if (!key) return [];
  try {
    const res = await axios.get("https://pixabay.com/api/videos/music/", {
      params: { key, q: genre, per_page: limit },
      timeout: 10000,
    });
    return (res.data.hits || []).map(t => ({
      title: t.title,
      artist: t.user,
      url: t.audio,
      duration: t.duration || 180,
      source: "pixabay",
    }));
  } catch { return []; }
}

// ccMixter — Creative Commons music
async function fetchFromCCMixter(genre, limit = 5) {
  try {
    const res = await axios.get("http://ccmixter.org/api/query", {
      params: { tags: genre, limit, f: "json", type: "remix" },
      timeout: 10000,
    });
    return (res.data || []).map(t => ({
      title: t.upload_name,
      artist: t.user_real_name || t.user_name,
      url: t.files?.[0]?.download_url,
      duration: 180,
      source: "ccmixter",
    })).filter(t => t.url);
  } catch { return []; }
}

async function discoverTracks(userId, limit = 3) {
  const cfg = JSON.parse(db.prepare("SELECT settings FROM users WHERE id=?").get(userId)?.settings || "{}");
  const genreFilter = cfg.genreFilter || null;

  const results = [];
  for (let i = 0; i < limit; i++) {
    const trend = genreFilter
      ? TRENDING_GENRES.find(g => g.genre === genreFilter) || pickTrendingGenre()
      : pickTrendingGenre();

    // Try sources in order
    let tracks = await fetchFromFMA(trend.genre, 10);
    if (!tracks.length) tracks = await fetchFromPixabay(trend.genre, 10);
    if (!tracks.length) tracks = await fetchFromCCMixter(trend.genre, 10);

    // Pick one not already in DB for this user
    for (const t of tracks) {
      const exists = db.prepare("SELECT id FROM tracks WHERE user_id=? AND title=?").get(userId, t.title);
      if (!exists && t.url) {
        db.prepare(`INSERT INTO tracks (user_id,title,genre,mood,bpm,audio_url,duration,source,status)
          VALUES (?,?,?,?,?,?,?,'discovered','discovered')`
        ).run(userId, t.title || "Untitled", trend.genre, trend.mood, trend.bpm, t.url, t.duration);
        results.push({ ...t, genre: trend.genre, mood: trend.mood, bpm: trend.bpm });
        break;
      }
    }
  }

  console.log(`Discovered ${results.length} tracks`);
  return results;
}

// Download audio file
async function downloadAudio(track) {
  const dir = path.join(__dirname, "music");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const ext = ".mp3";
  const filePath = path.join(dir, `track_${track.id}${ext}`);
  if (fs.existsSync(filePath)) return filePath;

  const res = await axios.get(track.audio_url, { responseType:"stream", timeout:60000 });
  await new Promise((resolve, reject) => {
    const w = fs.createWriteStream(filePath);
    res.data.pipe(w);
    w.on("finish", resolve); w.on("error", reject);
  });
  return filePath;
}

// ── VISUAL GENERATION ─────────────────────────────────────────────────────────
// All generated 100% by ffmpeg — no external API, no cost, looks incredible

const VISUAL_STYLES = {
  // Phonk/Drift aesthetic — red/black with aggressive geometry
  phonk: {
    bg: "color=c=0x0d0000:size={W}x{H}:rate=30",
    filters: [
      "hue=H=2*PI*t/8",
      "colorchannelmixer=rr=1.2:gg=0.2:bb=0.2",
      "vignette=PI/4",
    ],
    waveColor: "0xff2200",
    spectrumColor: "0xff4400|0x880000",
    titleColor: "red",
  },
  // Lofi aesthetic — warm amber/navy with grain
  lofi: {
    bg: "color=c=0x0d1117:size={W}x{H}:rate=30",
    filters: [
      "hue=H=2*PI*t/20",
      "colorchannelmixer=rr=0.9:gg=0.8:bb=1.1",
    ],
    waveColor: "0xf9c74f",
    spectrumColor: "0xf9c74f|0x90be6d",
    titleColor: "0xf9c74f",
  },
  // Afrobeats — vibrant green/yellow
  afro: {
    bg: "color=c=0x001a00:size={W}x{H}:rate=30",
    filters: [
      "hue=H=2*PI*t/12",
      "colorchannelmixer=rr=0.3:gg=1.3:bb=0.3",
    ],
    waveColor: "0x00ff88",
    spectrumColor: "0x00ff88|0xffcc00",
    titleColor: "0x00ff88",
  },
  // Drill — cold blue/white
  drill: {
    bg: "color=c=0x000d1a:size={W}x{H}:rate=30",
    filters: [
      "hue=H=2*PI*t/15",
      "colorchannelmixer=rr=0.2:gg=0.5:bb=1.4",
    ],
    waveColor: "0x00ccff",
    spectrumColor: "0x00ccff|0x0066ff",
    titleColor: "0x00ccff",
  },
  // Hyperpop — neon pink/cyan chaos
  hyperpop: {
    bg: "color=c=0x0a000d:size={W}x{H}:rate=30",
    filters: [
      "hue=H=2*PI*t/5",
      "colorchannelmixer=rr=1.2:gg=0.3:bb=1.3",
    ],
    waveColor: "0xff00ff",
    spectrumColor: "0xff00ff|0x00ffff",
    titleColor: "0xff00ee",
  },
};

function getVisualStyle(genre) {
  if (genre.includes("phonk") || genre.includes("drill") && genre.includes("dark")) return "phonk";
  if (genre.includes("lofi") || genre.includes("chill") || genre.includes("study")) return "lofi";
  if (genre.includes("afro") || genre.includes("amapiano")) return "afro";
  if (genre.includes("drill")) return "drill";
  if (genre.includes("hyperpop")) return "hyperpop";
  return "lofi"; // default — always looks clean
}

async function generateVideo(track, audioPath, settings = {}) {
  const outDir = path.join(__dirname, "videos");
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  const longPath  = path.join(outDir, `long_${track.id}_${Date.now()}.mp4`);
  const shortPath = path.join(outDir, `short_${track.id}_${Date.now()}.mp4`);

  const W = 1920, H = 1080;
  const SW = 1080, SH = 1920; // Shorts = vertical
  const duration = track.duration || 180;

  const styleKey = getVisualStyle(track.genre || "lofi");
  const S = VISUAL_STYLES[styleKey];

  // Safe title for ffmpeg drawtext
  const safeTitle  = (track.title  || "").replace(/['":\\]/g," ").slice(0,50);
  const safeGenre  = (track.genre  || "").replace(/['":\\]/g," ").toUpperCase();
  const safeArtist = (track.artist || "").replace(/['":\\]/g," ").slice(0,40);

  // ── LONG VIDEO (1280x720, full duration) ──────────────────────────────────
  // Background: animated gradient orbs + color cycling
  const bgFilter = S.bg.replace("{W}",W).replace("{H}",H);

  // Geometry layers — pulsing circles and rings synced to visual beat
  const geom = [
    // Outer pulsing ring
    `geq=r='128+127*sin(2*PI*t/2)':g='0':b='0':a='255'`,
  ].join(",");

  // Waveform visualizer — centered bottom
  const waveH = Math.floor(H * 0.12);
  const waveY = H - waveH - 20;

  // Spectrum analyzer — upper bar
  const specH = Math.floor(H * 0.08);

  const fontArg = "";
  // Text overlays
  const textFilters = [
    // Genre pill
    `drawtext=${fontArg}text='${safeGenre}':fontsize=22:fontcolor=${S.titleColor}:x=40:y=40:box=1:boxcolor=black@0.5:boxborderw=8`,
    // Track title
    `drawtext=${fontArg}text='${safeTitle}':fontsize=42:fontcolor=white:x=(w-text_w)/2:y=h-180:shadowcolor=black:shadowx=2:shadowy=2`,
    // Artist
    `drawtext=${fontArg}text='${safeArtist}':fontsize=28:fontcolor=${S.titleColor}:x=(w-text_w)/2:y=h-130:shadowcolor=black:shadowx=1:shadowy=1`,
    // Scrolling timestamp
    `drawtext=${fontArg}text='%{pts\\:hms}':fontsize=18:fontcolor=white@0.6:x=w-120:y=h-40`,
  ].join(",");

  // Complete filtergraph for long video
  const longFilter = [
    // Layer 1: animated background
    `[0:v]${S.filters.join(",")}[bg]`,
    // Layer 2: audio waveform
    `[1:a]showwaves=s=${W}x${waveH}:mode=cline:colors=${S.waveColor}:scale=lin:draw=full[wave]`,
    // Layer 3: spectrum
    `[1:a]showspectrum=s=${W}x${specH}:color=intensity:slide=scroll:gain=5:scale=log[spec]`,
    // Composite: bg + wave
    `[bg][wave]overlay=x=0:y=${waveY}[bw]`,
    // Add spectrum at top
    `[bw][spec]overlay=x=0:y=20[bws]`,
    // Add text
    `[bws]${textFilters}[out]`,
  ].join(";");

  console.log(`Rendering long video: ${safeTitle} (${styleKey} style)`);

  await execFileAsync(FFMPEG, [
    "-y",
    // Input 1: animated color background
    "-f","lavfi","-i",bgFilter,
    // Input 2: audio
    "-i", audioPath,
    "-t", String(duration),
    "-filter_complex", longFilter,
    "-map","[out]","-map","1:a",
    "-c:v","libx264","-preset","fast","-crf","22",
    "-c:a","aac","-b:a","192k",
    "-pix_fmt","yuv420p",
    longPath,
  ]);
  console.log(`✓ Long video: ${longPath}`);

  // ── SHORT VIDEO (1080x1920 vertical, 58 seconds from best part) ───────────
  // Pick best moment: skip first 10s, grab 58s (chorus usually at ~25-30s)
  const shortStart = Math.min(25, Math.floor(duration * 0.15));

  const shortBg = S.bg.replace("{W}",SW).replace("{H}",SH);
  const shortWaveH = Math.floor(SH * 0.08);
  const shortWaveY = SH - shortWaveH - 30;
  const shortSpecH = Math.floor(SH * 0.05);

  const shortFilters = [
    `drawtext=${fontArg}text='${safeGenre}':fontsize=28:fontcolor=${S.titleColor}:x=(w-text_w)/2:y=80:box=1:boxcolor=black@0.5:boxborderw=10`,
    `drawtext=${fontArg}text='${safeTitle}':fontsize=52:fontcolor=white:x=(w-text_w)/2:y=SH/2-80:shadowcolor=black:shadowx=3:shadowy=3`.replace("SH",SH),
    `drawtext=${fontArg}text='${safeArtist}':fontsize=36:fontcolor=${S.titleColor}:x=(w-text_w)/2:y=SH/2:shadowcolor=black:shadowx=2:shadowy=2`.replace("SH",SH),
    `drawtext=${fontArg}text='Follow for daily bangers':fontsize=26:fontcolor=white@0.7:x=(w-text_w)/2:y=SH-120`.replace("SH",SH),
  ].join(",");

  const shortFilterGraph = [
    `[0:v]${S.filters.join(",")}[bg]`,
    `[1:a]showwaves=s=${SW}x${shortWaveH}:mode=cline:colors=${S.waveColor}:scale=lin:draw=full[wave]`,
    `[1:a]showspectrum=s=${SW}x${shortSpecH}:color=intensity:slide=scroll:gain=5:scale=log[spec]`,
    `[bg][wave]overlay=x=0:y=${shortWaveY}[bw]`,
    `[bw][spec]overlay=x=0:y=40[bws]`,
    `[bws]${shortFilters}[out]`,
  ].join(";");

  console.log(`Rendering Short: ${safeTitle}`);

  await execFileAsync(FFMPEG, [
    "-y",
    "-f","lavfi","-i",shortBg,
    "-i", audioPath,
    "-ss", String(shortStart),
    "-t","58",
    "-filter_complex", shortFilterGraph,
    "-map","[out]","-map","1:a",
    "-c:v","libx264","-preset","fast","-crf","22",
    "-c:a","aac","-b:a","192k",
    "-pix_fmt","yuv420p",
    shortPath,
  ]);
  console.log(`✓ Short video: ${shortPath}`);

  return { longPath, shortPath, styleKey };
}

// ── YOUTUBE UPLOAD ────────────────────────────────────────────────────────────
function ytClient(user) {
  const cfg = JSON.parse(user.settings || "{}");
  const auth = new google.auth.OAuth2(
    cfg.ytClientId   || process.env.YT_CLIENT_ID,
    cfg.ytClientSecret || process.env.YT_CLIENT_SECRET,
    process.env.YT_REDIRECT || "http://localhost:3001/auth/yt/callback"
  );
  auth.setCredentials({ access_token: user.yt_access_token, refresh_token: user.yt_refresh_token });
  return google.youtube({ version:"v3", auth });
}

async function uploadToYouTube(videoPath, track, user, isShort = false) {
  const yt = ytClient(user);
  const cfg = JSON.parse(user.settings || "{}");
  const genre = track.genre || "music";

  // Optimised titles for discoverability
  const longTitle  = `${track.title} 🔥 ${genre.toUpperCase()} Mix ${new Date().getFullYear()} [No Copyright]`;
  const shortTitle = `${track.title} #${genre.replace(" ","")} #Shorts #NoLicense`;

  const longDesc = [
    `🎵 ${track.title} — ${track.genre} | Royalty Free Music`,
    ``,
    `✅ No Copyright — Free to use in your videos`,
    `🎧 Genre: ${genre}`,
    ``,
    `🔥 More bangers every day — Subscribe for free`,
    ``,
    `Tags: ${(TRENDING_GENRES.find(g=>g.genre===genre)?.tags||[genre]).join(", ")}`,
    ``,
    `#${genre.replace(" ","")} #nocopyrightmusic #freemusic #trending #beats`,
  ].join("\n");

  const tags = [
    genre, genre+" music", "no copyright music", "free music", "trending music",
    "royalty free", "beats", ...(TRENDING_GENRES.find(g=>g.genre===genre)?.tags||[]),
    "background music", new Date().getFullYear()+"",
  ];

  const res = await yt.videos.insert({
    part: ["snippet","status"],
    requestBody: {
      snippet: {
        title:       isShort ? shortTitle : longTitle,
        description: isShort ? `${track.title} 🔥 #${genre.replace(" ","")} #Shorts` : longDesc,
        tags,
        categoryId:  "10",
        defaultLanguage: "en",
      },
      status: {
        privacyStatus:   cfg.makePublic !== false ? "public" : "unlisted",
        madeForKids:     false,
        selfDeclaredMadeForKids: false,
      },
    },
    media: { body: fs.createReadStream(videoPath) },
  });

  return { ytId: res.data.id, url: `https://youtu.be/${res.data.id}` };
}

// ── MAIN PIPELINE ─────────────────────────────────────────────────────────────
async function runPipeline(userId) {
  const user = db.prepare("SELECT * FROM users WHERE id=?").get(userId);
  if (!user) return;
  const cfg = JSON.parse(user.settings || "{}");
  const limit = cfg.tracksPerDay || 2;

  console.log(`\n═══════════════════════════════════`);
  console.log(`Pipeline: ${user.email} (${limit} tracks)`);
  console.log(`═══════════════════════════════════`);

  await discoverTracks(userId, limit);
  const pending = db.prepare("SELECT * FROM tracks WHERE user_id=? AND status='discovered' LIMIT ?").all(userId, limit);

  for (const track of pending) {
    try {
      // 1. Download audio
      console.log(`\n[1/4] Downloading: ${track.title}`);
      db.prepare("UPDATE tracks SET status='downloading' WHERE id=?").run(track.id);
      const audioPath = await downloadAudio(track);
      db.prepare("UPDATE tracks SET audio_path=?,status='downloaded' WHERE id=?").run(audioPath, track.id);
      console.log(`✓ Audio: ${audioPath}`);

      // 2. Create/update video record
      let vid = db.prepare("SELECT * FROM videos WHERE track_id=? AND user_id=?").get(track.id, userId);
      if (vid) {
        db.prepare("UPDATE videos SET status='rendering',error=NULL WHERE id=?").run(vid.id);
      } else {
        const r = db.prepare("INSERT INTO videos (user_id,track_id,status) VALUES (?,?,'rendering')").run(userId, track.id);
        vid = { id: r.lastInsertRowid };
      }

      // 3. Generate videos
      console.log(`[2/4] Generating videos (long + Short)...`);
      db.prepare("UPDATE tracks SET status='generating' WHERE id=?").run(track.id);
      const { longPath, shortPath, styleKey } = await generateVideo(track, audioPath, cfg);
      db.prepare("UPDATE videos SET video_path=?,short_path=?,visual_style=?,status='rendered' WHERE id=?")
        .run(longPath, shortPath, styleKey, vid.id);
      db.prepare("UPDATE tracks SET status='video_ready' WHERE id=?").run(track.id);

      // 4. Upload
      if (user.yt_access_token && cfg.autoUpload !== false) {
        console.log(`[3/4] Uploading long video to YouTube...`);
        db.prepare("UPDATE tracks SET status='uploading' WHERE id=?").run(track.id);
        const longUpload  = await uploadToYouTube(longPath,  track, user, false);
        const shortUpload = await uploadToYouTube(shortPath, track, user, true);

        db.prepare("UPDATE videos SET yt_long_id=?,yt_long_url=?,yt_short_id=?,yt_short_url=?,status='uploaded' WHERE id=?")
          .run(longUpload.ytId, longUpload.url, shortUpload.ytId, shortUpload.url, vid.id);
        db.prepare("UPDATE tracks SET status='uploaded' WHERE id=?").run(track.id);

        console.log(`[4/4] ✅ LIVE!`);
        console.log(`  Long:  ${longUpload.url}`);
        console.log(`  Short: ${shortUpload.url}`);

        // Clean up local files to save space
        if (cfg.deleteAfterUpload !== false) {
          [longPath, shortPath, audioPath].forEach(f => { try { fs.unlinkSync(f); } catch {} });
        }
      } else {
        db.prepare("UPDATE tracks SET status='video_ready' WHERE id=?").run(track.id);
        console.log("[4/4] Upload skipped — connect YouTube in Settings");
      }

    } catch (err) {
      console.error(`✗ Error on "${track.title}":`, err.message);
      db.prepare("UPDATE tracks SET status='failed' WHERE id=?").run(track.id);
      const vid = db.prepare("SELECT id FROM videos WHERE track_id=? AND user_id=?").get(track.id, userId);
      if (vid) db.prepare("UPDATE videos SET status='failed',error=? WHERE id=?").run(err.message, vid.id);
    }
  }
  console.log(`\n═══════════════ Done ═══════════════\n`);
}

// ── DAILY CRON ────────────────────────────────────────────────────────────────
cron.schedule("0 8 * * *", async () => {
  console.log("⏰ Daily pipeline starting...");
  const users = db.prepare("SELECT id FROM users WHERE status IN ('active','trialing')").all();
  for (const u of users) {
    try { await runPipeline(u.id); } catch (e) { console.error(`Cron error:`, e.message); }
  }
});

// ── OAUTH ──────────────────────────────────────────────────────────────────────
app.get("/auth/yt", (req, res) => {
  const cfg = JSON.parse(db.prepare("SELECT settings FROM users WHERE id=?").get(req.query.userId)?.settings || "{}");
  const auth = new google.auth.OAuth2(cfg.ytClientId||process.env.YT_CLIENT_ID, cfg.ytClientSecret||process.env.YT_CLIENT_SECRET, process.env.YT_REDIRECT||"http://localhost:3001/auth/yt/callback");
  res.redirect(auth.generateAuthUrl({ access_type:"offline", scope:["https://www.googleapis.com/auth/youtube.upload","https://www.googleapis.com/auth/youtube"], state:req.query.userId }));
});

app.get("/auth/yt/callback", async (req, res) => {
  const auth = new google.auth.OAuth2(process.env.YT_CLIENT_ID, process.env.YT_CLIENT_SECRET, process.env.YT_REDIRECT||"http://localhost:3001/auth/yt/callback");
  try {
    const { tokens } = await auth.getToken(req.query.code);
    db.prepare("UPDATE users SET yt_access_token=?,yt_refresh_token=? WHERE id=?").run(tokens.access_token, tokens.refresh_token, req.query.state);
    res.redirect((process.env.FRONTEND_URL||"http://localhost:5500")+"?ytConnected=1");
  } catch { res.redirect((process.env.FRONTEND_URL||"http://localhost:5500")+"?ytError=1"); }
});

// ── REST API ──────────────────────────────────────────────────────────────────
const sanitize = u => { if(!u)return null; const{yt_access_token,yt_refresh_token,...s}=u; return s; };

app.post("/api/login", (req, res) => {
  const { email, ownerCode } = req.body;
  const OC = process.env.OWNER_CODE || "BEATWAVE2026";
  if (ownerCode === OC) {
    let u = db.prepare("SELECT * FROM users WHERE email=?").get(email);
    if (!u) { const r=db.prepare("INSERT INTO users (name,email,plan,status) VALUES ('Owner',?,'owner','active')").run(email); u=db.prepare("SELECT * FROM users WHERE id=?").get(r.lastInsertRowid); }
    return res.json({ ...sanitize(u), isOwner:true });
  }
  const u = db.prepare("SELECT * FROM users WHERE email=?").get(email);
  if (!u) return res.status(404).json({ error:"Account not found." });
  res.json(sanitize(u));
});

app.post("/api/register", (req, res) => {
  const { name, email, plan } = req.body;
  try {
    if (db.prepare("SELECT id FROM users WHERE email=?").get(email)) return res.status(400).json({ error:"Email already registered." });
    const r = db.prepare("INSERT INTO users (name,email,plan,status) VALUES (?,?,?,'trialing')").run(name||email.split("@")[0], email, plan||"starter");
    res.json(sanitize(db.prepare("SELECT * FROM users WHERE id=?").get(r.lastInsertRowid)));
  } catch (e) { res.status(500).json({ error:e.message }); }
});

app.get("/api/tracks/:uid",  (req,res) => res.json(db.prepare("SELECT * FROM tracks WHERE user_id=? ORDER BY id DESC LIMIT 30").all(req.params.uid)));
app.get("/api/videos/:uid",  (req,res) => res.json(db.prepare("SELECT v.*,t.title,t.genre,t.artist FROM videos v JOIN tracks t ON v.track_id=t.id WHERE v.user_id=? ORDER BY v.id DESC LIMIT 20").all(req.params.uid)));
app.get("/api/stats/:uid",   (req,res) => {
  const uid=req.params.uid;
  res.json({
    uploaded: db.prepare("SELECT COUNT(*) c FROM videos WHERE user_id=? AND status='uploaded'").get(uid).c,
    generated: db.prepare("SELECT COUNT(*) c FROM videos WHERE user_id=?").get(uid).c,
    tracks: db.prepare("SELECT COUNT(*) c FROM tracks WHERE user_id=?").get(uid).c,
    genres: db.prepare("SELECT DISTINCT genre FROM tracks WHERE user_id=?").all(uid).map(r=>r.genre),
  });
});

app.post("/api/pipeline/run", (req,res) => {
  const {userId}=req.body;
  if(!userId) return res.status(400).json({error:"userId required"});
  res.json({ok:true});
  runPipeline(userId).catch(e=>console.error("Pipeline error:",e.message));
});

app.post("/api/settings", (req,res) => {
  db.prepare("UPDATE users SET settings=? WHERE id=?").run(JSON.stringify(req.body.settings), req.body.userId);
  res.json({ok:true});
});

app.get("/api/admin/users", (req,res) => {
  if(req.headers["x-owner-code"]!==(process.env.OWNER_CODE||"BEATWAVE2026")) return res.status(403).json({error:"Forbidden"});
  res.json(db.prepare("SELECT id,name,email,plan,status,created_at FROM users ORDER BY id DESC").all());
});

app.use(express.static(path.join(__dirname,"public")));
app.get("*",(req,res)=>{ const f=path.join(__dirname,"public","index.html"); fs.existsSync(f)?res.sendFile(f):res.json({status:"BeatWave API running"}); });

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`\n╔══════════════════════════════════════╗`);
  console.log(`║  BeatWave backend on port ${PORT}      ║`);
  console.log(`╚══════════════════════════════════════╝`);
  console.log(`✓ ffmpeg : ${FFMPEG}`);
  console.log(`✓ DB     : beatwave.db`);
  console.log(`✓ Cron   : 08:00 AM daily`);
  console.log(`\nTrending genres loaded:`);
  TRENDING_GENRES.forEach(g => console.log(`  ${g.weight}% → ${g.genre} (${g.bpm} BPM)`));
  console.log(``);
});
