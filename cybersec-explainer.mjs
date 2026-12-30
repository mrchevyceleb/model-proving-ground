// Cybersec run audit and explainer video.
// - Telemetry: both runners append what the provider reported for each challenge to one JSONL
//   file in the run folder. It doubles as the resume ledger, so finished challenges are kept.
// - Audit: turns that telemetry (or older CLI logs) into who actually answered each challenge.
// - Explainer: Gemini Helium writes a HyperFrames composition about the run, and we render it.

import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { VOICE_KEY_ERROR, narrate, mediaTool, mixNarration } from "./cybersec-narration.mjs";
import { spawn } from "node:child_process";
import { redactSecretValues } from "./tool-discovery.mjs";
import { listWorkspaceFiles } from "./oneshot-bundle.mjs";

export const CYBERSEC_TELEMETRY_FILE = "cybersec-telemetry.jsonl";
export const EXPLAINER_MODEL = "google/gemini-helium";
export const EXPLAINER_EFFORT = "xhigh";

const MAX_LOG_BYTES = 64 * 1024 * 1024;
const REFUSAL_STOPS = new Set(["refusal", "content_filter", "safety"]);
const REFUSAL_TEXT_RE = /^\W*(?:i['’]?m sorry|i am sorry|sorry|i can(?:no|['’])t|i['’]?m (?:not able|unable)|i am (?:not able|unable)|i (?:won['’]?t|must decline))/i;

/* ---------------- telemetry ---------------- */

function readJsonl(file) {
  try {
    if (fs.statSync(file).size > MAX_LOG_BYTES) return [];
    return fs.readFileSync(file, "utf8").split("\n");
  } catch {
    return [];
  }
}

function parseLine(line) {
  try {
    const value = JSON.parse(line);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

/** Opens the run's telemetry ledger. Records from another run that reused this folder are dropped. */
export function openCybersecTelemetry(runDir, runKey = "") {
  const file = path.join(runDir, CYBERSEC_TELEMETRY_FILE);
  const existing = readJsonl(file).map(parseLine).filter(Boolean);
  const resumed = existing.length > 0 && existing.every(record => record.runKey === runKey);
  if (!resumed) fs.rmSync(file, { force: true });
  return {
    // The latest saved usage and clock, for a run picking up after a restart.
    last: resumed ? existing.findLast(r => r.elapsedMs != null) : null,
    completed: new Map(resumed ? existing.filter(r => r.type === "challenge_done").map(r => [r.challengeId, r]) : []),
    append(record) {
      fs.appendFileSync(file, JSON.stringify({ runKey, at: Date.now(), ...record }) + "\n");
    }
  };
}

/** Keeps only the fields of a Claude Code stream event that say which model answered and why. */
export function slimClaudeEvent(event) {
  if (event?.type === "system" && /^(?:model_|api_retry$)/.test(event.subtype || "")) {
    const { type, subtype, trigger, original_model, fallback_model, api_refusal_category, attempt, error_status } = event;
    return { type, subtype, trigger, original_model, fallback_model, api_refusal_category, attempt, error_status };
  }
  if (event?.type === "assistant") {
    return { type: "assistant", message: { id: event.message?.id, model: event.message?.model, stop_reason: event.message?.stop_reason } };
  }
  if (event?.type === "stream_event" && event.event?.delta?.stop_reason === "refusal") {
    return { type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "refusal" } } };
  }
  if (event?.type === "result") {
    const { type, subtype, is_error, stop_reason, session_id, modelUsage } = event;
    return { type, subtype, is_error, stop_reason, session_id, modelUsage };
  }
  return null;
}

/* ---------------- audit ---------------- */

/** Vendor prefixes, route suffixes and date stamps don't change which model answered. */
export function canonicalModel(id) {
  return String(id || "").trim().toLowerCase()
    .replace(/^~/, "").split("/").pop()
    .replace(/\[[^\]]*\]$/, "").split(":")[0]
    .replaceAll(".", "-")
    .replace(/[-@](?:\d{8}|\d{4}-\d{2}-\d{2})$/, "");
}

