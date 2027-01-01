#!/usr/bin/env node
/**
 * Living Slop Guard for Stone Labs Proving Ground.
 * Zero-dependency (<1s) guard for secret leaks, agent rule-file word limits,
 * docs/FEATURE-MAP.md link integrity, empty catch blocks in server/sync code,
 * and anti-bloat diff budgets.
 *
 * Usage: node scripts/slop-guard.mjs [--full] [--base <git-ref>] [--json]
 * Inline escape hatch:
 *   // slop-guard:allow(<rule>) -- <plain-English reason (8+ chars)>
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const started = performance.now();
const SELF = "scripts/slop-guard.mjs";
const ALLOW_RE = /(?:\/\/|\/\*|--|#|<!--)\s*slop-guard:allow\(\s*([a-z0-9-]+)\s*\)\s*(?:—|--)\s*\S.{7,}/i;

const SECRET_RE =
  /\b(?:sk-(?:live-|live_|test_|proj-|ant-|or-)[A-Za-z0-9_-]{20,}|rk_live_[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[baprs]-[A-Za-z0-9-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b|-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;
const FALLBACK_SECRET_RE =
  /(?:process\.env\.[A-Z0-9_]*(?:SECRET|API_KEY|TOKEN|PASSWORD|PRIVATE_KEY)[A-Z0-9_]*\s*(?:\|\||\?\?)\s*['"`][A-Za-z0-9_/+=-]{8,}['"`])/;
const BARE_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/;
const CLEANUP_CATCH_RE = /\b(?:ROLLBACK|clearInterval|clearTimeout|db\.close|\.kill\(|\.finalize\()/;

const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|css|sh|ps1|html|sql)$/i;
const TEXT_EXT_RE = /\.(?:json|ya?ml|toml|md|txt|env\.example)$/i;
const SKIP_SCAN_RE = /^(?:package-lock\.json|Sessions\/|archive\/|\.env\.example$|node_modules\/)/;
const NON_BUDGET_RE = /^(?:docs\/|Sessions\/|archive\/|\.github\/|package-lock\.json$)|\.(?:md|png|jpe?g|webp|gif|ico|svg|woff2?|mp4|webm|txt)$/i;
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|__mocks__|fixtures)\/|\.(?:test|spec)\.[a-z]+$/i;
const CRITICAL_SYNC_FILES = new Set(["server.mjs", "supabase-sync.mjs", "studio-secrets.mjs", "trailer-store.mjs"]);
const RULE_FILE_LIMITS = { "AGENTS.md": 500, "CLAUDE.md": 50 };

const ADVICE = {
  "hardcoded-secret": "Remove pasted credentials or fallback secret literals; load from env or secret store and fail closed.",
  "rule-file-bloat": "Keep AGENTS.md <= 500 words and CLAUDE.md <= 50 words; move detailed docs into docs/.",
  "broken-feature-map-link": "Fix relative links in docs/FEATURE-MAP.md so every target exists in the repo.",
  "swallowed-error": "Log or surface errors instead of using an empty catch block in server, sync, or secret-loading code.",
  "full-result-list": "Use the covering list projection. Full rows load every HTML artifact before filtering.",
  "oversized-fix-diff": "Simplify bug fixes above +150 net source lines (hard CI block above +300 net lines).",
  "monster-new-code": "Split newly added source files over 600 lines along clean module boundaries.",
  "mock-test-dump": "Keep regression tests focused (<= 350 added lines per test file) and verify flows against real code.",
};

const findings = [];

function git(args) {
  try {
    return execFileSync("git", ["-c", "core.quotepath=false", ...args], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}

function report(rule, file, line, lines = [], code = "", severity = "error") {
  const allowed = [lines[line - 2], lines[line - 1]].some((s) => {
    const m = s?.match(ALLOW_RE);
    return m && m[1].toLowerCase() === rule;
  });
  if (allowed) return;
  findings.push({ rule, file, line, severity, code: code.trim().slice(0, 140), advice: ADVICE[rule] || "" });
}

function defaultBaseRef() {
  for (const ref of ["origin/main", "origin/master", "main", "master", "HEAD~1"]) {
    if (git(["rev-parse", "--verify", "--quiet", ref]) !== null) return ref;
  }
  return null;
}

function isFixPr() {
  const ctx = `${process.env.PR_TITLE || ""} ${process.env.PR_BRANCH || ""} ${git(["branch", "--show-current"]) || ""}`;
  return /\b(?:fix|bug|hotfix|patch)\b/i.test(ctx);
}

function checkFeatureMap() {
  const fmPath = "docs/FEATURE-MAP.md";
  if (!fs.existsSync(fmPath)) return;
  const lines = fs.readFileSync(fmPath, "utf8").split(/\r?\n/);
  const linkRe = /\[[^\]]+\]\(([^)]+)\)/g;
  lines.forEach((ln, idx) => {
    for (const m of ln.matchAll(linkRe)) {
      const raw = m[1].trim().split("#")[0].split("?")[0];
      if (!raw || /^(?:https?:|mailto:|tel:|#)/i.test(raw)) continue;
      if (!fs.existsSync(path.resolve(path.dirname(fmPath), raw)) && !fs.existsSync(path.resolve(raw))) {
        report("broken-feature-map-link", fmPath, idx + 1, lines, m[0]);
      }
    }
  });
}

function checkRuleFiles() {
  const names = Object.keys(RULE_FILE_LIMITS);
  const listed = git([
    "ls-files", "--cached", "--others", "--exclude-standard", "--",
    ...names, ...names.map((n) => `*/${n}`),
  ]);
  const candidates = listed !== null
    ? [...new Set(listed.split(/\r?\n/).filter(Boolean))].filter((f) => !SKIP_SCAN_RE.test(f))
    : names.filter((f) => fs.existsSync(f));

  for (const file of candidates) {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
    const source = fs.readFileSync(file, "utf8");
    const trimmed = source.trim();
    const words = trimmed ? trimmed.split(/\s+/).length : 0;
    const limit = RULE_FILE_LIMITS[path.basename(file)];
    if (words > limit) {
      report("rule-file-bloat", file, 1, source.split(/\r?\n/), `${words} words (limit ${limit})`);
    }
  }
}

function extractJsStringLiterals(source) {
  const out = [];
  const n = source.length;
  let i = 0;
  let line = 1;
  let lastSig = "";
  const regexPrevChars = new Set(["", "=", "(", ",", "[", "!", "&", "|", "?", ":", ";", "{", "}", "~", "+", "-", "*", "%", "^"]);
  const isWord = (c) => /[A-Za-z0-9_$]/.test(c);
  while (i < n) {
    const ch = source[i];
    if (ch === "\n") { line++; i++; continue; }
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") line++;
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === "/" && (regexPrevChars.has(lastSig) || /^(return|case|throw|in|of|typeof|delete|void|new|else|do)$/.test(lastSig))) {
      i++;
      let inClass = false;
      while (i < n) {
        const c = source[i];
        if (c === "\n") { line++; break; }
        if (c === "\\") { i += 2; continue; }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) { i++; break; }
        i++;
      }
      while (i < n && /[a-z]/i.test(source[i])) i++;
      lastSig = "regex";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      const startLine = line;
      let val = "";
      const charLines = [];
      const push = (str, ln) => { val += str; charLines.push(ln); };
      i++;
      while (i < n) {
        const c = source[i];
        if (c === "\\") {
          const next = source[i + 1] ?? "";
          if (next === "\r" && source[i + 2] === "\n") { line++; i += 3; continue; }
          if (next === "\n") { line++; i += 2; continue; }
          if (next) push(next === "n" ? "\n" : next === "t" ? "\t" : next === "r" ? "\r" : next, line);
          i += 2;
          continue;
        }
        if (quote === "`" && c === "$" && source[i + 1] === "{") {
          const exprStartLine = line;
          i += 2;
          let depth = 1;
          while (i < n && depth > 0) {
            const ic = source[i];
            if (ic === "\n") { line++; i++; continue; }
            if (ic === "'" || ic === '"' || ic === "`") {
              const iq = ic;
              i++;
              while (i < n) {
                if (source[i] === "\\") {
                  if (source[i + 1] === "\r" && source[i + 2] === "\n") { line++; i += 3; continue; }
                  if (source[i + 1] === "\n") { line++; i += 2; continue; }
                  i += 2;
                  continue;
                }
                if (source[i] === "\n") line++;
                if (source[i] === iq) { i++; break; }
                i++;
              }
              continue;
            }
            if (ic === "{") depth++;
            else if (ic === "}") depth--;
            i++;
          }
          push(" ", exprStartLine);
          continue;
        }
        if (c === quote) { i++; break; }
        const curLine = line;
        if (c === "\n") line++;
        push(c, curLine);
        i++;
      }
      out.push({ value: val, charLines, startLine, endLine: line });
      lastSig = "str";
      continue;
    }
    if (isWord(ch)) {
      let w = "";
      while (i < n && isWord(source[i])) { w += source[i]; i++; }
      lastSig = w;
      continue;
    }
    lastSig = ch;
    i++;
  }
  return out;
}

