#!/usr/bin/env node
/**
 * Convert Dota 2 emoticon sprite sheets (horizontal frame strips) to
 * GIF and/or Telegram animated custom emoji (VP9 WEBM 100×100).
 *
 * Telegram emoji requirements (https://core.telegram.org/stickers/webm-vp9-encoding):
 *   - WEBM, VP9, no audio, alpha supported
 *   - exactly 100×100
 *   - ≤ 3 seconds, ≤ 30 FPS, ≤ 256 KB
 *
 * Usage:
 *   node convert-emoticons.js
 *   node convert-emoticons.js --format webm --input emoticons --output out
 *   node convert-emoticons.js --only aaaah,blush --format both
 *   node convert-emoticons.js --file emoticons/aaaah_png.png --format gif
 */

import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import gifenc from "gifenc";

const { GIFEncoder, quantize, applyPalette } = gifenc;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEFAULTS = {
  input: path.join(__dirname, "emoticons"),
  output: path.join(__dirname, "out"),
  format: null, // gif | webm | both — auto: webm if ffmpeg, else gif
  fps: 10,
  size: 100,
  maxDuration: 3,
  maxBytes: 256 * 1024,
  frameSize: null, // auto: square frames = sheet height
  recursive: true,
  nearest: true,
  concurrency: 4,
};

function printHelp() {
  console.log(`Convert Dota emoticon sheets → GIF / Telegram WEBM emoji

Usage:
  node convert-emoticons.js [options]

Options:
  --input <dir>         Source folder (default: ./emoticons)
  --output <dir>        Output folder (default: ./out)
  --file <path>         Convert a single PNG sheet
  --only <a,b,c>        Only files whose basename contains one of these
  --format <fmt>        gif | webm | both (default: webm if ffmpeg, else gif)
  --fps <n>             Base FPS (default: 10). Raised if needed to fit --max-duration
  --size <n>            Output size in px (default: 100 for Telegram emoji; use 512 for stickers)
  --max-duration <s>    Max animation length in seconds (default: 3)
  --frame-size <n>      Force square frame size (default: sheet height)
  --frame-width <n>     Force frame width (for non-square frames)
  --frame-height <n>    Force frame height (default: sheet height)
  --no-recursive        Don't scan subfolders
  --linear              Bilinear scale instead of nearest-neighbor
  --concurrency <n>     Parallel conversions (default: 4)
  --dry-run             Detect frames only, don't write output
  --help                Show this help

Notes:
  - Most Dota sheets are horizontal strips of square frames (H×H).
  - GIF works for preview / as a Telegram GIF. Custom emoji packs need WEBM.
  - WEBM encoding requires ffmpeg with libvpx-vp9 on PATH.
`);
}

function parseArgs(argv) {
  const opts = { ...DEFAULTS, file: null, only: null, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v == null) throw new Error(`Missing value for ${a}`);
      return v;
    };
    switch (a) {
      case "--help":
      case "-h":
        printHelp();
        process.exit(0);
      case "--input":
        opts.input = path.resolve(next());
        break;
      case "--output":
        opts.output = path.resolve(next());
        break;
      case "--file":
        opts.file = path.resolve(next());
        break;
      case "--only":
        opts.only = next()
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean);
        break;
      case "--format": {
        opts.format = next().toLowerCase();
        if (!["gif", "webm", "both"].includes(opts.format)) {
          throw new Error("--format must be gif | webm | both");
        }
        break;
      }
      case "--fps":
        opts.fps = Number(next());
        break;
      case "--size":
        opts.size = Number(next());
        break;
      case "--max-duration":
        opts.maxDuration = Number(next());
        break;
      case "--frame-size":
        opts.frameSize = Number(next());
        break;
      case "--frame-width":
        opts.frameWidth = Number(next());
        break;
      case "--frame-height":
        opts.frameHeight = Number(next());
        break;
      case "--no-recursive":
        opts.recursive = false;
        break;
      case "--linear":
        opts.nearest = false;
        break;
      case "--concurrency":
        opts.concurrency = Math.max(1, Number(next()));
        break;
      case "--dry-run":
        opts.dryRun = true;
        break;
      default:
        throw new Error(`Unknown argument: ${a}`);
    }
  }
  return opts;
}

