// Folds a one-shot project folder into a single HTML document, so V2 builds use the
// V2 srcdoc viewer, sandbox, export and sync. Stored V1 artifacts are history only.
import fs from "fs";
import path from "path";

const MIME = {
  ".js":"text/javascript", ".mjs":"text/javascript", ".css":"text/css", ".json":"application/json",
  ".svg":"image/svg+xml", ".png":"image/png", ".jpg":"image/jpeg", ".jpeg":"image/jpeg", ".gif":"image/gif",
  ".webp":"image/webp", ".mp3":"audio/mpeg", ".wav":"audio/wav", ".woff2":"font/woff2", ".woff":"font/woff",
  ".ttf":"font/ttf", ".html":"text/html", ".txt":"text/plain", ".glsl":"text/plain", ".wasm":"application/wasm"
};
const LOCAL_PREFIX = "pg-local/";

export function bundleWorkspace(dir, { inlineMedia = true } = {}){
  const root = path.resolve(dir);
  const entry = path.join(root, "index.html");
  if(!fs.existsSync(entry)) throw new Error("No index.html was written");
  const toPosix = value => value.split(path.sep).join("/");
  const resolveLocal = (ref, fromRel = "index.html") => {
    if(!ref || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref)) return null;
    const clean = ref.split(/[?#]/)[0];
    const abs = clean.startsWith("/") ? path.join(root, clean) : path.resolve(root, path.dirname(fromRel), clean);
    const rel = path.relative(root, abs);
    if(!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return fs.existsSync(abs) && fs.statSync(abs).isFile() ? toPosix(rel) : null;
  };
  const read = rel => fs.readFileSync(path.join(root, rel), "utf8");
  const dataUrl = (rel, body) => {
    const mime = MIME[path.extname(rel).toLowerCase()] || "application/octet-stream";
    const buffer = body == null ? fs.readFileSync(path.join(root, rel)) : Buffer.from(body, "utf8");
    return `data:${mime};base64,${buffer.toString("base64")}`;
  };
  const inlineCss = (css, fromRel, seen = new Set([fromRel])) => css.replace(/@import\s+(?:url\(\s*)?(["']?)([^"')\s;]+)\1\s*\)?\s*;/gi, (match, quote, ref) => {
    const rel = resolveLocal(ref, fromRel);
    if(!rel) return match;
    if(seen.has(rel)) return "";
    seen.add(rel);
    return inlineCss(read(rel), rel, seen);
  }).replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/g, (match, quote, ref) => {
    if(!inlineMedia) return match;
    const rel = resolveLocal(ref.trim(), fromRel);
    return rel ? `url("${dataUrl(rel)}")` : match;
  });
  const modules = new Map();
  const rewriteImports = (code, fromRel) => code.replace(/(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'`])(\.{0,2}\/[^"'`\n]+)\2/g, (match, lead, quote, ref) => {
    const rel = resolveLocal(ref, fromRel);
    if(!rel) return match;
    addModule(rel);
    return `${lead}${quote}${LOCAL_PREFIX}${rel}${quote}`;
  });
  function addModule(rel){
    if(modules.has(rel)) return;
    modules.set(rel, "");
    modules.set(rel, dataUrl(rel, rewriteImports(read(rel), rel)));
  }
  const scriptText = text => text.replace(/<\/script/gi, "<\\/script");

  let html = read("index.html");
  let importMap = { imports:{} };
  html = html.replace(/<script\b[^>]*type\s*=\s*["']importmap["'][^>]*>([\s\S]*?)<\/script>/gi, (match, body) => {
    try{
      const parsed = JSON.parse(body);
      importMap = { ...importMap, ...parsed, imports:{ ...importMap.imports, ...(parsed.imports||{}) } };
      return "";
    }catch{ return match; }
  });
  const aliases = [];
  for(const [name, target] of Object.entries(importMap.imports)){
    const rel = resolveLocal(target);
    if(rel){ addModule(rel); aliases.push([name, rel]); }
  }
  html = html.replace(/<link\b[^>]*>/gi, tag => {
    if(!/rel\s*=\s*["']?stylesheet/i.test(tag)) return tag;
    const rel = resolveLocal(tag.match(/href\s*=\s*["']([^"']+)["']/i)?.[1]);
    return rel ? `<style>${inlineCss(read(rel), rel)}</style>` : tag;
  });
  html = html.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, block => inlineCss(block, "index.html"));
  html = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (match, attrs, body) => {
    const isModule = /type\s*=\s*["']module["']/i.test(attrs);
    const srcMatch = attrs.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
    const rel = srcMatch ? resolveLocal(srcMatch[1]) : null;
    if(srcMatch && !rel) return match;
    // Inline scripts ignore defer and async, so these stay external as data URLs.
    if(rel && !isModule && /\b(?:defer|async)\b/i.test(attrs)) return `<script${attrs.replace(srcMatch[0],`src="${dataUrl(rel)}"`)}></script>`;
    if(rel && !isModule) return `<script>${scriptText(read(rel))}</script>`;
    if(rel) return `<script type="module">${scriptText(rewriteImports(read(rel), rel))}</script>`;
    return isModule ? `<script${attrs}>${scriptText(rewriteImports(body, "index.html"))}</script>` : match;
  });
  if(inlineMedia){
    html = html.replace(/<(?:img|audio|video|source|image|use|track)\b[^>]*>/gi, tag => tag.replace(/\b((?:xlink:)?href|src|poster)\s*=\s*(["'])([^"']+)\2/gi, (match, attr, quote, ref) => {
      const rel = resolveLocal(ref);
      return rel ? `${attr}=${quote}${dataUrl(rel)}${quote}` : match;
    }).replace(/\bsrcset\s*=\s*(["'])([^"']+)\1/gi, (match, quote, list) => {
      if(list.includes("data:")) return match;
      const inlined = list.split(",").map(item => {
        const [ref, ...descriptor] = item.trim().split(/\s+/);
        const rel = resolveLocal(ref);
        return [rel ? dataUrl(rel) : ref, ...descriptor].join(" ");
      });
      return `srcset=${quote}${inlined.join(", ")}${quote}`;
    }));
  }

  // Import map values must be URLs, so aliases point straight at the data URL.
  for(const [name, rel] of aliases) importMap.imports[name] = modules.get(rel);
  for(const [rel, url] of modules) importMap.imports[`${LOCAL_PREFIX}${rel}`] = url;
  if(Object.keys(importMap.imports).length){
    const tag = `<script type="importmap">${scriptText(JSON.stringify(importMap))}</script>`;
    html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, match => match + tag) : tag + html;
  }
  return html;
}

export function listWorkspaceFiles(dir, base = dir){
  const out = [];
  for(const entry of fs.readdirSync(dir, { withFileTypes:true })){
    const full = path.join(dir, entry.name);
    if(entry.isDirectory()) out.push(...listWorkspaceFiles(full, base));
    else out.push({ path:path.relative(base, full).split(path.sep).join("/"), bytes:fs.statSync(full).size });
  }
  return out;
}