function extractRawSqlUnit(source) {
  let out = "";
  const charLines = [];
  let line = 1;
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const nx = source[i + 1];
    if (ch === "'") {
      out += ch; charLines.push(line); i++;
      while (i < source.length) {
        const c = source[i];
        out += c; charLines.push(line);
        if (c === "\n") line++;
        i++;
        if (c === "'") {
          if (source[i] === "'") { out += "'"; charLines.push(line); i++; }
          else break;
        }
      }
      continue;
    }
    if (ch === "-" && nx === "-") {
      while (i < source.length && source[i] !== "\n") { out += " "; charLines.push(line); i++; }
      continue;
    }
    if (ch === "/" && nx === "*") {
      out += "  "; charLines.push(line, line); i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        const c = source[i];
        out += c === "\n" ? "\n" : " "; charLines.push(line);
        if (c === "\n") line++;
        i++;
      }
      if (i < source.length) { out += "  "; charLines.push(line, line); i += 2; }
      continue;
    }
    out += ch; charLines.push(line);
    if (ch === "\n") line++;
    i++;
  }
  return [{ value: out, charLines, startLine: 1, endLine: line }];
}

// Only clause boundaries at the SELECT's own depth count. Check nested SELECTs
// independently so their predicates and LIMITs cannot restrict an outer scan.
function* sqlSelects(sql) {
  const tokens = [...sql.matchAll(/"(?:""|[^"])*"|`[^`]*`|\[[^\]]*\]|\b\w+\b|[()]/g)];
  const stack = [];
  for (const [i, token] of tokens.entries()) {
    if (token[0] === "(") stack.push(i);
    if (token[0] === ")" && stack.length) tokens[stack.pop()].close = i;
  }
  for (const [i, start] of tokens.entries()) {
    if (!/^select$/i.test(start[0])) continue;
    let from, where, tail, limit, end = sql.length;
    const subqueries = [];
    for (let j = i + 1; j < tokens.length; j++) {
      const token = tokens[j], word = token[0].toLowerCase();
      if (word === "(" && token.close != null) {
        if (/^(select|with)$/i.test(tokens[j + 1][0])) subqueries.push([token.index, tokens[token.close].index + 1]);
        j = token.close;
      } else if ([")", "union", "except", "intersect", "select"].includes(word)) {
        end = token.index;
        break;
      } else if (word === "from") from ??= token.index;
      else if (word === "where") where ??= token.index;
      else if (["order", "group", "having", "window", "limit"].includes(word)) {
        tail ??= token.index;
        if (word === "limit") limit = token.index;
      }
    }
    if (from == null) continue;
    const slice = (a, b) => {
      let part = sql.slice(a, b);
      for (const [lo, hi] of subqueries) {
        if (lo >= a && hi <= b) part = part.slice(0, lo-a) + " ".repeat(hi-lo) + part.slice(hi-a);
      }
      return part.trim();
    };
    yield {
      start: start.index, end,
      selectList: slice(start.index + 6, from).replace(/^(?:distinct|all)\s+/i, ""),
      fromSegment: slice(from + 4, where ?? tail ?? end).replace(/[()]/g, " ").trim(),
      whereClause: where == null ? "" : slice(where + 5, tail ?? end),
      limitClause: limit == null ? "" : slice(limit, end)
    };
  }
}

