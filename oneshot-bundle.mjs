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
const REGEX_KWS = /^(?:return|throw|case|in|instanceof|of|typeof|void|delete|new|await|yield|else|do)$/;
const CTRL_KWS = /^(?:if|while|for|with)$/;
const BLOCK_KWS = /^(?:else|do|try|finally|catch)$/;
const STMT_END_TOKS = new Set(["id","num","str","re","inc",")","]","jump-kw","stmt-kw"]);
const RESTRICTED_KWS = /^(?:return|throw|yield|break|continue|debugger)$/;

function skipTriviaFwd(src, idx){
  const n = src.length;
  while(idx < n){
    if(/\s/.test(src[idx])){ idx++; continue; }
    if(src[idx] === "/" && src[idx+1] === "/"){
      const nl = src.indexOf("\n", idx + 2);
      idx = nl < 0 ? n : nl + 1;
      continue;
    }
    if(src[idx] === "/" && src[idx+1] === "*"){
      const end = src.indexOf("*/", idx + 2);
      idx = end < 0 ? n : end + 2;
      continue;
    }
    break;
  }
  return idx;
}

function scanRegex(src, start){
  const n = src.length;
  let j = start + 1, inClass = false;
  while(j < n){
    if(src[j] === "\\"){ j += 2; continue; }
    if(src[j] === "["){ inClass = true; j++; continue; }
    if(src[j] === "]"){ inClass = false; j++; continue; }
    if(src[j] === "/" && !inClass){
      j++;
      while(j < n && /[a-z]/i.test(src[j])) j++;
      break;
    }
    if(src[j] === "\n" && !inClass) break;
    j++;
  }
  return j;
}

