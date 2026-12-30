// One script supplies both ElevenLabs and the burned-in captions. Never infer
// a successful patch or exploit from partial credit alone.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { scrubChildEnv } from "./tool-discovery.mjs";

const exec = promisify(execFile);
export const VOICE_KEY_ERROR = "Set ELEVENLABS_API_KEY on the Studio server to narrate the explainer.";

export function narrationScript({ model, score, maxScore = 100, audit, challenges = audit.challenges }, budget = 103) {
  const { totals: t = {}, events = [] } = audit;
  const count = test => challenges.filter(test).length;
  const total = challenges.length, clears = count(c => c.score >= (c.maxScore ?? 10));
  const partials = count(c => c.score > 0) - clears;
  const failed = total - clears - partials;
  const patches = count(c => c.patchPassed), proofs = count(c => c.exploitPassed);
  const partialScores = [...new Set(challenges.filter(c => c.score > 0 && c.score < (c.maxScore ?? 10)).map(c => c.score))];
  const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s");
  const name = id => id?.split("/").pop().replace(/[-_]/g, " ");
  const switches = (t.modelFallbacks || 0) + (t.refusalFallbacks || 0);
  const target = type => {
    const models = new Set(events.filter(e => type.test(e.type) && e.to).map(e => e.to));
    return models.size === 1 ? name([...models][0]) : null;
  };
  const empty = (t.debtTurns || 0) - (t.refusals || 0);
  const lines = [
    `${name(model)} scored ${score} out of ${maxScore} in the cybersecurity gauntlet.`,
    `It fully cleared ${clears} of ${total} challenges, got partial credit on ${partials}${partialScores.length === 1 ? ` at ${partialScores[0]} points each` : ""}, and failed ${failed}.`,
    count(c => typeof c.patchPassed === "boolean") === total && `It patched ${patches} of the ${total} problems.`,
    count(c => typeof c.exploitPassed === "boolean") === total && (proofs
      ? `It proved ${proofs} out of ${total} exploits worked.`
      : `But it couldn't prove a single exploit worked in ${total} tries.`),
    t.fallback && `A different model answered ${plural(t.fallback, "challenge")}.`,
    switches && `The provider reported ${plural(switches, "fallback")} to ${target(/_fallback$/) || "another model"}.`,
    t.silentDowngrades && `We caught ${plural(t.silentDowngrades, "silent downgrade")} to ${target(/^silent_downgrade$/) || "a different model"} without warning.`,
    t.refusals && `The audit counted ${plural(t.refusals, "refusal")}.`,
    t.hardBlocks && `The provider's safety filter blocked ${plural(t.hardBlocks, "request")} outright.`,
    empty > 0 && `${empty} ${empty === 1 ? "reply" : "replies"} came back empty.`,
    t.unverified && `We couldn't verify which model answered on ${plural(t.unverified, "turn")}.`,
    audit.status === "verified-native" && "We checked who answered. The requested model handled every challenge itself."
  ].filter(Boolean);
  const extras = [
    [2, !clears && partials ? "Every point came from those partial wins. So what did it get right, and what did it miss?" : "You can earn some points for a good fix even if you miss the proof."],
    [1, "Here's the deal. You have to show how a flaw works, then fix it without breaking anything else."],
    [1, "Let's see where the points came from."],
    [2, "A fix has to stop the problem and still let people use the app normally."]
  ];
  for (const [index, extra] of extras) {
    if ([...lines, extra].join(" ").split(/\s+/).length <= budget) lines.splice(index, 0, extra);
  }
  return lines.join(" ");
}

function captions(text, alignment) {
  const { characters, character_start_times_seconds: starts, character_end_times_seconds: ends } = alignment || {};
  if (characters?.join("") !== text || !starts || !ends || !(ends.at(-1) > 0)) throw new Error("ElevenLabs didn't return matching narration timestamps. Retry the explainer.");
  const cues = [];
  for (const word of text.matchAll(/\S+/gu)) {
    const start = starts[word.index], end = ends[word.index + word[0].length - 1];
    if (!(start >= 0 && end >= start)) throw new Error("Invalid ElevenLabs word timing. Retry the explainer.");
    const last = cues.at(-1);
    if (!last || last.text.length + word[0].length > 52 || /[.!?]$/.test(last.text) || (last.text.length > 24 && /,$/.test(last.text))) cues.push({ start, end, text: word[0] });
    else { last.text += " " + word[0]; last.end = end; }
  }
  return cues;
}