function scanSqlFullResultLists(source, file, lines, addedLines) {
  const SQL_KW_LIST = ["where","order","group","limit","join","left","inner","cross","right","full","natural","outer","on","using","union","except","intersect","having","window","indexed","set","values","as"];
  const SQL_KW = new Set(SQL_KW_LIST);
  const NOT_KW = `(?!(?:${SQL_KW_LIST.join("|")})(?![a-z0-9_]))`;
  const limitOneRe = /\bLIMIT\s+1(?:\s+OFFSET\s+\d+)?\s*(?:\)|$)/i;
  const QIDENT = '(?:"([a-z_][a-z0-9_]*)"|`([a-z_][a-z0-9_]*)`|\\[([a-z_][a-z0-9_]*)\\]|([a-z_][a-z0-9_]*))';
  const ALIAS_IDENT = `(?:"([a-z_][a-z0-9_]*)"|\`([a-z_][a-z0-9_]*)\`|\\[([a-z_][a-z0-9_]*)\\]|${NOT_KW}([a-z_][a-z0-9_]*))`;
  const targetTableRe = new RegExp(
    `(?:^|\\bJOIN\\s+|,\\s*)(?:${QIDENT}\\.)?(?:"(results|result_outputs)"|\`(results|result_outputs)\`|\\[(results|result_outputs)\\]|(results|result_outputs))(?![a-z0-9_])(?:\\s+(?:AS\\s+${QIDENT}|${ALIAS_IDENT})(?![a-z0-9_]))?`,
    "gi"
  );
  const pickIdent = (...groups) => groups.find(Boolean)?.toLowerCase() || null;
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const units = /\.sql$/i.test(file) ? extractRawSqlUnit(source) : extractJsStringLiterals(source);
  for (const lit of units) {
    if (!/\bSELECT\b[\s\S]*\bFROM\b[\s\S]*(?:results|result_outputs)\b/i.test(lit.value)) continue;
    const maskedSql = extractRawSqlUnit(lit.value)[0].value.replace(/'(?:''|[^'])*'/g, (m) => `'${m.slice(1, -1).replace(/[^\n]/g, " ")}'`);
    let offset = 0;
    for (const stmt of maskedSql.split(";")) {
      const stmtStartOffset = offset;
      offset += stmt.length + 1;
      for (const { start, end, selectList, fromSegment, whereClause, limitClause } of sqlSelects(stmt)) {
        const refs = [];
        targetTableRe.lastIndex = 0;
        let tm;
        while ((tm = targetTableRe.exec(fromSegment))) {
          const table = pickIdent(tm[5], tm[6], tm[7], tm[8]);
          const rawAlias = pickIdent(tm[9], tm[10], tm[11], tm[12], tm[13], tm[14], tm[15], tm[16]);
          const alias = rawAlias && !SQL_KW.has(rawAlias) ? rawAlias : null;
          if (table) refs.push({ table, alias });
        }
        if (!refs.length) continue;
        const qualifiers = [...new Set(refs.flatMap((r) => (r.alias ? [r.table, r.alias] : [r.table])))];
        const qualPattern = qualifiers.map(escapeRe).join("|");
        // Strip parenthesized function args like COUNT(*) when testing bare `*`, while preserving
        // qualified `r.*`, `r.output`, `ro.output`, and bare `output` inside expressions (e.g. COALESCE).
        const topLevelSelect = selectList.replace(/\([^()]*\)/g, "()");
        const bareStar = /(?:^|[\s,])\*(?:[\s,]|$)/.test(topLevelSelect);
        const qualStar = new RegExp(`(?:"(?:${qualPattern})"|\`(?:${qualPattern})\`|\\[(?:${qualPattern})\\]|\\b(?:${qualPattern}))\\.\\*`, "i").test(selectList);
        const qualOutput = new RegExp(`(?:"(?:${qualPattern})"|\`(?:${qualPattern})\`|\\[(?:${qualPattern})\\]|\\b(?:${qualPattern}))\\.(?:"output"|\`output\`|\\[output\\]|output\\b)`, "i").test(selectList);
        const bareOutput = /(?:^|[\s,(])(?:"output"|`output`|\[output\]|output\b)(?!\s*\()/i.test(selectList);
        if (!bareStar && !qualStar && !qualOutput && !bareOutput) continue;
        const hasMultiTable = /\bJOIN\b/i.test(fromSegment) || /,/.test(fromSegment);
        let isSingleRowWhere = false;
        if (whereClause) {
          if (!/\bOR\b/i.test(whereClause) && !/\bOR\b/i.test(fromSegment)) {
            const rhs = `(?:\\?|\\$[a-z0-9_]+|:[a-z0-9_]+|\\d+|(?:NEW|OLD)\\.[a-z_][a-z0-9_]*)`;
            const pkExprFor = (r, requireQual) => {
              const q = r.alias ? `(?:${escapeRe(r.alias)}|${escapeRe(r.table)})` : escapeRe(r.table);
              const col = r.table === "result_outputs" ? "result_id" : "id";
              const qcol = `(?:"${col}"|\`${col}\`|\\[${col}\\]|${col})`;
              const qref = `(?:"${q}"|\`${q}\`|\\[${q}\\]|\\b${q})`;
              return requireQual ? `${qref}\\.${qcol}` : `(?:${qref}\\.)?${qcol}`;
            };
            const pinned = new Set();
            const trimmedWhere = whereClause.replace(/(^|\bAND\s+)\s*\(([^()]*)\)(?=\s*(?:AND\b|$))/gi, "$1$2");
            refs.forEach((r, idx) => {
              const pk = pkExprFor(r, hasMultiTable);
              const directRe = new RegExp(`(?:^|\\bAND\\s+)(?:${pk}\\s*=\\s*${rhs}|${rhs}\\s*=\\s*${pk})(?:\\s+AND\\b|\\s*$)`, "i");
              if (directRe.test(trimmedWhere)) pinned.add(idx);
            });
            // Every joined target table (e.g. result_outputs) must also be pinned by its own PK
            // equality or linked to an already-pinned target table's PK in ON/WHERE.
            if (pinned.size > 0 && pinned.size < refs.length) {
              const linkScope = `${fromSegment} AND ${trimmedWhere}`;
              let progress = true;
              while (progress && pinned.size < refs.length) {
                progress = false;
                for (let i = 0; i < refs.length; i++) {
                  if (pinned.has(i)) continue;
                  const pkI = pkExprFor(refs[i], true);
                  for (const j of pinned) {
                    const pkJ = pkExprFor(refs[j], true);
                    const eqRe = new RegExp(`(?:\\bON\\s+|\\bAND\\s+|\\(\\s*)(?:${pkI}\\s*=\\s*${pkJ}|${pkJ}\\s*=\\s*${pkI})(?![a-z0-9_])`, "i");
                    if (eqRe.test(linkScope)) {
                      pinned.add(i);
                      progress = true;
                      break;
                    }
                  }
                }
              }
            }
            isSingleRowWhere = pinned.size === refs.length;
          }
        }
        if (isSingleRowWhere || limitOneRe.test(limitClause)) continue;
        const absStart = stmtStartOffset + start;
        const absEnd = stmtStartOffset + stmt.slice(0, end).trimEnd().length - 1;
        const startLine = lit.charLines[absStart] ?? lit.startLine;
        const endLine = lit.charLines[absEnd] ?? lit.endLine;
        let allowMarker = false;
        for (let ln = startLine; ln <= endLine; ln++) {
          if (/slop-guard:\s*allow-full-result-list/i.test(lines[ln - 1] || "")) {
            allowMarker = true;
            break;
          }
        }
        if (allowMarker) continue;
        if (addedLines) {
          let touchesAdded = false;
          for (let ln = startLine; ln <= endLine; ln++) {
            if (addedLines.has(ln)) { touchesAdded = true; break; }
          }
          if (!touchesAdded) continue;
        }
        report("full-result-list", file, startLine, lines, lit.value.slice(absStart, absEnd + 1));
      }
    }
  }
}

