/**
 * Zero-dependency TypeScript / TSX lexical & structural scanner.
 * Extracts long functions (>= 200 LOC), React hook calls (useState/useRef/useEffect), and internal imports.
 */
const EXPR_START_KW = new Set([
  "return", "throw", "case", "default", "yield", "await", "typeof", "void", "delete", "in", "of", "instanceof", "new", "else", "do", "export",
]);
const EXPR_START_PUNC = new Set([
  "(", "[", "{", ",", ";", ":", "=", "?", "!", "~", "+", "-", "*", "%", "**", "&", "|", "^", "&&", "||", "??",
  "==", "===", "!=", "!==", "<", "<=", ">", ">=", "<<", ">>", ">>>", "=>", "...",
  "+=", "-=", "*=", "/=", "%=", "&&=", "||=", "??=", "&=", "|=", "^=",
]);
const NON_METHOD_KW = new Set([
  "if", "for", "while", "switch", "catch", "function", "return", "typeof", "new", "delete", "void", "throw",
  "case", "else", "do", "try", "finally", "import", "export", "class", "interface", "type", "enum", "with",
  "yield", "await", "in", "of", "instanceof", "extends", "implements", "super",
]);
const METHOD_MODIFIERS = new Set(["async", "static", "public", "private", "protected", "readonly", "override", "abstract", "get", "set", "declare"]);
const BRANCH_KW = new Set(["if", "for", "while", "do", "switch", "case", "catch"]);
const STMT_KW = new Set(["const", "let", "var", "function", "return", "export", "import", "if", "for", "while", "switch", "try", "class", "type", "interface"]);
const MULTI_PUNCS = [
  "...", "===", "!==", ">>>", "&&=", "||=", "??=", "<<=", ">>=", "**=",
  "=>", "&&", "||", "??", "?.", "==", "!=", "<=", ">=", "++", "--",
  "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<", ">>", "**",
];

function isIdentStart(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c >= 128;
}
function isIdentPart(ch) {
  const c = ch.charCodeAt(0);
  return isIdentStart(ch) || (c >= 48 && c <= 57);
}
const isWs = (ch) => ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
const canStartExpr = (prev) => !prev || (prev.type === "punc" ? EXPR_START_PUNC.has(prev.value) : prev.type === "id" && EXPR_START_KW.has(prev.value));

function looksLikeJsxStart(src, pos, prev) {
  if (!canStartExpr(prev)) return false;
  const next = src[pos + 1];
  if (!next) return false;
  if (next === ">") return true;
  if (!isIdentStart(next)) return false;
  let j = pos + 1;
  while (j < src.length && (isIdentPart(src[j]) || src[j] === "." || src[j] === "-" || src[j] === ":")) j++;
  const tagName = src.slice(pos + 1, j);
  let k = j;
  while (k < src.length && isWs(src[k])) k++;
  const after = src[k];
  if ((tagName === "const" && k > j && isIdentStart(src[k] || "")) || after === "," || after === "=") return false;
  if (src.slice(k, k + 7) === "extends" && !isIdentPart(src[k + 7] || " ")) return false;
  if (after === ">") {
    let m = k + 1;
    while (m < src.length && isWs(src[m])) m++;
    if (src[m] === "(") {
      let depth = 0, p = m;
      while (p < src.length) {
        if (src[p] === "(") depth++;
        else if (src[p] === ")" && --depth === 0) { p++; break; }
        p++;
      }
      while (p < src.length && isWs(src[p])) p++;
      if (src.startsWith("=>", p)) return false;
    }
    return true;
  }
  return (after === "/" && src[k + 1] === ">") || (k > j && (isIdentStart(after || "") || after === "{")) || after === "<";
}

function tryScanRegex(src, pos, startLine) {
  for (let i = pos + 1, inClass = false; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\n" || ch === "\r") return null;
    if (ch === "\\") { i++; continue; }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      i++;
      while (i < src.length && isIdentPart(src[i])) i++;
      return { end: i, line: startLine };
    }
  }
  return null;
}

function scanQuoted(src, pos, quote, startLine, isTpl = false) {
  let i = pos, line = startLine, val = "";
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      if (src[i + 1] === "\n") line++;
      else if (src[i + 1] === "\r") { line++; if (!isTpl && src[i + 2] === "\n") i++; }
      val += src[i + 1] || "";
      i += 2;
      continue;
    }
    if (ch === quote) return { end: i + 1, line, ended: true, value: val };
    if (isTpl && ch === "$" && src[i + 1] === "{") return { end: i + 2, line, ended: false, value: val };
    if (ch === "\n") line++;
    val += ch;
    i++;
  }
  return { end: i, line, ended: true, value: val };
}