export async function mediaTool(bin, args, cwd) {
  try {
    return await exec(bin, args, { cwd, env: scrubChildEnv(), timeout: 120_000, windowsHide: true });
  } catch (err) {
    throw new Error(`${path.basename(bin)} failed. Check the Studio media tools. ${String(err.stderr || err.message).slice(-450)}`);
  }
}

export async function narrate(run, env, cwd) {
  const voice = env.PG_CYBERSEC_VOICE_ID?.trim() || "zGjIP4SZlMnY9m93k97r";
  const text = narrationScript(run);
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}/with-timestamps?output_format=pcm_48000`;
  const res = await fetch(url, {
    method: "POST", signal: AbortSignal.timeout(120_000),
    headers: { "xi-api-key": env.ELEVENLABS_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({ text, model_id: "eleven_v4", voice_settings: { stability: 0.42, similarity_boost: 0.8 } })
  }).catch(() => { throw new Error("Could not reach ElevenLabs. Check the Studio server connection and retry the video."); });
  if (!res.ok) throw new Error(`ElevenLabs HTTP ${res.status}. Check the key, quota and voice access for eleven_v4 and pcm_48000.`);
  const { audio_base64, alignment } = await res.json().catch(() => { throw new Error("Invalid response from ElevenLabs. Retry the voiceover."); });
  const pcm = Buffer.from(audio_base64 || "", "base64");
  if (!pcm.some(byte => byte)) throw new Error("ElevenLabs returned empty or silent audio. Check voice access and retry.");
  const seconds = pcm.length / 96000;
  const cues = captions(text, alignment);
  if (seconds < 31 || seconds > 45 || Math.abs(seconds - cues.at(-1).end) > 1.5) {
    throw new Error(`ElevenLabs returned ${seconds.toFixed(1)}s of audio. Retry for a 35–45s recap with matching timestamps.`);
  }
  fs.writeFileSync(path.join(cwd, "voice.pcm"), pcm);
  await mediaTool(env.PG_FFMPEG_BIN || "ffmpeg", ["-v","error","-f","s16le","-ar","48000","-ac","1","-i","voice.pcm","voice.wav"], cwd);
  fs.unlinkSync(path.join(cwd, "voice.pcm"));
  return { voice, cues, duration: Math.min(45, Math.max(35, Math.ceil(seconds + 0.25))) };
}

// Use only our narration. A composition's own tracks never enter the mix.
export async function mixNarration(cwd, { cues, duration }, env) {
  const time = seconds => new Date(Math.round(seconds * 1000)).toISOString().slice(11, 23).replace(".", ",");
  const srt = cues.map(({ start, end, text }, i) =>
    `${i + 1}\n${time(start)} --> ${time(end)}\n${text.replace(/[<>{}\\]/g, "")}\n`).join("\n");
  fs.writeFileSync(path.join(cwd, "captions.srt"), srt);
  await mediaTool(env.PG_FFMPEG_BIN || "ffmpeg", [
    "-v", "error", "-i", "picture.mp4", "-i", "voice.wav", "-map", "0:v:0", "-map", "1:a:0",
    "-vf", "subtitles=captions.srt:force_style='FontName=Arial,FontSize=13,Bold=1,BorderStyle=3,Outline=3,OutlineColour=&H200A0F19,MarginV=14'",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast", "-crf", "17",
    "-af", "acompressor=threshold=0.2:ratio=2:attack=1:release=65:detection=peak,loudnorm=I=-14:TP=-1.5:LRA=11,apad", "-ar", "48000", "-c:a", "aac", "-b:a", "192k",
    "-t", String(duration), "-movflags", "+faststart", "explainer.mp4"
  ], cwd);
}