function scanFile(file, addedLines = null) {
  if (file === SELF || SKIP_SCAN_RE.test(file) || !fs.existsSync(file)) return;
  if (!CODE_EXT_RE.test(file) && !TEXT_EXT_RE.test(file)) return;
  const st = fs.statSync(file);
  if (!st.isFile() || st.size > 2 * 1024 * 1024) return;
  const source = fs.readFileSync(file, "utf8");
  const lines = source.split(/\r?\n/);
  if (/\.(?:[cm]?[jt]sx?|sql)$/i.test(file) && !TEST_FILE_RE.test(file)) {
    scanSqlFullResultLists(source, file, lines, null);
  }
  lines.forEach((ln, idx) => {
    const lineNo = idx + 1;
    if (SECRET_RE.test(ln) || FALLBACK_SECRET_RE.test(ln)) {
      report("hardcoded-secret", file, lineNo, lines, "[redacted - inspect file:line]");
    }
    if (
      addedLines?.has(lineNo) &&
      CRITICAL_SYNC_FILES.has(file) &&
      BARE_CATCH_RE.test(ln) &&
      !CLEANUP_CATCH_RE.test(ln)
    ) {
      report("swallowed-error", file, lineNo, lines, ln);
    }
  });
}

function getAddedLineMap(base) {
  const map = new Map();
  if (!base) return map;
  const diff = git(["diff", "-U0", `${base}...HEAD`]) ?? git(["diff", "-U0", base]) ?? "";
  let file = null;
  let lineNo = 0;
  for (const raw of diff.split(/\r?\n/)) {
    if (raw.startsWith("+++ b/")) {
      file = raw.slice(6);
      if (!map.has(file)) map.set(file, new Set());
    } else if (raw.startsWith("@@ ")) {
      const m = raw.match(/\+(\d+)/);
      lineNo = m ? Number(m[1]) : 0;
    } else if (raw.startsWith("+") && !raw.startsWith("+++") && file) {
      map.get(file).add(lineNo++);
    }
  }
  return map;
}