export function tokenizeTS(src, isTsx = false) {
  const tokens = [], stack = [{ kind: "code" }];
  let i = 0, line = 1, prev = null;
  const push = (type, value, tokLine, endLine = tokLine) => (prev = { type, value, line: tokLine, endLine }, tokens.push(prev), prev);
  const skipComment = () => {
    if (src[i] === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i++;
      return true;
    }
    if (src[i] === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) { if (src[i] === "\n") line++; i++; }
      i += 2;
      return true;
    }
    return false;
  };
  const openJsx = () => {
    if (src[i + 1] === ">") { push("jsx_open", "<>", line); stack.push({ kind: "jsx_children" }); i += 2; return true; }
    if (!isIdentStart(src[i + 1] || "")) return false;
    const openLine = line;
    i++;
    while (i < src.length && (isIdentPart(src[i]) || src[i] === "." || src[i] === "-" || src[i] === ":")) i++;
    push("jsx_open", "<tag", openLine);
    stack.push({ kind: "jsx_tag", genericDepth: 0 });
    return true;
  };
  const pushTemplate = (fromIdx) => {
    const startLine = line, res = scanQuoted(src, fromIdx, "`", line, true);
    line = res.line; i = res.end;
    push("tpl", res.value, startLine, line);
    if (!res.ended) { stack.push({ kind: "template", braceDepth: 0 }); push("punc", "${", line); }
  };

  while (i < src.length) {
    const top = stack[stack.length - 1], ch = src[i];
    if (top.kind === "jsx_children") {
      if (ch === "{") { push("punc", "{", line); stack.push({ kind: "jsx_expr", braceDepth: 0 }); i++; continue; }
      if (ch === "<") {
        if (src[i + 1] === "/") {
          const closeLine = line;
          i += 2;
          while (i < src.length && src[i] !== ">") { if (src[i] === "\n") line++; i++; }
          if (src[i] === ">") i++;
          stack.pop();
          push("jsx_close", "</>", closeLine, line);
          continue;
        }
        if (openJsx()) continue;
      }
      if (ch === "\n") line++;
      i++;
      continue;
    }

    if (ch === " " || ch === "\t" || ch === "\r") { i++; continue; }
    if (ch === "\n") { line++; i++; continue; }
    if (skipComment()) continue;

    if (top.kind === "jsx_tag") {
      if (ch === "<") { top.genericDepth++; i++; }
      else if (ch === ">") { if (top.genericDepth > 0) top.genericDepth--; else top.kind = "jsx_children"; i++; }
      else if (ch === "/" && src[i + 1] === ">" && top.genericDepth === 0) { stack.pop(); push("jsx_close", "/>", line); i += 2; }
      else if (ch === "{") { push("punc", "{", line); stack.push({ kind: "jsx_expr", braceDepth: 0 }); i++; }
      else if (ch === '"' || ch === "'") { const res = scanQuoted(src, i + 1, ch, line); line = res.line; i = res.end; }
      else i++;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const startLine = line, res = scanQuoted(src, i + 1, ch, line);
      line = res.line; i = res.end;
      push("str", res.value, startLine, line);
      continue;
    }
    if (ch === "`") { pushTemplate(i + 1); continue; }
    if (ch === "}") {
      if (top.kind === "template" && top.braceDepth === 0) { stack.pop(); pushTemplate(i + 1); continue; }
      if (top.kind === "jsx_expr" && top.braceDepth === 0) { stack.pop(); push("punc", "}", line); i++; continue; }
      if (top.braceDepth > 0) top.braceDepth--;
      push("punc", "}", line); i++; continue;
    }
    if (ch === "{") {
      if (top.kind === "template" || top.kind === "jsx_expr") top.braceDepth++;
      push("punc", "{", line); i++; continue;
    }
    if (isTsx && ch === "<" && looksLikeJsxStart(src, i, prev) && openJsx()) continue;
    if (ch === "/" && canStartExpr(prev)) {
      const re = tryScanRegex(src, i, line);
      if (re) { push("regex", "/re/", line); i = re.end; continue; }
    }
    if ((ch >= "0" && ch <= "9") || (ch === "." && src[i + 1] >= "0" && src[i + 1] <= "9")) {
      const start = i++;
      while (i < src.length && (isIdentPart(src[i]) || src[i] === ".")) i++;
      push("num", src.slice(start, i), line);
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i++;
      while (i < src.length && isIdentPart(src[i])) i++;
      push("id", src.slice(start, i), line);
      continue;
    }
    const matched = MULTI_PUNCS.find((op) => src.startsWith(op, i));
    if (matched) { push("punc", matched, line); i += matched.length; continue; }
    push("punc", ch, line); i++;
  }
  return tokens;
}