async function pathExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function walkPngs(dir, recursive) {
  const out = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (recursive) out.push(...(await walkPngs(full, true)));
    } else if (e.isFile() && e.name.toLowerCase().endsWith(".png")) {
      out.push(full);
    }
  }
  return out;
}

function detectLayout(width, height, opts) {
  const frameH = opts.frameHeight || opts.frameSize || height;
  let frameW = opts.frameWidth || opts.frameSize || null;

  if (!frameW) {
    if (width % height === 0) {
      // Standard Dota strip: square frames
      frameW = height;
    } else {
      // Pick the divisor of width closest to height (non-square / padded sheets)
      frameW = bestDivisor(width, height);
    }
  }

  if (frameW <= 0 || frameH <= 0) {
    throw new Error(`Invalid frame size ${frameW}×${frameH}`);
  }

  const count = Math.floor(width / frameW);
  if (count < 1) {
    throw new Error(`Sheet ${width}×${height} is smaller than frame ${frameW}×${frameH}`);
  }

  const leftover = width - count * frameW;
  return { frameW, frameH, count, leftover };
}

function bestDivisor(width, target) {
  let best = 1;
  let bestDist = Infinity;
  for (let d = 1; d <= width; d++) {
    if (width % d !== 0) continue;
    const dist = Math.abs(d - target);
    if (dist < bestDist || (dist === bestDist && Math.abs(width / d - Math.round(width / target)) < Math.abs(width / best - Math.round(width / target)))) {
      best = d;
      bestDist = dist;
    }
  }
  return best;
}

function effectiveFps(frameCount, baseFps, maxDuration) {
  const duration = frameCount / baseFps;
  if (duration <= maxDuration) return baseFps;
  // Speed up so the full loop fits into maxDuration
  const needed = frameCount / maxDuration;
  return Math.min(30, Math.max(baseFps, Math.ceil(needed * 1000) / 1000));
}