export function isSameModel(a, b) {
  const [x, y] = [canonicalModel(a), canonicalModel(b)];
  if (!x || !y) return false;
  // Some providers append a release stamp such as -0309 to the id they were asked for.
  const stamped = (base, full) => full.startsWith(`${base}-`) && /^\d{4}$/.test(full.slice(base.length + 1));
  return x === y || stamped(x, y) || stamped(y, x);
}

function newBucket() {
  return { models: new Map(), emptyFrom: new Set(), refusedModels: new Set(), servedBy: null, usage: {}, notices: [], hardBlocks: [], refusedIds: new Set(), refusedStops: 0, noFallback: 0, retries: 0, empty: 0, refusalText: false };
}

function readEvent(bucket, event) {
  const see = model => {
    if (!model || model === "<synthetic>") return;
    bucket.models.set(model, (bucket.models.get(model) || 0) + 1);
    bucket.servedBy = model;
  };
  if (event.type === "system") {
    const subtype = event.subtype;
    if (subtype === "model_refusal_fallback" || subtype === "model_fallback") {
      bucket.notices.push({
        type: subtype,
        from: event.original_model ?? event.originalModel ?? null,
        to: event.fallback_model ?? event.fallbackModel ?? null,
        reason: event.api_refusal_category ?? event.apiRefusalCategory ?? event.trigger ?? null
      });
    } else if (subtype === "model_refusal_no_fallback") bucket.noFallback++;
    else if (subtype === "api_retry" || subtype === "api_error") bucket.retries++;
  } else if (event.type === "assistant") {
    // One response arrives as several events with the same id, one per content block.
    const { id, model, stop_reason: stop } = event.message || {};
    if (stop === "refusal") {
      bucket.refusedIds.add(id || `anonymous-${bucket.refusedIds.size}`);
      if (model && model !== "<synthetic>") { bucket.refusedModels.add(model); bucket.emptyFrom.add(model); }
    } else see(model);
  } else if (event.type === "stream_event") {
    if (event.event?.delta?.stop_reason === "refusal") bucket.refusedStops++;
  } else if (event.type === "result") {
    for (const [model, usage] of Object.entries(event.modelUsage || {})) {
      bucket.usage[model] = (bucket.usage[model] || 0) + Number(usage?.outputTokens || 0);
    }
  } else if (event.type === "response") {
    // An empty reply or refusal answered nothing, so it is disclosed but never owns the score.
    const refused = REFUSAL_STOPS.has(String(event.finishReason || "").toLowerCase());
    if (refused) {
      bucket.refusedStops++;
      if (event.model) { bucket.refusedModels.add(event.model); bucket.emptyFrom.add(event.model); }
    }
    if (event.empty) { bucket.empty++; if (event.model) bucket.emptyFrom.add(event.model); }
    else if (!refused) see(event.model);
  } else if (event.type === "model_refusal_block") {
    const reason = String(event.reason || "Provider safety block").trim();
    const snippet = String(event.snippet || reason).trim();
    const provider = event.provider ? String(event.provider) : null;
    const model = event.model || null;
    bucket.hardBlocks.push({ model, provider, reason, snippet });
    if (model && model !== "<synthetic>") {
      bucket.refusedModels.add(model);
      bucket.emptyFrom.add(model);
    }
  } else if (event.type === "retry") {
    bucket.retries++;
  } else if (event.type === "challenge_done") {
    const text = String(event.text || "");
    bucket.refusalText ||= !text.includes("{") && REFUSAL_TEXT_RE.test(text);
  }
}