function buildPairMap(tokens) {
  const pairs = new Int32Array(tokens.length).fill(-1), stack = [];
  const openFor = { "}": "{", ")": "(", "]": "[" };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== "punc") continue;
    if (t.value === "{" || t.value === "(" || t.value === "[") stack.push(i);
    else if (openFor[t.value]) {
      for (let s = stack.length - 1; s >= 0; s--) {
        if (tokens[stack[s]].value === openFor[t.value]) {
          const open = stack[s];
          stack.length = s;
          pairs[open] = i; pairs[i] = open;
          break;
        }
      }
    }
  }
  return pairs;
}

function skipTypeArgs(tokens, idx) {
  if (tokens[idx]?.type !== "punc" || tokens[idx].value !== "<") return idx;
  let depth = 0;
  for (let i = idx; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== "punc") continue;
    if (t.value === "<") depth++;
    else if (t.value === ">" || t.value === ">>" || t.value === ">>>") {
      depth -= t.value.length;
      if (depth <= 0) return i + 1;
    } else if ((t.value === ";" || t.value === "{" || t.value === "}") && depth === 0) return idx;
  }
  return idx;
}

function rewindAngles(tokens, idx) {
  let depth = 1, g = idx - 1;
  while (g >= 0 && depth > 0) {
    if (tokens[g].type === "punc") {
      if (tokens[g].value === ">") depth++;
      else if (tokens[g].value === "<") depth--;
    }
    g--;
  }
  return depth === 0 ? g + 1 : -1;
}

function skipOptionalReturnType(tokens, pairs, idx, stopAtArrow) {
  if (tokens[idx]?.type !== "punc" || tokens[idx].value !== ":") return idx;
  let i = idx + 1, angle = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.type === "punc") {
      if (t.value === "(" || t.value === "[" || t.value === "{") {
        if (!stopAtArrow && angle === 0 && t.value === "{") {
          const close = pairs[i], after = close > i ? tokens[close + 1] : null;
          if (after?.type === "punc" && "{|&[=>".includes(after.value)) { i = close + 1; continue; }
          return i;
        }
        if (pairs[i] > i) { i = pairs[i] + 1; continue; }
      }
      if (t.value === "<") { angle++; i++; continue; }
      if (t.value === ">" || t.value === ">>") { angle = Math.max(0, angle - t.value.length); i++; continue; }
      if (stopAtArrow && angle === 0 && t.value === "=>") return i;
      if (angle === 0 && (t.value === ";" || t.value === "=")) return idx;
    }
    i++;
  }
  return idx;
}

function inferAssignedName(tokens, pairs, startIdx) {
  const prev = tokens[startIdx - 1];
  if (!prev) return null;
  if (prev.type === "punc" && prev.value === "=") {
    let j = startIdx - 2;
    if (j >= 0 && tokens[j].type !== "id") {
      for (let k = j; k >= 0; k--) {
        const tk = tokens[k];
        if (tk.type === "punc" && (tk.value === ")" || tk.value === "]" || tk.value === "}") && pairs[k] >= 0) { k = pairs[k]; continue; }
        if (tk.type === "punc" && tk.value === ":") { j = k - 1; break; }
        if (tk.type === "punc" && (tk.value === ";" || tk.value === "{")) break;
      }
    }
    for (let k = j; k >= Math.max(0, j - 16); k--) {
      if (tokens[k].type === "punc" && tokens[k].value === ":" && k > 0 && tokens[k - 1].type === "id") return tokens[k - 1].value;
      if (tokens[k].type === "punc" && (tokens[k].value === ";" || tokens[k].value === "{" || tokens[k].value === "=")) break;
    }
    return tokens[j]?.type === "id" ? tokens[j].value : null;
  }
  if (prev.type === "punc" && prev.value === ":") {
    const k = tokens[startIdx - 2];
    return k && (k.type === "id" || k.type === "str") ? k.value : null;
  }
  if (prev.type === "punc" && prev.value === "(") {
    let calleeStart = startIdx - 2;
    if (tokens[calleeStart]?.type === "punc" && tokens[calleeStart].value === ">") {
      const start = rewindAngles(tokens, calleeStart);
      if (start >= 0) calleeStart = start - 1;
    }
    const calleeName = tokens[calleeStart]?.type === "id" ? tokens[calleeStart].value : null;
    let chainStart = calleeStart;
    while (chainStart >= 2 && tokens[chainStart - 1]?.value === "." && tokens[chainStart - 2]?.type === "id") chainStart -= 2;
    if (tokens[chainStart - 1]?.type === "punc" && tokens[chainStart - 1].value === "=") {
      const assigned = inferAssignedName(tokens, pairs, chainStart);
      if (assigned) return assigned;
    }
    return calleeName ? `${calleeName}()` : null;
  }
  return null;
}

