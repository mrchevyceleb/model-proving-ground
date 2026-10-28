// Arena-only Pi extension. Long builds keep every screenshot in the conversation,
// and providers reject requests past an image limit (OpenRouter: 30 MB in total,
// Copilot: 10 images and a small body, set through PG_MAX_IMAGES / PG_IMAGE_MB). Keep the newest images within
// both limits and replace older ones with a short note.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Base64 characters. OpenRouter caps images at 30 MB; Copilot caps the whole body lower.
const BUDGET = (Number(process.env.PG_IMAGE_MB) || 20) * 1024 * 1024;
const MAX_IMAGES = Number(process.env.PG_MAX_IMAGES) || Infinity;

export default function imageBudget(pi: ExtensionAPI) {
  pi.on("context", (event) => {
    let used = 0;
    let kept = 0;
    let dropped = 0;
    const messages = [...event.messages].reverse().map((m: any) => {
      if (!Array.isArray(m?.content) || !m.content.some((c: any) => c?.type === "image")) return m;
      const content = m.content.map((c: any) => {
        if (c?.type !== "image") return c;
        const size = String(c.data || "").length;
        if (used + size <= BUDGET && kept < MAX_IMAGES) { used += size; kept++; return c; }
        dropped++;
        return { type: "text", text: "[older image removed to stay within the provider's image size limit]" };
      });
      return { ...m, content };
    }).reverse();
    return dropped ? { messages } : undefined;
  });
}