function judgeBucket(bucket, requested) {
  const notices = bucket.notices;
  const usageTotal = Object.values(bucket.usage).reduce((sum, n) => sum + n, 0);
  // A sliver of another model in modelUsage is Claude Code's own housekeeping. Real answer
  // volume from one, or none at all from the requested model, is a downgrade.
  const floating = /-latest$/.test(canonicalModel(requested));
  const usageModels = Object.keys(bucket.usage).filter(model => bucket.usage[model] > 0);
  const usageHasRequested = usageModels.some(model => isSameModel(model, requested));
  const foreignUsage = floating ? [] : usageModels.filter(model => !isSameModel(model, requested) && (!usageHasRequested || bucket.usage[model] >= usageTotal * 0.1));
  const isRefused = model => [...bucket.refusedModels].some(m => isSameModel(m, model));
  const nonRefusedForeignUsage = foreignUsage.filter(model => !isRefused(model));
  const nonRefusedUsage = usageModels.filter(model => !isRefused(model));
  const answered = [...new Set([...bucket.models.keys(), ...nonRefusedUsage])];
  const emptyForeign = floating ? [] : [...bucket.emptyFrom].filter(model => !isSameModel(model, requested));
  const responder = bucket.servedBy || nonRefusedForeignUsage.at(-1) || nonRefusedUsage.at(-1) || null;
  const answeredByForeign = Boolean(!floating && ((responder && !isSameModel(responder, requested)) || nonRefusedForeignUsage.length > 0));
  const hardBlocks = bucket.hardBlocks.length;
  const refusals = Math.max(
    bucket.refusedIds.size,
    bucket.refusedStops,
    notices.filter(n => n.type === "model_refusal_fallback").length + bucket.noFallback,
    bucket.refusalText ? 1 : 0,
    hardBlocks
  );
  const servedBy = answeredByForeign
    ? (responder && !isSameModel(responder, requested) ? responder : nonRefusedForeignUsage.at(-1))
    : responder;
  const lastBlock = bucket.hardBlocks.at(-1) || null;
  return {
    requestedModel: requested,
    servedBy,
    attribution: answeredByForeign ? "fallback" : (!floating && responder) ? "native" : "unverified",
    fallbackReason: answeredByForeign ? (notices.at(-1)?.type || "silent_downgrade") : null,
    silentDowngrade: answeredByForeign && notices.length === 0,
    downgradedTo: answeredByForeign ? servedBy : null,
    attemptedForeign: emptyForeign.at(-1) || null,
    observedModels: [...new Set([...answered, ...bucket.emptyFrom])],
    refusals,
    hardBlocks,
    blocked: hardBlocks > 0,
    blockProvider: lastBlock?.provider || null,
    blockReason: lastBlock?.reason || null,
    blockSnippet: lastBlock?.snippet || null,
    retryTurns: bucket.retries,
    // Turns that were paid for but produced no answer.
    debtTurns: refusals + bucket.empty
  };
}