function countBranches(tokens, fromIdx, toIdx) {
  let branches = 0;
  for (let i = fromIdx; i <= toIdx; i++) {
    const t = tokens[i], prev = tokens[i - 1], next = tokens[i + 1];
    if (t.type === "id" && BRANCH_KW.has(t.value)) {
      if ((prev?.type === "punc" && prev.value === ".") || (next?.type === "punc" && next.value === ":" && t.value !== "case")) continue;
      branches++;
    } else if (t.type === "punc" && t.value === "?") {
      if (next?.type === "punc" && (next.value === ":" || next.value === "," || next.value === ")")) continue;
      branches++;
    }
  }
  return branches;
}

function findArrowParamStart(tokens, pairs, arrowIdx) {
  let i = arrowIdx - 1;
  if (i < 0) return -1;
  if (tokens[i].type === "id") {
    const p = tokens[i - 1];
    if (!(p?.type === "punc" && ":|&.[<".includes(p.value))) return p?.type === "id" && p.value === "async" ? i - 1 : i;
  }
  let parenClose = -1;
  if (tokens[i].type === "punc" && tokens[i].value === ")" && pairs[i] >= 0) {
    const open = pairs[i];
    if (tokens[open - 1]?.type === "punc" && tokens[open - 1].value === ":" && tokens[open - 2]?.type === "punc" && tokens[open - 2].value === ")") i = open - 2;
    else parenClose = i;
  }
  if (parenClose === -1) {
    for (let angle = 0, k = i; k >= 0; k--) {
      const tk = tokens[k];
      if (tk.type !== "punc") continue;
      if ((tk.value === ")" || tk.value === "]" || tk.value === "}") && pairs[k] >= 0) { k = pairs[k]; continue; }
      if (tk.value === ">" || tk.value === ">>") { angle += tk.value.length; continue; }
      if (tk.value === "<") { angle = Math.max(0, angle - 1); continue; }
      if (angle === 0 && tk.value === ":") {
        if (k > 0 && tokens[k - 1].type === "punc" && tokens[k - 1].value === ")") { parenClose = k - 1; break; }
        return -1;
      }
      if (angle === 0 && (tk.value === ";" || tk.value === "{" || tk.value === "=")) return -1;
    }
  }
  if (parenClose < 0 || pairs[parenClose] < 0) return -1;
  let start = pairs[parenClose];
  if (start > 0 && tokens[start - 1].type === "punc" && tokens[start - 1].value === ">") {
    const gStart = rewindAngles(tokens, start - 1);
    if (gStart >= 0) start = gStart;
  }
  return start > 0 && tokens[start - 1].type === "id" && tokens[start - 1].value === "async" ? start - 1 : start;
}

function findArrowBodyEnd(tokens, pairs, bodyStart, paramStart) {
  const first = tokens[bodyStart];
  if (!first) return -1;
  if (tokens[paramStart - 1]?.type === "punc" && tokens[paramStart - 1].value === ":" && tokens[paramStart - 2]?.type === "punc" && tokens[paramStart - 2].value === ")") return -1;
  if (first.type === "punc" && first.value === "{") return pairs[bodyStart];

  let i = bodyStart, jsxDepth = 0, ternaryDepth = 0, lastValid = -1;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.type === "jsx_open") { jsxDepth++; lastValid = i++; continue; }
    if (t.type === "jsx_close") { jsxDepth = Math.max(0, jsxDepth - 1); lastValid = i++; continue; }
    if (jsxDepth === 0 && t.type === "punc") {
      if (t.value === "?") { ternaryDepth++; lastValid = i++; continue; }
      if (t.value === ":") { if (ternaryDepth > 0) { ternaryDepth--; lastValid = i++; continue; } break; }
      if (t.value === "{") {
        const prev = lastValid >= 0 ? tokens[lastValid] : null;
        if (prev && (prev.type === "id" || (prev.type === "punc" && (prev.value === ">" || prev.value === "]")))) return -1;
        if (pairs[i] < 0) break;
        lastValid = pairs[i]; i = pairs[i] + 1; continue;
      }
      if (t.value === "(" || t.value === "[") {
        if (pairs[i] < 0) break;
        lastValid = pairs[i]; i = pairs[i] + 1; continue;
      }
      if (",;)]}".includes(t.value)) break;
    }
    if (jsxDepth === 0 && lastValid >= 0 && t.line > tokens[lastValid].endLine && t.type === "id" && STMT_KW.has(t.value)) break;
    lastValid = i++;
  }
  return lastValid;
}