function rewriteDynamicImports(code, mapImport){
  const src = String(code), n = src.length;
  function scan(start, stopOnBrace){
    let buf = "", pos = start, depth = stopOnBrace ? 1 : 0, nesting = 0;
    let prevTok = "", prevWord = "", prevStmtLabel = false, inCaseAt = -1;
    let canRegex = true, sawNewline = false, inStmt = !stopOnBrace;
    const parenIsCtrl = [], braceIsExpr = [], exprBodyDepths = [], ternaries = [];
    while(pos < n){
      const ch = src[pos];
      if(stopOnBrace){
        if(ch === "{") depth++;
        else if(ch === "}" && --depth === 0) return { text: buf + "}", end: pos + 1 };
      }
      if(ch === "'" || ch === '"' || ch === "`"){
        buf += ch; pos++;
        while(pos < n){
          if(src[pos] === "\\"){ buf += src.slice(pos, pos + 2); pos += 2; continue; }
          if(ch === "`" && src[pos] === "$" && src[pos+1] === "{"){
            const inner = scan(pos + 2, true);
            buf += "${" + inner.text;
            pos = inner.end;
            continue;
          }
          const c = src[pos++];
          buf += c;
          if(c === ch) break;
        }
        prevTok = "str"; prevWord = ""; prevStmtLabel = false; canRegex = false; sawNewline = false; inStmt = false;
        continue;
      }
      if(ch === "/" && src[pos+1] === "/"){
        const nl = src.indexOf("\n", pos + 2);
        const next = nl < 0 ? n : nl + 1;
        if(nl >= 0) sawNewline = true;
        buf += src.slice(pos, next); pos = next; continue;
      }
      if(ch === "/" && src[pos+1] === "*"){
        const end = src.indexOf("*/", pos + 2);
        const next = end < 0 ? n : end + 2;
        if(src.slice(pos, next).includes("\n")) sawNewline = true;
        buf += src.slice(pos, next); pos = next; continue;
      }
      if(ch === "/" && (canRegex || (sawNewline && (prevTok === "jump-kw" || prevTok === "stmt-kw")))){
        const next = scanRegex(src, pos);
        buf += src.slice(pos, next); pos = next;
        prevTok = "re"; prevWord = ""; prevStmtLabel = false; canRegex = false; sawNewline = false; inStmt = false;
        continue;
      }
      if(src.startsWith("import", pos) && !/[\w$]/.test(src[pos+6] || "") && prevTok !== "." && prevTok !== "?." && (prevTok !== "id" || sawNewline)){
        const open = skipTriviaFwd(src, pos + 6);
        if(src[open] === "("){
          const qPos = skipTriviaFwd(src, open + 1);
          const m = src.slice(qPos).match(/^(["'`])(\.{0,2}\/[^"'`\n]+)\1/);
          const endArg = m ? skipTriviaFwd(src, qPos + m[0].length) : -1;
          const isStaticArg = m && (m[1] !== "`" || !m[2].includes("${")) && (src[endArg] === ")" || src[endArg] === ",");
          if(isStaticArg){
            const mapped = mapImport(m[2]);
            if(mapped){
              buf += src.slice(pos, qPos) + m[1] + mapped + m[1];
              pos = qPos + m[0].length;
              // Record the consumed "(" so its matching ")" restores the outer paren stack cleanly.
              parenIsCtrl.push(false);
              nesting++;
              prevTok = "str"; prevWord = ""; prevStmtLabel = false; canRegex = false; sawNewline = false; inStmt = false;
              continue;
            }
          }
        }
      }
      if(/[a-zA-Z_$]/.test(ch)){
        let end = pos + 1;
        while(end < n && /[\w$]/.test(src[end])) end++;
        const word = src.slice(pos, end);
        const isPropName = prevTok === "." || prevTok === "?.";
        const stmtHere = !isPropName && (inStmt || (sawNewline && (STMT_END_TOKS.has(prevTok) || RESTRICTED_KWS.test(prevWord))));
        if(!isPropName && (word === "function" || word === "class") && src[skipTriviaFwd(src, end)] !== ":"){
          if(!stmtHere) exprBodyDepths.push(nesting);
        }
        if(!isPropName && word === "case") inCaseAt = nesting;
        const wasStmtLabel = !isPropName && ((stmtHere && word === "default") || (inStmt && !REGEX_KWS.test(word) && !CTRL_KWS.test(word) && !BLOCK_KWS.test(word) && word !== "function" && word !== "class" && word !== "async"));
        const wasJumpKw = prevTok === "jump-kw" && !sawNewline;
        buf += word; pos = end; sawNewline = false;
        prevWord = (!isPropName && word === "await" && prevWord === "for") ? "for" : (isPropName ? "" : word);
        prevStmtLabel = wasStmtLabel;
        if(!isPropName && REGEX_KWS.test(word)){
          prevTok = "kw"; canRegex = true; inStmt = word === "else" || word === "do";
        }else if(!isPropName && (word === "break" || word === "continue")){
          prevTok = "jump-kw"; canRegex = false; inStmt = false;
        }else if(!isPropName && (word === "debugger" || wasJumpKw)){
          prevTok = "stmt-kw"; canRegex = false; inStmt = false;
        }else if(!isPropName && (word === "async" || word === "try" || word === "finally")){
          prevTok = "id"; canRegex = false; inStmt = word === "async" ? stmtHere : true;
        }else{
          prevTok = "id"; canRegex = false; inStmt = false;
        }
        continue;
      }
      if(/[0-9]/.test(ch)){
        let end = pos + 1;
        while(end < n && /[\w.]/.test(src[end])) end++;
        buf += src.slice(pos, end); pos = end;
        prevTok = "num"; prevWord = ""; prevStmtLabel = false; canRegex = false; sawNewline = false; inStmt = false;
        continue;
      }
      if((ch === "+" && src[pos+1] === "+") || (ch === "-" && src[pos+1] === "-")){
        buf += ch + ch; pos += 2; sawNewline = false;
        canRegex = prevTok !== "id" && prevTok !== ")" && prevTok !== "]";
        prevTok = "inc"; prevWord = ""; prevStmtLabel = false; inStmt = false;
        continue;
      }
      if(ch === "=" && src[pos+1] === ">"){
        buf += "=>"; pos += 2; sawNewline = false;
        prevTok = "=>"; prevWord = ""; prevStmtLabel = false; canRegex = true; inStmt = false;
        continue;
      }
      if(ch === "?" && ((src[pos+1] === "." && !/[0-9]/.test(src[pos+2] || "")) || src[pos+1] === "?")){
        const tok = ch + src[pos+1];
        buf += tok; pos += 2; sawNewline = false;
        prevTok = tok; prevWord = ""; prevStmtLabel = false;
        canRegex = tok === "??"; inStmt = false;
        continue;
      }
      buf += ch; pos++;
      if(/\s/.test(ch)){ if(ch === "\n") sawNewline = true; continue; }
      const asiStmt = sawNewline && (STMT_END_TOKS.has(prevTok) || RESTRICTED_KWS.test(prevWord));
      sawNewline = false;
      if(ch === "("){
        parenIsCtrl.push(CTRL_KWS.test(prevWord)); nesting++;
        canRegex = true; inStmt = false;
      }else if(ch === ")"){
        nesting = Math.max(0, nesting - 1);
        while(exprBodyDepths.length && exprBodyDepths.at(-1) > nesting) exprBodyDepths.pop();
        while(ternaries.length && ternaries.at(-1) > nesting) ternaries.pop();
        const isCtrl = Boolean(parenIsCtrl.pop());
        canRegex = isCtrl; inStmt = isCtrl;
      }else if(ch === "["){
        nesting++; canRegex = true; inStmt = false;
      }else if(ch === "]"){
        nesting = Math.max(0, nesting - 1);
        while(exprBodyDepths.length && exprBodyDepths.at(-1) > nesting) exprBodyDepths.pop();
        while(ternaries.length && ternaries.at(-1) > nesting) ternaries.pop();
        canRegex = false; inStmt = false;
      }else if(ch === "{"){
        const isExprFn = exprBodyDepths.at(-1) === nesting;
        if(isExprFn) exprBodyDepths.pop();
        const isStmtBlock = inStmt || asiStmt;
        const isExpr = isExprFn || (!isStmtBlock && canRegex && !CTRL_KWS.test(prevWord) && !BLOCK_KWS.test(prevWord) && prevTok !== ")" && prevTok !== "=>");
        braceIsExpr.push(isExpr); nesting++;
        canRegex = true; inStmt = isExprFn || !isExpr;
      }else if(ch === "}"){
        nesting = Math.max(0, nesting - 1);
        while(exprBodyDepths.length && exprBodyDepths.at(-1) > nesting) exprBodyDepths.pop();
        while(ternaries.length && ternaries.at(-1) > nesting) ternaries.pop();
        if(inCaseAt > nesting) inCaseAt = -1;
        const wasExpr = Boolean(braceIsExpr.pop());
        canRegex = !wasExpr; inStmt = !wasExpr;
      }else{
        if(ch === "?") ternaries.push(nesting);
        if((ch === "," || ch === ";") && exprBodyDepths.at(-1) === nesting) exprBodyDepths.pop();
        canRegex = true;
        if(ch === ":"){
          if(ternaries.at(-1) === nesting){ ternaries.pop(); inStmt = false; }
          else if(inCaseAt === nesting){ inCaseAt = -1; inStmt = true; }
          else { inStmt = prevStmtLabel; }
        }else{
          inStmt = ch === ";";
        }
      }
      prevTok = ch; prevWord = ""; prevStmtLabel = false;
    }
    return { text: buf, end: pos };
  }
  return scan(0, false).text;
}

const toPosix = value => value.split(path.sep).join("/");
const isExternalOrFragmentRef = ref => !ref || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(String(ref).trim());
export function resolveLocalFile(root, ref, fromRel = "index.html"){
  if(isExternalOrFragmentRef(ref)) return null;
  let clean = String(ref).trim().split(/[?#]/)[0];
  try{ clean = decodeURIComponent(clean); }catch{}
  if(!clean) return null;
  const abs = clean.startsWith("/") ? path.join(root, clean) : path.resolve(root, path.dirname(fromRel), clean);
  const rel = path.relative(root, abs);
  if(!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return fs.existsSync(abs) && fs.statSync(abs).isFile() ? toPosix(rel) : null;
}
function isExecutableScriptAttrs(attrs){
  const typeMatch = attrs.match(/(?:^|\s)type\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  const scriptMime = String(typeMatch?.[1] ?? typeMatch?.[2] ?? typeMatch?.[3] ?? "").split(";")[0].trim().toLowerCase();
  return !scriptMime || scriptMime === "module" || /^(?:(?:text|application)\/(?:javascript|ecmascript|x-javascript|x-ecmascript|jscript|livescript)|text\/javascript1\.[0-5])$/i.test(scriptMime);
}

/**
 * Inspect index.html for local stylesheet/script references that do not resolve to files in dir.
 */
export function findMissingWorkspaceAssets(dir){
  const root = path.resolve(dir);
  const entry = path.join(root, "index.html");
  if(!fs.existsSync(entry)) return ["index.html"];
  const html = fs.readFileSync(entry, "utf8");
  const missing = new Set();
  for(const m of html.matchAll(/<link\b[^>]*>/gi)){
    const tag = m[0];
    const relMatch = tag.match(/(?:^|\s)rel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const relTokens = String(relMatch?.[1] ?? relMatch?.[2] ?? relMatch?.[3] ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    if(!relTokens.includes("stylesheet")) continue;
    const href = tag.match(/(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i)?.slice(1,4).find(Boolean);
    if(href && !isExternalOrFragmentRef(href) && !resolveLocalFile(root, href)) missing.add(href.trim());
  }
  for(const m of html.matchAll(/<script\b([^>]*)>/gi)){
    const attrs = m[1] || "";
    if(!isExecutableScriptAttrs(attrs)) continue;
    const src = attrs.match(/(?:^|\s)src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i)?.slice(1,4).find(Boolean);
    if(src && !isExternalOrFragmentRef(src) && !resolveLocalFile(root, src)) missing.add(src.trim());
  }
  return [...missing].sort();
}

export function bundleWorkspace(dir, { inlineMedia = true } = {}){
  const root = path.resolve(dir);
  const entry = path.join(root, "index.html");
  if(!fs.existsSync(entry)) throw new Error("No index.html was written");
  const resolveLocal = (ref, fromRel = "index.html") => resolveLocalFile(root, ref, fromRel);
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
  const rewriteDynamic = (code, fromRel) => rewriteDynamicImports(code, ref => {
    const rel = resolveLocal(ref, fromRel);
    if(!rel) return null;
    addModule(rel);
    return `${LOCAL_PREFIX}${rel}`;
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
    const relMatch = tag.match(/(?:^|\s)rel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const relTokens = String(relMatch?.[1] ?? relMatch?.[2] ?? relMatch?.[3] ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    if(relTokens.includes("stylesheet") && !relTokens.includes("alternate")){
      const rel = resolveLocal(tag.match(/(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i)?.slice(1,4).find(Boolean));
      return rel ? `<style>${inlineCss(read(rel), rel)}</style>` : tag;
    }
    if(relTokens.includes("stylesheet") || (inlineMedia && relTokens.includes("icon"))){
      return tag.replace(/((?:^|\s)href\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i, (m, lead, d, s, u) => {
        const rel = resolveLocal(d ?? s ?? u);
        if(!rel) return m;
        const url = relTokens.includes("stylesheet") ? dataUrl(rel, inlineCss(read(rel), rel)) : dataUrl(rel);
        return `${lead}"${url}"`;
      });
    }
    return tag;
  });
  html = html.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, block => inlineCss(block, "index.html"));
  html = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (match, attrs, body) => {
    const typeMatch = attrs.match(/(?:^|\s)type\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const scriptMime = String(typeMatch?.[1] ?? typeMatch?.[2] ?? typeMatch?.[3] ?? "").split(";")[0].trim().toLowerCase();
    const isModule = scriptMime === "module";
    const isClassicJs = !scriptMime || /^(?:(?:text|application)\/(?:javascript|ecmascript|x-javascript|x-ecmascript|jscript|livescript)|text\/javascript1\.[0-5])$/i.test(scriptMime);
    if(!isModule && !isClassicJs) return match;
    const srcMatch = attrs.match(/(?:^|\s)src\s*=\s*["']([^"']+)["']/i);
    const rel = srcMatch ? resolveLocal(srcMatch[1]) : null;
    if(srcMatch && !rel) return match;
    // Inline scripts ignore defer and async, so these stay external as data URLs.
    if(rel && !isModule && /\b(?:defer|async)\b/i.test(attrs)) return `<script${attrs.replace(srcMatch[0],` src="${dataUrl(rel, rewriteDynamic(read(rel), rel))}"`)}></script>`;
    if(rel && !isModule) return `<script>${scriptText(rewriteDynamic(read(rel), rel))}</script>`;
    if(rel) return `<script type="module">${scriptText(rewriteImports(read(rel), rel))}</script>`;
    return isModule
      ? `<script${attrs}>${scriptText(rewriteImports(body, "index.html"))}</script>`
      : `<script${attrs}>${scriptText(rewriteDynamic(body, "index.html"))}</script>`;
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

  // Some multi-file builds load sibling .js/.json/.glsl/.css dynamically via createElement("script")
  // or fetch() instead of static tags/imports. Embed unreferenced local text files (capped cleanly)
  // with a tiny srcdoc-safe loader shim so those games still boot inside the single-file viewer.
  const DYN_EXTS = new Set([".js",".mjs",".css",".json",".txt",".glsl"]);
  const MAX_DYN_TOTAL = 2.5 * 1024 * 1024;
  const staticInlined = new Set(modules.keys());
  const rawIndex = read("index.html");
  for(const m of rawIndex.matchAll(/<script\b([^>]*)>/gi)){
    const attrs = m[1] || "";
    const src = attrs.match(/(?:^|\s)src\s*=\s*["']([^"']+)["']/i)?.[1];
    const rel = src ? resolveLocal(src) : null;
    if(rel) staticInlined.add(rel);
  }
  for(const m of rawIndex.matchAll(/<link\b([^>]*)>/gi)){
    const attrs = m[1] || "";
    const href = attrs.match(/(?:^|\s)href\s*=\s*["']([^"']+)["']/i)?.[1];
    const rel = href ? resolveLocal(href) : null;
    if(rel) staticInlined.add(rel);
  }
  const hasDynamicLoader = /\bcreateElement\s*\(\s*["'`]script["'`]\s*\)|\bfetch\s*\(|\bXMLHttpRequest\b/.test(html);
  if(hasDynamicLoader){
    const dynFiles = {};
    let dynBytes = 0;
    for(const { path: rel, bytes } of listWorkspaceFiles(root).sort((a,b)=>a.path.localeCompare(b.path))){
      if(rel === "index.html" || staticInlined.has(rel)) continue;
      if(/(?:^|\/)(?:\.|node_modules\/)/.test(rel)) continue;
      const ext = path.extname(rel).toLowerCase();
      if(!DYN_EXTS.has(ext)) continue;
      if(dynBytes + bytes > MAX_DYN_TOTAL) continue;
      dynFiles[rel] = { body: read(rel), mime: MIME[ext] || "text/plain" };
      dynBytes += bytes;
    }
    if(Object.keys(dynFiles).length){
      const shim = `<script>(function(){`
        + `if(window.__PG_LOCAL_SHIM)return;window.__PG_LOCAL_SHIM=1;`
        + `var F=${scriptText(JSON.stringify(dynFiles))};`
        + `function norm(u){if(u==null)return null;var s=String(u).trim();if(!s||/^(?:[a-z][a-z0-9+.-]*:|\\/\\/|#)/i.test(s))return null;s=s.split(/[?#]/)[0];try{s=decodeURIComponent(s)}catch(e){}s=s.replace(/^\\.\\//,"").replace(/^\\//,"");return Object.prototype.hasOwnProperty.call(F,s)?s:null;}`
        + `["appendChild","insertBefore"].forEach(function(m){var orig=Node.prototype[m];Node.prototype[m]=function(node){var k=node&&node.tagName==="SCRIPT"&&!node.__pgInlined&&norm(node.getAttribute&&node.getAttribute("src"));if(k){node.__pgInlined=1;node.removeAttribute("src");node.textContent=F[k].body;var out=orig.apply(this,arguments);queueMicrotask(function(){try{node.dispatchEvent(new Event("load"))}catch(e){}});return out;}return orig.apply(this,arguments);};});`
        + `if(typeof window.fetch==="function"){var origFetch=window.fetch.bind(window);window.fetch=function(input,init){var u=typeof input==="string"?input:(input&&input.url);var k=norm(u);if(k)return Promise.resolve(new Response(F[k].body,{status:200,headers:{"content-type":F[k].mime}}));return origFetch(input,init);};}`
        + `})();</script>`;
      html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, match => match + shim) : shim + html;
    }
  }
  return html;
}

const IGNORED_WORKSPACE_DIRS = new Set([
  ".git", ".hg", ".svn", ".grok", ".cache", ".scratch", ".tmp", ".temp", ".build",
  ".godot", ".venv", ".playwright", ".browser-profile", ".chrome-profile",
  "__pycache__", "node_modules", "target",
  "Cache", "Code Cache", "GPUCache", "GrShaderCache", "GraphiteDawnCache",
  "ShaderCache", "DawnCache", "DawnGraphiteCache", "DawnWebGPUCache", "Crashpad",
  "OptimizationGuideModelsManifest", "Service Worker", "Blob Storage",
  "IndexedDB", "Session Storage", "Local Storage", "BrowserMetrics",
  "test-results", "playwright-report"
]);
const IGNORED_WORKSPACE_DIR_RE = /^\.?(?:(?:tmp|temp)[-_.]?(?:profile|browser|chrome|chromium|pw|playwright|user[-_]?data)|(?:chrome|chromium|browser)[-_.]?(?:profile|cache|user[-_]?data|\d+))$/i;

export function isIgnoredWorkspaceDir(name){
  const clean = String(name || "");
  return IGNORED_WORKSPACE_DIRS.has(clean) || IGNORED_WORKSPACE_DIR_RE.test(clean);
}

export function listWorkspaceFiles(dir, base = dir){
  const out = [];
  let entries;
  try{
    entries = fs.readdirSync(dir, { withFileTypes:true });
  }catch{
    return out;
  }
  for(const entry of entries){
    if(entry.isDirectory()){
      if(isIgnoredWorkspaceDir(entry.name)) continue;
      out.push(...listWorkspaceFiles(path.join(dir, entry.name), base));
      continue;
    }
    const full = path.join(dir, entry.name);
    try{
      out.push({ path:path.relative(base, full).split(path.sep).join("/"), bytes:fs.statSync(full).size });
    }catch{}
  }
  return out;
}