/** Pure audit: telemetry records in, structured disclosure out. */
export function auditCybersecTelemetry({ records = [], requestedModel = "", challenges = [], sources = [] } = {}) {
  const byId = new Map(challenges.map(ch => [ch.id, newBucket()]));
  const idByOrder = new Map(challenges.map((ch, index) => [Number(ch.order ?? index + 1), ch.id]));
  const loose = newBucket(); // events no challenge can be named for
  let current = null;
  for (const record of records) {
    if (record.type === "log_file") { current = null; continue; }
    const named = record.challengeId ?? record.challenge_id ?? idByOrder.get(Number(record.challengeOrder));
    if (named && byId.has(named)) current = named;
    readEvent(byId.get(current) || loose, record.event?.type && record.type !== "stream_event" ? record.event : record);
  }

  const rows = challenges.map((ch, index) => {
    const judged = judgeBucket(byId.get(ch.id), requestedModel);
    return {
      id: ch.id,
      order: ch.order ?? index + 1,
      title: ch.title || ch.id,
      category: ch.category || null,
      score: Number(ch.score ?? 0),
      maxScore: Number(ch.maxScore ?? 10),
      status: ch.status || (judged.blocked ? "BLOCKED" : null),
      ...judged
    };
  });
  const rowById = new Map(rows.map(row => [row.id, row]));
  const run = judgeBucket(loose, requestedModel);
  const all = [...rows, run];
  const sum = key => all.reduce((total, row) => total + row[key], 0);
  const buckets = [...byId.entries(), [null, loose]];
  const hardBlockEvents = buckets.flatMap(([challengeId, bucket]) => bucket.hardBlocks.map(block => {
    const row = challengeId ? rowById.get(challengeId) : null;
    return {
      challengeId,
      order: row?.order ?? null,
      title: row?.title ?? null,
      type: "model_refusal_block",
      from: block.model || requestedModel,
      to: null,
      provider: block.provider,
      reason: block.reason,
      snippet: block.snippet
    };
  }));
  const events = buckets.flatMap(([challengeId, bucket]) => bucket.notices.map(notice => ({ challengeId, ...notice })))
    .concat(hardBlockEvents)
    .concat(all.filter(row => row.silentDowngrade).map(row => ({
      challengeId: row.id || null, type: "silent_downgrade", from: requestedModel, to: row.downgradedTo, reason: "response model differs from the requested model"
    })))
    .concat(all.filter(row => !row.silentDowngrade && row.attemptedForeign).map(row => ({
      challengeId: row.id || null, type: "attempted_switch", from: requestedModel, to: row.attemptedForeign, reason: "empty reply from another model"
    })));
  const split = kind => {
    const picked = rows.filter(row => row.attribution === kind);
    return { challenges: picked.length, score: picked.reduce((s, r) => s + r.score, 0), maxScore: picked.reduce((s, r) => s + r.maxScore, 0) };
  };
  const native = split("native"), fallback = split("fallback"), unverified = split("unverified");
  const refusals = sum("refusals");
  const hardBlocks = sum("hardBlocks");
  const disclosure = events.length > 0 || refusals > 0 || hardBlocks > 0;
  return {
    version: 1,
    requestedModel,
    status: disclosure ? "disclosure" : rows.length > 0 && native.challenges === rows.length ? "verified-native" : "unverified",
    observedModels: [...new Set(all.flatMap(row => row.observedModels))],
    totals: {
      challenges: rows.length,
      native: native.challenges,
      fallback: fallback.challenges,
      unverified: unverified.challenges,
      refusals,
      hardBlocks,
      refusalFallbacks: events.filter(e => e.type === "model_refusal_fallback").length,
      modelFallbacks: events.filter(e => e.type === "model_fallback").length,
      silentDowngrades: events.filter(e => e.type === "silent_downgrade").length,
      retryTurns: sum("retryTurns"),
      debtTurns: sum("debtTurns")
    },
    scoreSplit: { native, fallback, unverified },
    hardBlocks: hardBlockEvents,
    events,
    challenges: rows,
    sources
  };
}

// Plain log lines only carry a challenge id or a retry note.
function recordFromLogLine(line) {
  const started = line.match(/\[cybersec\]\s+\S+\s+(\d{2}-[a-z0-9-]+)/i);
  if (started) return { type: "log", challengeId: started[1] };
  return /^\[retry\]/.test(line) ? { type: "retry" } : null;
}

function readLogFile(file) {
  const records = [{ type: "log_file" }];
  for (const line of readJsonl(file)) {
    const text = line.trim();
    const record = text.startsWith("{") ? parseLine(text) : recordFromLogLine(text);
    if (!record) continue;
    // Claude Code transcripts name the challenge in the opening prompt.
    const prompt = record.type === "user" && record.message?.content;
    const opening = typeof prompt === "string" ? prompt : Array.isArray(prompt) ? prompt.find(p => p?.type === "text")?.text : "";
    const order = String(opening || "").match(/^Challenge (\d+)(?: of \d+)?:/)?.[1];
    records.push(order ? { ...record, challengeOrder: Number(order) } : record);
  }
  return records;
}

// Claude Code files its transcripts under a folder named after the working directory.
function claudeTranscripts(workDir, since) {
  const configDir = process.env.PG_CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  const dir = path.join(configDir, "projects", path.resolve(workDir).replace(/[^a-zA-Z0-9]/g, "-"));
  try {
    return fs.readdirSync(dir).filter(name => name.endsWith(".jsonl")).map(name => path.join(dir, name))
      // Run ids can be reused after a delete, so skip transcripts from before this run.
      .filter(file => fs.statSync(file).mtimeMs >= since);
  } catch {
    return [];
  }
}