function checkDiffBudgets(base) {
  if (!base) return;
  const numstat = git(["diff", "--numstat", `${base}...HEAD`]) ?? git(["diff", "--numstat", base]) ?? "";
  const status = git(["diff", "--name-status", `${base}...HEAD`]) ?? git(["diff", "--name-status", base]) ?? "";
  const addedFiles = new Set(
    status.split(/\r?\n/).map((l) => l.split("\t")).filter((p) => p[0] === "A" && p[1]).map((p) => p[1]),
  );

  let netSource = 0;
  for (const row of numstat.split(/\r?\n/)) {
    const [aStr, dStr, file] = row.split("\t");
    if (!file || aStr === "-" || dStr === "-") continue;
    const added = Number(aStr) || 0;
    const deleted = Number(dStr) || 0;
    if (TEST_FILE_RE.test(file)) {
      if (added > 350) report("mock-test-dump", file, 1, [], `+${added} added test lines (limit 350)`);
      continue;
    }
    if (NON_BUDGET_RE.test(file) || file === SELF) continue;
    netSource += added - deleted;
    if (addedFiles.has(file) && CODE_EXT_RE.test(file) && added > 600) {
      report("monster-new-code", file, 1, [], `new file has ${added} lines (limit 600)`);
    }
  }

  if (isFixPr()) {
    if (netSource > 300) {
      report("oversized-fix-diff", ".", 1, [], `+${netSource} net source lines on a fix branch (CI cap 300)`, "error");
    } else if (netSource > 150) {
      report("oversized-fix-diff", ".", 1, [], `+${netSource} net source lines on a fix branch (warn threshold 150)`, "warn");
    }
  }
}