async function extractFrames(sheetPath, layout, size, nearest) {
  const img = sharp(sheetPath, { failOn: "none" });
  const { width, height } = await img.metadata();
  if (!width || !height) throw new Error("Could not read image metadata");

  const scale = nearest ? "nearest" : "lanczos3";
  const frames = [];

  for (let i = 0; i < layout.count; i++) {
    const left = i * layout.frameW;
    const top = 0;
    const extractH = Math.min(layout.frameH, height);
    const extractW = Math.min(layout.frameW, width - left);

    const frame = await sharp(sheetPath, { failOn: "none" })
      .extract({ left, top, width: extractW, height: extractH })
      .resize(size, size, {
        fit: "fill",
        kernel: scale,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    frames.push(frame);
  }

  return frames;
}

function encodeGif(frames, fps) {
  const { width, height } = frames[0].info;
  const delay = Math.max(1, Math.round(1000 / fps));
  const gif = GIFEncoder();

  // Shared palette across frames for smaller files + less flicker
  const sample = [];
  const step = Math.max(1, Math.floor(frames.length / 8));
  for (let i = 0; i < frames.length; i += step) {
    sample.push(...frames[i].data);
  }
  const palette = quantize(new Uint8Array(sample), 256, { format: "rgba4444" });

  for (const frame of frames) {
    const index = applyPalette(frame.data, palette, "rgba4444");
    gif.writeFrame(index, width, height, {
      palette,
      delay,
      transparent: true,
      dispose: 2,
    });
  }

  gif.finish();
  return Buffer.from(gif.bytes());
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: opts.stdio ?? ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      ...opts,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => (stdout += d));
    child.stderr?.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${cmd} exited ${code}\n${stderr || stdout}`));
    });
  });
}

let ffmpegPathCache;
async function resolveFfmpeg() {
  if (ffmpegPathCache !== undefined) return ffmpegPathCache;

  const candidates = ["ffmpeg", "ffmpeg.exe"];
  for (const c of candidates) {
    try {
      await run(c, ["-version"]);
      const { stdout } = await run(c, ["-version"]);
      if (!/ffmpeg version/i.test(stdout)) continue;
      if (!/libvpx|vp9/i.test(stdout) && !(await hasVp9(c))) continue;
      ffmpegPathCache = c;
      return c;
    } catch {
      // try next
    }
  }

  const extras = [
    process.env.FFMPEG_PATH,
    "C:\\ffmpeg\\bin\\ffmpeg.exe",
    path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WinGet", "Links", "ffmpeg.exe"),
  ].filter(Boolean);

  for (const p of extras) {
    try {
      await run(p, ["-version"]);
      ffmpegPathCache = p;
      return p;
    } catch {
      // continue
    }
  }

  ffmpegPathCache = null;
  return null;
}

async function hasVp9(ffmpeg) {
  try {
    const { stdout, stderr } = await run(ffmpeg, ["-hide_banner", "-encoders"]);
    return /libvpx-vp9/.test(stdout + stderr);
  } catch {
    return false;
  }
}

async function encodeWebm(frames, fps, outPath, maxBytes) {
  const ffmpeg = await resolveFfmpeg();
  if (!ffmpeg) {
    throw new Error(
      "ffmpeg with libvpx-vp9 not found. Install ffmpeg and put it on PATH, or set FFMPEG_PATH."
    );
  }

  const tmpDir = await fs.mkdtemp(path.join(path.dirname(outPath), ".tmp-frames-"));
  try {
    const { width, height } = frames[0].info;
    for (let i = 0; i < frames.length; i++) {
      const name = `frame_${String(i).padStart(4, "0")}.png`;
      await sharp(frames[i].data, {
        raw: { width, height, channels: 4 },
      })
        .png()
        .toFile(path.join(tmpDir, name));
    }

    const crfLevels = [35, 40, 45, 50, 55, 60];
    let lastErr = null;

    for (const crf of crfLevels) {
      const args = [
        "-y",
        "-framerate",
        String(fps),
        "-i",
        path.join(tmpDir, "frame_%04d.png"),
        "-c:v",
        "libvpx-vp9",
        "-pix_fmt",
        "yuva420p",
        "-auto-alt-ref",
        "0",
        "-b:v",
        "0",
        "-crf",
        String(crf),
        "-an",
        "-row-mt",
        "1",
        outPath,
      ];

      try {
        await run(ffmpeg, args);
        const st = await fs.stat(outPath);
        if (st.size <= maxBytes) return st.size;
        lastErr = new Error(`WEBM ${st.size} bytes exceeds ${maxBytes} (crf=${crf})`);
      } catch (e) {
        lastErr = e;
      }
    }

    throw lastErr || new Error("Failed to encode WEBM under size limit");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

function outBaseName(sheetPath) {
  // aaaah_png.png → aaaah ; foo.png → foo
  let base = path.basename(sheetPath, path.extname(sheetPath));
  base = base.replace(/_png$/i, "").replace(/_psd$/i, "");
  return base;
}

async function convertOne(sheetPath, opts, rootInput) {
  const meta = await sharp(sheetPath, { failOn: "none" }).metadata();
  const width = meta.width;
  const height = meta.height;
  if (!width || !height) throw new Error("empty image");

  const layout = detectLayout(width, height, opts);
  const fps = effectiveFps(layout.count, opts.fps, opts.maxDuration);
  const rel = path.relative(rootInput, sheetPath);
  const relDir = path.dirname(rel);
  const base = outBaseName(sheetPath);
  const destDir =
    relDir && relDir !== "." ? path.join(opts.output, relDir) : opts.output;

  const info = {
    file: rel || path.basename(sheetPath),
    sheet: `${width}x${height}`,
    frame: `${layout.frameW}x${layout.frameH}`,
    frames: layout.count,
    leftover: layout.leftover,
    fps,
  };

  if (opts.dryRun) return { ...info, outputs: [] };

  await fs.mkdir(destDir, { recursive: true });
  const outputs = [];
  const frames = await extractFrames(sheetPath, layout, opts.size, opts.nearest);

  if (opts.format === "gif" || opts.format === "both") {
    const gifPath = path.join(destDir, `${base}.gif`);
    const buf = encodeGif(frames, fps);
    await fs.writeFile(gifPath, buf);
    outputs.push({ path: gifPath, bytes: buf.length });
  }

  if (opts.format === "webm" || opts.format === "both") {
    const webmPath = path.join(destDir, `${base}.webm`);
    const bytes = await encodeWebm(frames, fps, webmPath, opts.maxBytes);
    outputs.push({ path: webmPath, bytes });
  }

  return { ...info, outputs };
}

async function mapPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  let files;
  let rootInput = opts.input;
  if (opts.file) {
    files = [opts.file];
    rootInput = path.dirname(opts.file);
  } else {
    if (!(await pathExists(opts.input))) {
      throw new Error(`Input not found: ${opts.input}`);
    }
    files = await walkPngs(opts.input, opts.recursive);
  }

  if (opts.only?.length) {
    files = files.filter((f) => {
      const name = path.basename(f).toLowerCase();
      return opts.only.some((q) => name.includes(q));
    });
  }

  if (!files.length) {
    console.error("No PNG sheets found.");
    process.exit(1);
  }

  if (!opts.format) {
    const ff = opts.dryRun ? null : await resolveFfmpeg();
    opts.format = ff ? "webm" : "gif";
    if (!ff && !opts.dryRun) {
      consoleLog(
        "ffmpeg not found — writing GIF. For Telegram custom emoji install ffmpeg and use --format webm."
      );
    }
  }

  if ((opts.format === "webm" || opts.format === "both") && !opts.dryRun) {
    const ff = await resolveFfmpeg();
    if (!ff) {
      console.error(
        "ffmpeg (libvpx-vp9) is required for WEBM.\n" +
          "  Install: https://ffmpeg.org/download.html\n" +
          "  Or run with --format gif for GIF-only output.\n" +
          "  Optional: set FFMPEG_PATH to your ffmpeg executable."
      );
      process.exit(1);
    }
    consoleLog(`Using ffmpeg: ${ff}`);
  }

  if (!opts.dryRun) await fs.mkdir(opts.output, { recursive: true });

  consoleLog(`Converting ${files.length} sheet(s) → ${opts.format}` + (opts.dryRun ? " (dry-run)" : ""));

  let ok = 0;
  let fail = 0;

  await mapPool(files, opts.concurrency, async (file) => {
    try {
      const result = await convertOne(file, opts, rootInput);
      ok++;
      const outInfo = result.outputs
        .map((o) => `${path.basename(o.path)} ${(o.bytes / 1024).toFixed(1)}KB`)
        .join(", ");
      consoleLog(
        `✓ ${result.file}  ${result.sheet} → ${result.frames}×${result.frame} @ ${result.fps}fps` +
          (result.leftover ? ` (leftover ${result.leftover}px)` : "") +
          (outInfo ? `  [${outInfo}]` : "")
      );
    } catch (e) {
      fail++;
      console.error(`✗ ${path.relative(rootInput, file)}: ${e.message}`);
    }
  });

  consoleLog(`Done. ok=${ok} fail=${fail}`);
  if (fail) process.exitCode = 1;
}

function consoleLog(...args) {
  console.log(...args);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