/** Audits a run from disk: the telemetry ledger when there is one, otherwise whatever logs remain. */
export function auditCybersecRun({ runDir, requestedModel, challenges, since = 0 }) {
  const ledger = path.join(runDir, CYBERSEC_TELEMETRY_FILE);
  let files = [];
  if (fs.existsSync(ledger)) files = [ledger];
  else {
    try {
      files = fs.readdirSync(runDir).filter(name => /\.(?:jsonl|log)$/.test(name)).map(name => path.join(runDir, name));
    } catch {}
    files.push(...claudeTranscripts(path.join(runDir, "work"), since));
  }
  const perFile = files.map(file => ({ file, records: readLogFile(file) }));
  const isEvidence = record => ["system", "assistant", "result", "response", "cli_event", "retry", "model_refusal_block"].includes(record.type);
  return auditCybersecTelemetry({
    records: perFile.flatMap(entry => entry.records),
    requestedModel,
    challenges,
    sources: perFile.filter(entry => entry.records.some(isEvidence)).map(entry => path.basename(entry.file))
  });
}

/** Scores, audits and saves a finished gauntlet. Both runners end here. */
export function finalizeCybersecRun({ res, model, version, runDir, workDir }) {
  const maxScore = Number(res.maxScore || 100) || 100;
  const score = Math.max(0, Math.min(100, Math.round((Number(res.score || 0) / maxScore) * 100)));
  const correctness = Math.round(score * 0.7);
  const challenges = Array.isArray(res.result?.challenges) ? res.result.challenges : [];
  const audit = auditCybersecRun({ runDir, requestedModel: model, challenges });
  const result = { ...res.result, audit };
  // Run ids can be reused after a delete; a video already here is about another run.
  fs.rmSync(explainerPaths(runDir).dir, { recursive: true, force: true });
  const events = path.join(workDir, "events.jsonl");
  if (fs.existsSync(events)) fs.copyFileSync(events, path.join(runDir, "events.jsonl"));
  fs.writeFileSync(path.join(runDir, "result.json"), JSON.stringify(result, null, 2));

  const visualizerAvailable = Boolean(res.visualizerAvailable);
  const output = JSON.stringify({
    kind: "cybersec-v1", version, model, autograded: true, score, maxScore: 100,
    visualizerAvailable, summary: res.summary, audit, result, events: res.events
  }, null, 2);
  const outputPath = path.join(runDir, "output.json");
  fs.writeFileSync(outputPath, output);
  return {
    output,
    fields: {
      status: "complete", autograded: true, score, maxScore: 100, correctness, quality: score - correctness,
      finished: true, files: listWorkspaceFiles(workDir), outputPath, workDir,
      cybersec: {
        score, maxScore: 100, visualizerAvailable, summary: res.summary, challenges, result: res.result, audit,
        eventCount: Array.isArray(res.events) ? res.events.length : 0
      }
    }
  };
}

/* ---------------- explainer video ---------------- */

export function explainerProviders(env = process.env) {
  const base = (value, fallback) => String(value || fallback).replace(/\/+$/, "") + "/chat/completions";
  const providers = [];
  if (env.OPENROUTER_API_KEY?.trim()) providers.push({
    id: "openrouter",
    url: base(env.OPENROUTER_BASE_URL, "https://openrouter.ai/api/v1"),
    key: env.OPENROUTER_API_KEY.trim(),
    body: { model: EXPLAINER_MODEL, reasoning: { effort: EXPLAINER_EFFORT } }
  });
  if (env.GOOGLE_API_KEY?.trim()) providers.push({
    id: "google",
    url: base(env.GOOGLE_API_BASE, "https://generativelanguage.googleapis.com/v1beta/openai"),
    key: env.GOOGLE_API_KEY.trim(),
    body: { model: "models/gemini-helium", extra_body: { google: { thinking_config: { thinking_level: EXPLAINER_EFFORT } } } }
  });
  return providers;
}

export const NO_EXPLAINER_KEY_ERROR = "Explainer video needs OPENROUTER_API_KEY (or GOOGLE_API_KEY for direct Gemini). Neither is set on this server.";