function extractFunctions(tokens, pairs, minLines) {
  const funcs = [], claimedBodies = new Set();
  const record = (name, displayName, startIdx, endTok, bStart, bEnd) => {
    const startLine = tokens[startIdx].line, endLine = tokens[endTok].endLine, loc = endLine - startLine + 1;
    if (loc >= minLines) funcs.push({ name, displayName, line: startLine, endLine, loc, branches: countBranches(tokens, bStart, bEnd) });
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === "id" && t.value === "function") {
      if (tokens[i - 1]?.type === "punc" && tokens[i - 1].value === ".") continue;
      const startIdx = tokens[i - 1]?.type === "id" && tokens[i - 1].value === "async" ? i - 1 : i;
      let k = i + 1;
      if (tokens[k]?.type === "punc" && tokens[k].value === "*") k++;
      const explicitName = tokens[k]?.type === "id" ? tokens[k++].value : null;
      k = skipTypeArgs(tokens, k);
      if (tokens[k]?.type !== "punc" || tokens[k].value !== "(" || pairs[k] < 0) continue;
      k = skipOptionalReturnType(tokens, pairs, pairs[k] + 1, false);
      if (tokens[k]?.type !== "punc" || tokens[k].value !== "{" || pairs[k] < 0) continue;
      claimedBodies.add(k);
      const displayName = explicitName || inferAssignedName(tokens, pairs, startIdx) || "fn";
      record(explicitName || displayName, displayName, startIdx, pairs[k], k + 1, pairs[k] - 1);
    } else if (t.type === "punc" && t.value === "=>") {
      const startIdx = findArrowParamStart(tokens, pairs, i);
      if (startIdx < 0) continue;
      const bodyStart = i + 1, bodyEnd = findArrowBodyEnd(tokens, pairs, bodyStart, startIdx);
      if (bodyEnd < 0) continue;
      if (tokens[bodyStart]?.value === "{") claimedBodies.add(bodyStart);
      const displayName = inferAssignedName(tokens, pairs, startIdx) || "fn";
      record(displayName, displayName, startIdx, bodyEnd, bodyStart, bodyEnd);
    } else if (t.type === "id" && !NON_METHOD_KW.has(t.value)) {
      const prev = tokens[i - 1];
      const validPrev = !prev || (prev.type === "punc" && "{;},*".includes(prev.value)) || (prev.type === "id" && METHOD_MODIFIERS.has(prev.value));
      if (!validPrev) continue;
      let k = skipTypeArgs(tokens, i + 1);
      if (tokens[k]?.type !== "punc" || tokens[k].value !== "(" || pairs[k] < 0) continue;
      k = skipOptionalReturnType(tokens, pairs, pairs[k] + 1, false);
      if (tokens[k]?.type !== "punc" || tokens[k].value !== "{" || claimedBodies.has(k) || pairs[k] < 0) continue;
      let startIdx = i;
      while (startIdx > 0 && tokens[startIdx - 1].type === "id" && METHOD_MODIFIERS.has(tokens[startIdx - 1].value)) startIdx--;
      record(t.value, t.value, startIdx, pairs[k], k + 1, pairs[k] - 1);
    }
  }
  return funcs;
}