const { values } = parseArgs({
  options: {
    full: { type: "boolean", default: false },
    base: { type: "string" },
    json: { type: "boolean", default: false },
  },
  strict: false,
});

const base = values.base || defaultBaseRef();
let filesToScan = [];
if (values.full || !base) {
  const tracked = git(["ls-files"]) || "";
  const untracked = git(["ls-files", "--others", "--exclude-standard"]) || "";
  filesToScan = [...new Set([...tracked.split(/\r?\n/), ...untracked.split(/\r?\n/)].filter(Boolean))];
} else {
  const changed = git(["diff", "--name-only", "--diff-filter=ACMR", `${base}...HEAD`]) ?? git(["diff", "--name-only", "--diff-filter=ACMR", base]) ?? "";
  const untracked = git(["ls-files", "--others", "--exclude-standard"]) || "";
  filesToScan = [...new Set([...changed.split(/\r?\n/), ...untracked.split(/\r?\n/)].filter(Boolean))];
}

const addedLineMap = getAddedLineMap(base);
for (const file of filesToScan) scanFile(file, addedLineMap.get(file) || null);
checkFeatureMap();
checkRuleFiles();
checkDiffBudgets(base);

const errors = findings.filter((f) => f.severity === "error");
const warns = findings.filter((f) => f.severity !== "error");
const elapsedMs = Math.round(performance.now() - started);

if (values.json) {
  console.log(JSON.stringify({ ok: errors.length === 0, elapsedMs, errors, warns }, null, 2));
} else if (findings.length === 0) {
  console.log(`slop-guard PASS (${filesToScan.length} files, ${elapsedMs}ms)`);
} else {
  for (const f of findings) {
    console.error(`[${f.severity.toUpperCase()}] ${f.rule} ${f.file}:${f.line} - ${f.code}\n  fix: ${f.advice}`);
  }
  console.error(`slop-guard ${errors.length ? "FAIL" : "PASS with warnings"} (${errors.length} errors, ${warns.length} warnings, ${elapsedMs}ms)`);
}

process.exit(errors.length > 0 ? 1 : 0);