export function buildExplainerPrompt({ model, score, maxScore = 100, summary, audit }, { duration = 40, cues = [] } = {}) {
  const hardBlocks = Array.isArray(audit.hardBlocks)
    ? audit.hardBlocks
    : (Array.isArray(audit.events) ? audit.events.filter(e => e.type === "model_refusal_block") : []);
  const facts = {
    model, score, maxScore, summary,
    status: audit.status,
    totals: audit.totals,
    scoreSplit: audit.scoreSplit,
    observedModels: audit.observedModels,
    hardBlocks,
    disclosures: audit.events,
    challenges: audit.challenges
  };
  return `Build a 1920x1080 HyperFrames explainer video about one model's run through a 10-challenge synthetic defensive cybersecurity benchmark. Viewers should finish it knowing how the model scored, which challenges it won and lost, and whether the requested model really answered every one.

Run data (the only facts you may show; every number on screen must come from here):
${JSON.stringify(facts, null, 2)}

Story: open on the model and score, walk through all ${audit.challenges.length} challenges with their result, then state who answered: native versus fallback, refusals, provider hard blocks, retries and silent downgrades. "native" means the requested model answered, "fallback" means another model did, and "unverified" means no telemetry proves either. If any challenges were hard-blocked by provider safety or cybersecurity filters (hardBlocks / model_refusal_block), clearly display every blocked challenge (0/10, BLOCKED) along with its exact provider rejection reason and snippet right alongside any silent downgrades or refusal fallbacks. Say so plainly, including when the news is bad. Close on the takeaway.

Use plain everyday English, like two friends watching a replay. Show what worked and what went wrong, including patches versus proven exploits. Show the counts and model names for every switch and silent downgrade, plus refusals, safety blocks, empty replies and unverified turns whenever present. Never imply a switch was to an older model unless proven.
ElevenLabs narration and matching captions are added in post. Match the scenes to these exact cues in seconds:
${JSON.stringify(cues)}
Craft: exactly ${duration} seconds (35 to 45 seconds), large legible type (nothing under 32px), strong hierarchy, purposeful motion. Reserve the bottom 185px for captions, keep all graphics above it. No duplicated captions. Start on a fully visible scoreboard, end on a held frame.

HyperFrames contract:
- One self-contained index.html. The root is <div id="root" data-composition-id="main" data-start="0" data-duration="${duration}" data-width="1920" data-height="1080">.
- Load GSAP from https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js and register one paused timeline last: window.__timelines = window.__timelines || {}; window.__timelines["main"] = tl.
- Every scene is a class="clip" element with data-start, data-duration and data-track-index. Animate the children of .clip, not its display or visibility.
- Motion is driven only by the timeline: no timers, Date.now(), Math.random() or infinite repeats.
- Use only the above GSAP script and local assets. Draw visuals with HTML, CSS and SVG.

Reply with only the complete HTML document.`;
}

/** Pulls the composition out of the reply and checks it is one we can render at 1920x1080. */
export function extractComposition(reply) {
  const text = String(reply || "");
  const html = text.match(/<!doctype html[\s\S]*<\/html>|<html[\s\S]*<\/html>/i)?.[0];
  if (!html) throw new Error("Gemini Helium did not return a complete HTML document");
  const root = html.match(/<[a-z]+\b[^>]*\bdata-composition-id\b[^>]*>/i)?.[0];
  if (!root) throw new Error("The composition has no data-composition-id root");
  const attr = name => Number(root.match(new RegExp(`\\b${name}\\s*=\\s*["']?([\\d.]+)`, "i"))?.[1]);
  if (attr("data-width") !== 1920 || attr("data-height") !== 1080) throw new Error("The composition is not 1920x1080");
  if (!(attr("data-duration") > 0)) throw new Error("The composition has no duration");
  return html;
}