function extractHooks(tokens, pairs) {
  const names = new Map([["useState", "states"], ["useRef", "refs"], ["useEffect", "effects"]]);
  const counts = { states: 0, refs: 0, effects: 0 };
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type === "id" && tokens[i].value === "import") {
      let j = i + 1;
      if (tokens[j]?.type === "id" && tokens[j].value === "type") continue;
      while (j < tokens.length && tokens[j].value !== ";" && tokens[j].value !== "from") {
        if (tokens[j].type === "punc" && tokens[j].value === "{" && pairs[j] > j) {
          for (let k = j + 1; k < pairs[j]; k++) {
            if (tokens[k].type === "id" && names.has(tokens[k].value) && tokens[k + 1]?.type === "id" && tokens[k + 1].value === "as" && tokens[k + 2]?.type === "id") {
              names.set(tokens[k + 2].value, names.get(tokens[k].value));
            }
          }
          j = pairs[j];
        }
        j++;
      }
    }
  }
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i], field = t.type === "id" && names.get(t.value);
    if (!field || (tokens[i - 1]?.type === "id" && tokens[i - 1].value === "function")) continue;
    const after = skipTypeArgs(tokens, i + 1);
    if (tokens[after]?.type === "punc" && tokens[after].value === "(") counts[field]++;
  }
  return counts;
}

function isRuntimeClause(tokens, pairs, start, end) {
  let j = start;
  if (tokens[j]?.type === "id" && tokens[j].value === "type" && !(tokens[j + 1]?.type === "id" && tokens[j + 1].value === "from")) return false;
  for (; j < end; j++) {
    const tk = tokens[j];
    if (tk.type === "punc" && tk.value === "{" && pairs[j] > j) {
      let atItem = true;
      for (let k = j + 1; k < pairs[j]; k++) {
        const it = tokens[k];
        if (it.type === "punc" && it.value === ",") { atItem = true; continue; }
        if (!atItem) continue;
        atItem = false;
        if (it.type === "id" && it.value === "type" && tokens[k + 1]?.type === "id" && tokens[k + 1].value !== "as" && tokens[k + 1].value !== ",") { k++; continue; }
        if (it.type === "id") return true;
      }
      j = pairs[j];
    } else if (tk.type === "id" || (tk.type === "punc" && tk.value === "*")) return true;
  }
  return false;
}

function extractImports(tokens, pairs) {
  const specs = [], runtimeSpecs = [];
  const push = (spec, isRuntime) => { specs.push(spec); if (isRuntime) runtimeSpecs.push(spec); };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== "id") continue;
    if (t.value === "import") {
      if (tokens[i + 1]?.type === "punc" && tokens[i + 1].value === "(") {
        const arg = tokens[i + 2], next = tokens[i + 3];
        if (arg?.type === "str" || (arg?.type === "tpl" && next?.type === "punc" && (next.value === ")" || next.value === ","))) push(arg.value, true);
      } else if (tokens[i + 1]?.type === "str") {
        push(tokens[i + 1].value, true);
      } else {
        for (let j = i + 1; j < tokens.length; j++) {
          if (tokens[j].type === "punc" && tokens[j].value === "{" && pairs[j] > j) { j = pairs[j]; continue; }
          if (tokens[j].type === "id" && tokens[j].value === "from" && tokens[j + 1]?.type === "str") {
            push(tokens[j + 1].value, isRuntimeClause(tokens, pairs, i + 1, j));
            break;
          }
          if (tokens[j].type === "punc" && (tokens[j].value === ";" || tokens[j].value === "=")) break;
        }
      }
    } else if (t.value === "export") {
      let j = i + 1;
      const typeExport = tokens[j]?.type === "id" && tokens[j].value === "type";
      if (typeExport) j++;
      if (tokens[j]?.type === "punc" && tokens[j].value === "*") {
        j += tokens[j + 1]?.type === "id" && tokens[j + 1].value === "as" ? 3 : 1;
        if (tokens[j]?.type === "id" && tokens[j].value === "from" && tokens[j + 1]?.type === "str") push(tokens[j + 1].value, !typeExport);
      } else if (tokens[j]?.type === "punc" && tokens[j].value === "{" && pairs[j] > j) {
        const close = pairs[j];
        if (tokens[close + 1]?.type === "id" && tokens[close + 1].value === "from" && tokens[close + 2]?.type === "str") {
          push(tokens[close + 2].value, !typeExport && isRuntimeClause(tokens, pairs, j, close + 1));
        }
      }
    }
  }
  return { specs, runtimeSpecs };
}

export function analyzeTsSource(filePath, text, { minFuncLines = 200 } = {}) {
  const tokens = tokenizeTS(text, filePath.endsWith(".tsx") || filePath.endsWith(".jsx"));
  const pairs = buildPairMap(tokens);
  const hooks = extractHooks(tokens, pairs);
  const { specs, runtimeSpecs } = extractImports(tokens, pairs);
  return { functions: extractFunctions(tokens, pairs, minFuncLines), branches: countBranches(tokens, 0, tokens.length - 1), ...hooks, imports: specs, runtimeImports: runtimeSpecs };
}
