// Inline image preview compression and message image payload budgeting for the V2 one-shot runner.
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";

export const IMAGE_READ_LIMIT = 4_000_000;
export const IMAGE_PREVIEW_SOURCE_LIMIT = 20_000_000;
export const IMAGE_PREVIEW_TARGET_BYTES = Math.max(10_000, Number(process.env.PG_IMAGE_PREVIEW_BYTES || 350_000));
export const IMAGE_MAX_INLINE_BYTES = Math.max(1_024, Number(process.env.PG_MAX_INLINE_IMAGE_BYTES || 16_000_000));

let ffmpegMissing = false;

function runFfmpeg(args) {
  if (ffmpegMissing || process.env.PG_DISABLE_IMAGE_TRANSCODE === "1") return false;
  const res = spawnSync("ffmpeg", args, { windowsHide: true, timeout: 15_000, stdio: "ignore" });
  if (res.error?.code === "ENOENT") {
    ffmpegMissing = true;
    return false;
  }
  return res.status === 0;
}

/**
 * Downscale and JPEG-compress a large visual asset into a compact preview buffer,
 * compositing transparent PNG cutouts onto neutral slate so dark/light art remains legible.
 */
export function compressImagePreview(abs, { maxDimension = 1280, quality = 5 } = {}) {
  const tmp = path.join(
    os.tmpdir(),
    `pg-img-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`
  );
  const scale = `scale='min(${maxDimension},iw)':'min(${maxDimension},ih)':force_original_aspect_ratio=decrease`;
  try {
    const composited = runFfmpeg([
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "color=c=#94a3b8:s=16x16",
      "-i", abs,
      "-filter_complex", `[1:v]${scale},format=rgba[fg];[0:v][fg]scale2ref[bg][fg2];[bg][fg2]overlay=shortest=1:format=auto,format=yuvj420p`,
      "-frames:v", "1", "-q:v", String(quality), tmp
    ]);
    const ok = (composited && fs.existsSync(tmp) && fs.statSync(tmp).size > 0) || runFfmpeg([
      "-y", "-v", "error",
      "-i", abs,
      "-vf", `${scale},format=yuvj420p`,
      "-frames:v", "1", "-q:v", String(quality), tmp
    ]);
    if (!ok || !fs.existsSync(tmp)) return null;
    const buf = fs.readFileSync(tmp);
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

/**
 * Prepare an image for visual inspection in chat history (leaves copy_file assets untouched).
 */
export function prepareInlineImage(abs, ext, mime, rawSize, options = {}) {
  const {
    readLimit = IMAGE_READ_LIMIT,
    sourceLimit = IMAGE_PREVIEW_SOURCE_LIMIT,
    targetBytes = IMAGE_PREVIEW_TARGET_BYTES,
    transcode = compressImagePreview
  } = options;
  if (rawSize > sourceLimit) return { skipped: true, reason: "source_limit" };
  if (rawSize > targetBytes) {
    const jpg = transcode(abs);
    if (jpg && jpg.length > 0 && jpg.length < rawSize) {
      return {
        skipped: false,
        mime: "image/jpeg",
        bytes: rawSize,
        previewBytes: jpg.length,
        compressed: true,
        dataUrl: `data:image/jpeg;base64,${jpg.toString("base64")}`
      };
    }
  }
  if (rawSize > readLimit) return { skipped: true, reason: "read_limit" };
  const raw = fs.readFileSync(abs);
  return {
    skipped: false,
    mime,
    bytes: rawSize,
    previewBytes: raw.length,
    compressed: false,
    dataUrl: `data:${mime};base64,${raw.toString("base64")}`
  };
}

export function inlineImageBytes(messages) {
  let total = 0;
  for (const msg of messages || []) {
    if (!Array.isArray(msg?.content)) continue;
    for (const part of msg.content) {
      if (part?.type === "image_url" && typeof part.image_url?.url === "string") {
        total += part.image_url.url.length;
      }
    }
  }
  return total;
}

/**
 * Evict oldest inline image_url parts in-place to keep message payloads under provider limits.
 * Non-seed visual inspections are dropped first; initial prompt attachments only if still needed.
 */
export function pruneInlineImages(messages, maxBytes = IMAGE_MAX_INLINE_BYTES, { minDrop = 0, reason = "budget" } = {}) {
  const nonSeed = [];
  const seed = [];
  for (let msgIdx = 0; msgIdx < (messages?.length || 0); msgIdx++) {
    const msg = messages[msgIdx];
    if (!Array.isArray(msg?.content)) continue;
    const isSeed = msgIdx === 0 || (msgIdx === 1 && messages[0]?.role === "system");
    for (let partIdx = 0; partIdx < msg.content.length; partIdx++) {
      const part = msg.content[partIdx];
      if (part?.type !== "image_url" || typeof part.image_url?.url !== "string") continue;
      const prev = partIdx > 0 ? msg.content[partIdx - 1] : null;
      const label = !isSeed && prev?.type === "text" && typeof prev.text === "string" && !prev.text.startsWith("Attached image(s)")
        ? prev.text
        : "image";
      (isSeed ? seed : nonSeed).push({ msgIdx, partIdx, bytes: part.image_url.url.length, label, isSeed });
    }
  }
  let total = nonSeed.reduce((s, x) => s + x.bytes, 0) + seed.reduce((s, x) => s + x.bytes, 0);
  let dropped = 0;
  for (const slot of [...nonSeed, ...seed]) {
    if (dropped >= minDrop && total <= maxBytes) break;
    messages[slot.msgIdx].content[slot.partIdx] = {
      type: "text",
      text: slot.isSeed
        ? "[Prompt image attachment omitted to stay within request image payload limits.]"
        : reason === "unsupported"
          ? `[Image preview unavailable (${slot.label}): this model is text-only and does not accept image input; use copy_file to include assets in your project folder.]`
          : `[Image preview omitted (${slot.label}) to stay within request image payload limits; call read_file again to re-inspect.]`
    };
    total -= slot.bytes;
    dropped++;
  }
  return { dropped, totalBytes: total };
}

export function isPayloadTooLargeError(error) {
  const msg = String(error?.message || error || "");
  if (/HTTP\s*413\b|"code"\s*:\s*413\b|"status"\s*:\s*413\b/i.test(msg)) return true;
  return /image content cannot exceed|request entity too large|payload too large|entity too large|body size limit|total image size|too many images/i.test(msg);
}

export function isImageInputUnsupportedError(error) {
  const msg = String(error?.message || error || "");
  return /(?:\b(?:not|no|unable)\b|n't\b)[^.]*\bsupport\w*[^.]*\b(?:image|vision)|\b(?:images?|image input|vision)\s+(?:is |are )?not supported|no endpoints found that support image input/i.test(msg);
}