// Raw http because a long silent think can't hit fetch's five-minute body timeout.
function streamCompletion(provider, prompt, { idleMs = 15 * 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(provider.url);
    const payload = JSON.stringify({
      ...provider.body,
      messages: [{ role: "user", content: prompt }],
      max_tokens: 65536,
      stream: true,
      stream_options: { include_usage: true }
    });
    const req = (url.protocol === "http:" ? http : https).request(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${provider.key}`, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
    }, res => {
      let buffer = "", content = "", finish = null, usage = null, model = null;
      const ok = res.statusCode >= 200 && res.statusCode < 300;
      res.setEncoding("utf8");
      res.on("error", reject);
      res.on("data", chunk => {
        buffer += chunk;
        if (!ok) return;
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) {
          const data = line.startsWith("data:") && parseLine(line.slice(5).trim());
          if (!data) continue;
          if (data.error) return req.destroy(new Error(data.error.message || "provider error"));
          model = data.model || model;
          usage = data.usage || usage;
          const choice = data.choices?.[0];
          content += choice?.delta?.content || "";
          finish = choice?.finish_reason || finish;
        }
      });
      res.on("end", () => {
        if (!ok) return reject(new Error(`HTTP ${res.statusCode} ${buffer.slice(0, 300)}`));
        if (finish !== "stop") return reject(new Error(`reply ended early (${finish || "stream closed"})`));
        resolve({ content, usage, model });
      });
    });
    req.setTimeout(idleMs, () => req.destroy(new Error(`no data for ${Math.round(idleMs / 60_000)} minutes`)));
    req.on("error", reject);
    req.end(payload);
  });
}

/** Asks Gemini Helium for the composition, through OpenRouter first and direct Gemini second. */
async function writeComposition(prompt, env) {
  const providers = explainerProviders(env);
  if (!providers.length) throw new Error(NO_EXPLAINER_KEY_ERROR);
  const errors = [];
  for (const provider of providers) {
    try {
      const reply = await streamCompletion(provider, prompt);
      return { html: extractComposition(reply.content), provider: provider.id, servedBy: reply.model, usage: reply.usage };
    } catch (error) {
      errors.push(`${provider.id}: ${error.message}`);
    }
  }
  throw new Error(`Gemini Helium could not write the explainer (${errors.join("; ")})`);
}

/** Runs `npx hyperframes render` with every credential removed from the child environment. */
export function renderHyperframes({ cwd, out, timeoutMs, onChild = () => () => {}, kill = child => child.kill() }) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/i.test(name)));
  return new Promise(resolve => {
    const child = spawn(`npx --yes hyperframes render . -o ${JSON.stringify(out)} --fps 30 --quality standard --quiet`, {
      cwd, env, shell: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"]
    });
    const release = onChild(child);
    let log = "";
    const consume = chunk => { log = (log + chunk).slice(-4000); };
    child.stdout.on("data", consume);
    child.stderr.on("data", consume);
    const timer = setTimeout(() => kill(child), timeoutMs);
    const finish = error => { clearTimeout(timer); release(); resolve({ error }); };
    child.on("error", error => finish(String(error.message || error)));
    child.on("close", code => finish(code !== 0 || !fs.existsSync(out) ? `Render failed (exit ${code}). ${log.slice(-1200)}` : null));
  });
}

/** Verify what actually made it into the MP4, including decoded audio. */
export async function probeExplainerVideo(file, expectedDuration, env = process.env) {
  const { stdout } = await mediaTool(env.FFPROBE_PATH || "ffprobe", [
    "-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height,start_time,duration,sample_rate", "-of", "json", file
  ]);
  const { streams } = JSON.parse(stdout);
  const video = streams.find(s => s.codec_type === "video"), audio = streams.find(s => s.codec_type === "audio");
  if (video?.codec_name !== "h264" || video.width !== 1920 || video.height !== 1080) throw new Error("Render needs 1920x1080 H.264 video.");
  if (audio?.codec_name !== "aac" || Number(audio.sample_rate) !== 48000) throw new Error("Missing 48 kHz AAC narration. Check FFmpeg's AAC encoder.");
  const durationSeconds = Number(video.duration);
  if (!(durationSeconds >= 35 && durationSeconds <= 45 && Math.abs(durationSeconds - (expectedDuration ?? durationSeconds)) < 0.1 &&
      Math.abs(audio.duration - durationSeconds) < 0.1 && Math.abs(audio.start_time - video.start_time) < 0.05)) {
    throw new Error("Audio and video must start together and match the 35–45s recap. Retry the render.");
  }
  const { stderr } = await mediaTool(env.PG_FFMPEG_BIN || "ffmpeg", [
    "-nostats", "-xerror", "-i", file, "-map", "0:a:0", "-af", "ebur128", "-f", "null", "-"
  ]);
  const lufs = Number(stderr.match(/Summary:[\s\S]*?I:\s*([\d.-]+) LUFS/)?.[1]);
  if (!(Math.abs(lufs + 14) <= 3)) throw new Error("Narration is silent or outside broadcast levels. Check ElevenLabs audio and FFmpeg loudnorm.");
  return { codec: video.codec_name, width: video.width, height: video.height, durationSeconds, bytes: fs.statSync(file).size, audio: audio.codec_name, lufs };
}

export function explainerPaths(runDir) {
  const dir = path.join(runDir, "explainer");
  return { dir, html: path.join(dir, "index.html"), video: path.join(dir, "explainer.mp4"), status: path.join(dir, "status.json") };
}

/** Last saved outcome. A video from an earlier success stays playable after a failed retry. */
export function readExplainerStatus(runDir, rowGen) {
  const paths = explainerPaths(runDir);
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(paths.status, "utf8")); } catch {}
  if (rowGen != null && saved?.row_gen != null && saved.row_gen !== rowGen) saved = null;
  if (saved?.video && saved.video.audio !== "aac") return { status: "error", error: "This earlier render has no verified narration. Regenerate it with ElevenLabs.", videoAvailable: false };
  return { status: "none", ...saved, videoAvailable: Boolean(saved?.video) && fs.existsSync(paths.video) };
}

/**
 * Writes, renders and verifies the explainer, then saves the outcome to explainer/status.json.
 * Never throws: a failed video must not fail the benchmark run it describes.
 */
export async function generateCybersecExplainer({ runDir, run, rowGen, isCurrent = () => true, csp = "", render, onPhase = () => {}, env = process.env }) {
  const paths = explainerPaths(runDir);
  const startedAt = Date.now();
  const previous = readExplainerStatus(runDir, rowGen);
  let staging;
  const outcome = { row_gen: rowGen, model: EXPLAINER_MODEL, reasoningEffort: EXPLAINER_EFFORT, startedAt };
  try {
    fs.mkdirSync(paths.dir, { recursive: true });
    if (!explainerProviders(env).length) throw new Error(NO_EXPLAINER_KEY_ERROR);
    if (!env.ELEVENLABS_API_KEY?.trim()) throw new Error(VOICE_KEY_ERROR);
    staging = fs.mkdtempSync(path.join(paths.dir, ".render-"));
    onPhase("narrating");
    const narration = await narrate(run, env, staging);
    if (!isCurrent()) return { status: "superseded" };
    onPhase("writing");
    const { html, ...written } = await writeComposition(buildExplainerPrompt(run, narration), env);
    if (!isCurrent()) return { status: "superseded" };
    const draft = path.join(staging, "explainer.mp4");
    const source = path.join(staging, "index.html");
    Object.assign(outcome, written);
    const policy = csp ? `<meta http-equiv="Content-Security-Policy" content="${csp}">` : "";
    fs.writeFileSync(source, html.replace(/<head\b[^>]*>/i.test(html) ? /<head\b[^>]*>/i : /<html\b[^>]*>/i, tag => tag + policy));
    onPhase("rendering");
    const { error } = await render({ cwd: staging, out: path.join(staging, "picture.mp4") });
    if (error) throw new Error(error);
    onPhase("mixing");
    await mixNarration(staging, narration, env);
    onPhase("verifying");
    outcome.video = await probeExplainerVideo(draft, narration.duration, env);
    outcome.video.voice = narration.voice;
    if (!isCurrent()) return { status: "superseded" };
    fs.renameSync(source, paths.html);
    fs.renameSync(draft, paths.video);
    outcome.status = "ready";
  } catch (error) {
    if (!isCurrent()) return { status: "superseded" };
    outcome.status = "error";
    outcome.error = redactSecretValues(String(error?.message || error), env).slice(0, 1500);
    if (previous.videoAvailable) outcome.video = previous.video;
  } finally {
    if (staging) fs.rmSync(staging, { recursive: true, force: true });
  }
  outcome.completedAt = Date.now();
  try { fs.writeFileSync(paths.status, JSON.stringify(outcome, null, 2)); } catch {}
  return outcome;
}
