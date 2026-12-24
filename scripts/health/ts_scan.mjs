/**
 * Zero-dependency TypeScript / TSX lexical & structural scanner.
 * Extracts:
 *  - Long functions (>= 200 physical lines) with stable keys and branch counts
 *  - React hook calls (useState / useEffect, including aliases, generics, namespaces)
 *  - Internal relative / alias import & re-export specifiers
 *
 * Designed to run fast in CI without `node_modules` installed.
 */

const EXPR_START_KW = new Set([
  "return", "throw", "case", "default", "yield", "await", "typeof", "void",
  "delete", "in", "of", "instanceof", "new", "else", "do", "export",
]);

const EXPR_START_PUNC = new Set([
  "(", "[", "{", ",", ";", ":", "=", "?", "!", "~", "+", "-", "*", "%",
  "**", "&", "|", "^", "&&", "||", "??", "==", "===", "!=", "!==",
  "<", "<=", ">", ">=", "<<", ">>", ">>>", "=>", "...",
  "+=", "-=", "*=", "/=", "%=", "&&=", "||=", "??=", "&=", "|=", "^=",
]);

const NON_METHOD_KW = new Set([
  "if", "for", "while", "switch", "catch", "function", "return", "typeof",
  "new", "delete", "void", "throw", "case", "else", "do", "try", "finally",
  "import", "export", "class", "interface", "type", "enum", "with", "yield",
  "await", "in", "of", "instanceof", "extends", "implements", "super",
]);

const METHOD_MODIFIERS = new Set([
  "async", "static", "public", "private", "protected", "readonly", "override",
  "abstract", "get", "set", "declare",
]);

const BRANCH_KW = new Set(["if", "for", "while", "do", "switch", "case", "catch"]);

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

function canStartExpr(prev) {
  if (!prev) return true;
  if (prev.type === "punc") return EXPR_START_PUNC.has(prev.value);
  if (prev.type === "id") return EXPR_START_KW.has(prev.value);
  return false;
}

function looksLikeJsxStart(src, pos, prev) {
  if (!canStartExpr(prev)) return false;
  const next = src[pos + 1];
  if (!next) return false;
  if (next === ">") return true; // JSX Fragment <>
  if (!isIdentStart(next)) return false;

  // Read tag name (e.g. div, Foo.Bar, svg:path)
  let j = pos + 1;
  while (j < src.length && (isIdentPart(src[j]) || src[j] === "." || src[j] === "-" || src[j] === ":")) {
    j++;
  }
  const tagName = src.slice(pos + 1, j);
  // Skip whitespace
  let k = j;
  while (k < src.length && (src[k] === " " || src[k] === "\t" || src[k] === "\r" || src[k] === "\n")) k++;
  const after = src[k];

  // `<const T,>(` or `<T,>(` or `<T extends ...>(` or `<T = ...>(` are generic arrow functions in TSX
  if (tagName === "const" && k > j && isIdentStart(src[k] || "")) return false;
  if (after === "," || after === "=") return false;
  if (src.slice(k, k + 7) === "extends" && !isIdentPart(src[k + 7] || " ")) return false;

  // Valid continuation after tag name: `>`, `/>`, whitespace + attr/spread/`>`/`/>`, or `<` (generic JSX)
  if (after === ">") {
    // Disambiguate `<T>(...) => ...` generic function type from JSX `<T>(...)`
    let m = k + 1;
    while (m < src.length && (src[m] === " " || src[m] === "\t" || src[m] === "\r" || src[m] === "\n")) m++;
    if (src[m] === "(") {
      let depth = 0;
      let p = m;
      while (p < src.length) {
        if (src[p] === "(") depth++;
        else if (src[p] === ")") {
          depth--;
          if (depth === 0) { p++; break; }
        }
        p++;
      }
      while (p < src.length && (src[p] === " " || src[p] === "\t" || src[p] === "\r" || src[p] === "\n")) p++;
      if (src.startsWith("=>", p)) return false;
    }
    return true;
  }
  if (after === "/" && src[k + 1] === ">") return true;
  if (k > j && (isIdentStart(after || "") || after === "{")) return true;
  // Generic JSX component `<Table<Row> ...>`
  if (after === "<") return true;
  return false;
}

function tryScanRegex(src, pos, startLine) {
  let i = pos + 1;
  let inClass = false;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\n" || ch === "\r") return null; // Regex literal cannot span unescaped newline
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      i++;
      while (i < src.length && isIdentPart(src[i])) i++;
      return { end: i, line: startLine };
    }
    i++;
  }
  return null;
}

function scanString(src, pos, quote, startLine) {
  let i = pos + 1;
  let line = startLine;
  let val = "";
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      if (src[i + 1] === "\n") line++;
      else if (src[i + 1] === "\r") {
        line++;
        if (src[i + 2] === "\n") i++;
      }
      val += src[i + 1] || "";
      i += 2;
      continue;
    }
    if (ch === quote) {
      return { end: i + 1, line, value: val };
    }
    if (ch === "\n") line++;
    val += ch;
    i++;
  }
  return { end: i, line, value: val };
}

function scanTemplatePart(src, pos, startLine) {
  let i = pos;
  let line = startLine;
  let val = "";
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      if (src[i + 1] === "\n") line++;
      val += src[i + 1] || "";
      i += 2;
      continue;
    }
    if (ch === "`") {
      return { end: i + 1, line, ended: true, value: val };
    }
    if (ch === "$" && src[i + 1] === "{") {
      return { end: i + 2, line, ended: false, value: val };
    }
    if (ch === "\n") line++;
    val += ch;
    i++;
  }
  return { end: i, line, ended: true, value: val };
}

/**
 * Tokenize TypeScript or TSX source into a flat token stream while accurately
 * skipping comments, strings, template literals, regexes, and JSX text nodes.
 */
export function tokenizeTS(src, isTsx = false) {
  const tokens = [];
  const stack = [{ kind: "code" }];
  let i = 0;
  let line = 1;
  let prev = null;

  const push = (type, value, tokLine, endLine = tokLine) => {
    const t = { type, value, line: tokLine, endLine };
    tokens.push(t);
    prev = t;
    return t;
  };

  while (i < src.length) {
    const top = stack[stack.length - 1];

    // Inside JSX children: raw text until `{` or `<`
    if (top.kind === "jsx_children") {
      const ch = src[i];
      if (ch === "{") {
        push("punc", "{", line);
        stack.push({ kind: "jsx_expr", braceDepth: 0 });
        i++;
        continue;
      }
      if (ch === "<") {
        if (src[i + 1] === "/") {
          // Closing JSX tag `</...>`
          const closeLine = line;
          i += 2;
          while (i < src.length && src[i] !== ">") {
            if (src[i] === "\n") line++;
            i++;
          }
          if (src[i] === ">") i++;
          stack.pop();
          push("jsx_close", "</>", closeLine, line);
          continue;
        }
        if (src[i + 1] === ">") {
          push("jsx_open", "<>", line);
          stack.push({ kind: "jsx_children" });
          i += 2;
          continue;
        }
        if (isIdentStart(src[i + 1] || "")) {
          const openLine = line;
          i++;
          while (i < src.length && (isIdentPart(src[i]) || src[i] === "." || src[i] === "-" || src[i] === ":")) {
            i++;
          }
          push("jsx_open", "<tag", openLine);
          stack.push({ kind: "jsx_tag", genericDepth: 0 });
          continue;
        }
      }
      if (ch === "\n") line++;
      i++;
      continue;
    }

    // Inside JSX opening tag attributes: `<Comp<T> a="b" c={expr} />`
    if (top.kind === "jsx_tag") {
      const ch = src[i];
      if (ch === " " || ch === "\t" || ch === "\r") { i++; continue; }
      if (ch === "\n") { line++; i++; continue; }
      if (ch === "/" && src[i + 1] === "/") {
        i += 2;
        while (i < src.length && src[i] !== "\n") i++;
        continue;
      }
      if (ch === "/" && src[i + 1] === "*") {
        i += 2;
        while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
          if (src[i] === "\n") line++;
          i++;
        }
        i += 2;
        continue;
      }
      if (ch === "<") {
        top.genericDepth++;
        i++;
        continue;
      }
      if (ch === ">") {
        if (top.genericDepth > 0) {
          top.genericDepth--;
          i++;
          continue;
        }
        top.kind = "jsx_children";
        i++;
        continue;
      }
      if (ch === "/" && src[i + 1] === ">" && top.genericDepth === 0) {
        stack.pop();
        push("jsx_close", "/>", line);
        i += 2;
        continue;
      }
      if (ch === "{") {
        push("punc", "{", line);
        stack.push({ kind: "jsx_expr", braceDepth: 0 });
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const res = scanString(src, i, ch, line);
        line = res.line;
        i = res.end;
        continue;
      }
      i++;
      continue;
    }

    // Code / template expression / jsx_expr modes
    const ch = src[i];
    if (ch === " " || ch === "\t" || ch === "\r") { i++; continue; }
    if (ch === "\n") { line++; i++; continue; }

    // Comments
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") line++;
        i++;
      }
      i += 2;
      continue;
    }

    // Strings
    if (ch === '"' || ch === "'") {
      const startLine = line;
      const res = scanString(src, i, ch, line);
      line = res.line;
      i = res.end;
      push("str", res.value, startLine, line);
      continue;
    }

    // Template literals
    if (ch === "`") {
      const startLine = line;
      const res = scanTemplatePart(src, i + 1, line);
      line = res.line;
      i = res.end;
      push("tpl", res.value, startLine, line);
      if (!res.ended) {
        stack.push({ kind: "template", braceDepth: 0 });
        push("punc", "${", line);
      }
      continue;
    }

    // Closing brace in template `${...}` or JSX `{...}`
    if (ch === "}") {
      if (top.kind === "template" && top.braceDepth === 0) {
        stack.pop();
        const startLine = line;
        const res = scanTemplatePart(src, i + 1, line);
        line = res.line;
        i = res.end;
        push("tpl", res.value, startLine, line);
        if (!res.ended) {
          stack.push({ kind: "template", braceDepth: 0 });
          push("punc", "${", line);
        }
        continue;
      }
      if (top.kind === "jsx_expr" && top.braceDepth === 0) {
        stack.pop();
        push("punc", "}", line);
        i++;
        continue;
      }
      if (top.braceDepth > 0) top.braceDepth--;
      push("punc", "}", line);
      i++;
      continue;
    }

    if (ch === "{") {
      if (top.kind === "template" || top.kind === "jsx_expr") top.braceDepth++;
      push("punc", "{", line);
      i++;
      continue;
    }

    // JSX start in TSX files
    if (isTsx && ch === "<" && looksLikeJsxStart(src, i, prev)) {
      if (src[i + 1] === ">") {
        push("jsx_open", "<>", line);
        stack.push({ kind: "jsx_children" });
        i += 2;
        continue;
      }
      const openLine = line;
      i++;
      while (i < src.length && (isIdentPart(src[i]) || src[i] === "." || src[i] === "-" || src[i] === ":")) {
        i++;
      }
      push("jsx_open", "<tag", openLine);
      stack.push({ kind: "jsx_tag", genericDepth: 0 });
      continue;
    }

    // Regex literal
    if (ch === "/" && canStartExpr(prev)) {
      const re = tryScanRegex(src, i, line);
      if (re) {
        push("regex", "/re/", line);
        i = re.end;
        continue;
      }
    }

    // Numbers
    if ((ch >= "0" && ch <= "9") || (ch === "." && src[i + 1] >= "0" && src[i + 1] <= "9")) {
      const start = i;
      i++;
      while (i < src.length && (isIdentPart(src[i]) || src[i] === ".")) i++;
      push("num", src.slice(start, i), line);
      continue;
    }

    // Identifiers / keywords
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < src.length && isIdentPart(src[i])) i++;
      push("id", src.slice(start, i), line);
      continue;
    }

    // Multi-char punctuation
    let matched = "";
    for (const op of MULTI_PUNCS) {
      if (src.startsWith(op, i)) {
        matched = op;
        break;
      }
    }
    if (matched) {
      push("punc", matched, line);
      i += matched.length;
      continue;
    }

    push("punc", ch, line);
    i++;
  }

  return tokens;
}

function buildPairMap(tokens) {
  const pairs = new Int32Array(tokens.length).fill(-1);
  const stack = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== "punc") continue;
    if (t.value === "{" || t.value === "(" || t.value === "[") {
      stack.push(i);
    } else if (t.value === "}" || t.value === ")" || t.value === "]") {
      const want = t.value === "}" ? "{" : t.value === ")" ? "(" : "[";
      for (let s = stack.length - 1; s >= 0; s--) {
        if (tokens[stack[s]].value === want) {
          const open = stack[s];
          stack.length = s;
          pairs[open] = i;
          pairs[i] = open;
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
    if (t.type === "punc") {
      if (t.value === "<") depth++;
      else if (t.value === ">") {
        depth--;
        if (depth === 0) return i + 1;
      } else if (t.value === ">>") {
        depth -= 2;
        if (depth <= 0) return i + 1;
      } else if (t.value === ">>>") {
        depth -= 3;
        if (depth <= 0) return i + 1;
      } else if (t.value === ";" || t.value === "{" || t.value === "}") {
        // Inside object type `{ a: number }` nested in `<{ a: number }>`, allow `{`/`}` only at depth > 0
        if (depth === 0) return idx;
      }
    }
  }
  return idx;
}

function skipOptionalReturnType(tokens, pairs, idx, stopAtArrow) {
  if (tokens[idx]?.type !== "punc" || tokens[idx].value !== ":") return idx;
  let i = idx + 1;
  let angle = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.type === "punc") {
      if (t.value === "(" || t.value === "[" || t.value === "{") {
        if (!stopAtArrow && angle === 0 && t.value === "{") {
          // Disambiguate return object type `: { a: number } {` vs body `{`
          // If after matching `}` there is `{` or `=>`, this `{}` was a type literal.
          const close = pairs[i];
          if (close > i) {
            const after = tokens[close + 1];
            if (after?.type === "punc" && (after.value === "{" || after.value === "|" || after.value === "&" || after.value === "[" || after.value === "=>")) {
              i = close + 1;
              continue;
            }
          }
          return i;
        }
        const close = pairs[i];
        if (close > i) { i = close + 1; continue; }
      }
      if (t.value === "<") { angle++; i++; continue; }
      if (t.value === ">") { angle = Math.max(0, angle - 1); i++; continue; }
      if (t.value === ">>") { angle = Math.max(0, angle - 2); i++; continue; }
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

  // `const Foo = ...` or `Foo = ...`
  if (prev.type === "punc" && prev.value === "=") {
    let j = startIdx - 2;
    // Skip type annotation `const Foo: React.FC<Props> = ...`
    if (j >= 0 && tokens[j].type !== "id") {
      // Walk backward to `:` at same bracket depth
      let k = j;
      while (k >= 0) {
        const tk = tokens[k];
        if (tk.type === "punc" && (tk.value === ")" || tk.value === "]" || tk.value === "}")) {
          if (pairs[k] >= 0) { k = pairs[k] - 1; continue; }
        }
        if (tk.type === "punc" && tk.value === ":") { j = k - 1; break; }
        if (tk.type === "punc" && (tk.value === ";" || tk.value === "{")) break;
        k--;
      }
    }
    // Check if `tokens[j]` is a type name preceded by `:`
    for (let k = j; k >= Math.max(0, j - 16); k--) {
      if (tokens[k].type === "punc" && tokens[k].value === ":") {
        if (k > 0 && tokens[k - 1].type === "id") return tokens[k - 1].value;
      }
      if (tokens[k].type === "punc" && (tokens[k].value === ";" || tokens[k].value === "{" || tokens[k].value === "=")) break;
    }
    if (tokens[j]?.type === "id") return tokens[j].value;
  }

  // `propName: (...) =>`
  if (prev.type === "punc" && prev.value === ":") {
    const k = tokens[startIdx - 2];
    if (k && (k.type === "id" || k.type === "str")) return k.value;
  }

  // Direct call argument: `memo(function ...)` / `useEffect(() => ...)` / `arr.map((x) => ...)`
  if (prev.type === "punc" && prev.value === "(") {
    const callIdx = startIdx - 1;
    // Check if this call is assigned: `const Foo = memo(function ...)`
    let calleeStart = callIdx - 1;
    if (tokens[calleeStart]?.type === "punc" && tokens[calleeStart].value === ">") {
      // Skip generic args on callee `useCallback<...>(...)`
      let depth = 1;
      calleeStart--;
      while (calleeStart >= 0 && depth > 0) {
        if (tokens[calleeStart].type === "punc") {
          if (tokens[calleeStart].value === ">") depth++;
          else if (tokens[calleeStart].value === "<") depth--;
        }
        calleeStart--;
      }
    }
    const calleeName = tokens[calleeStart]?.type === "id" ? tokens[calleeStart].value : null;
    // Walk left across member chain `React.memo` to see if `const Foo = React.memo(...)`
    let chainStart = calleeStart;
    while (chainStart >= 2 && tokens[chainStart - 1]?.value === "." && tokens[chainStart - 2]?.type === "id") {
      chainStart -= 2;
    }
    if (tokens[chainStart - 1]?.type === "punc" && tokens[chainStart - 1].value === "=") {
      const assigned = inferAssignedName(tokens, pairs, chainStart);
      if (assigned) return assigned;
    }
    if (calleeName) return `${calleeName}()`;
  }

  return null;
}

function countBranches(tokens, fromIdx, toIdx) {
  let branches = 0;
  for (let i = fromIdx; i <= toIdx; i++) {
    const t = tokens[i];
    if (t.type === "id" && BRANCH_KW.has(t.value)) {
      // Exclude property access `.case` / `.default` / `.catch` and object key `catch:`
      const prev = tokens[i - 1];
      const next = tokens[i + 1];
      if (prev?.type === "punc" && prev.value === ".") continue;
      if (next?.type === "punc" && next.value === ":" && t.value !== "case") continue;
      branches++;
    } else if (t.type === "punc" && t.value === "?") {
      // Exclude optional param / property `name?:` or `name?:`
      const next = tokens[i + 1];
      if (next?.type === "punc" && (next.value === ":" || next.value === "," || next.value === ")")) continue;
      branches++;
    }
  }
  return branches;
}

function findArrowParamStart(tokens, pairs, arrowIdx) {
  let i = arrowIdx - 1;
  if (i < 0) return -1;

  // Case 1: simple single param `x =>`
  if (tokens[i].type === "id") {
    const p = tokens[i - 1];
    // Make sure it's not a return type annotation `(): Foo =>`
    const couldBeType = p?.type === "punc" && (p.value === ":" || p.value === "|" || p.value === "&" || p.value === "." || p.value === "[" || p.value === "<");
    if (!couldBeType) {
      if (p?.type === "id" && p.value === "async") return i - 1;
      return i;
    }
  }

  // Case 2: `(...) =>` or `(...): RetType =>`
  // Walk backward across optional return type until we hit the parameter closing `)`
  let parenClose = -1;
  if (tokens[i].type === "punc" && tokens[i].value === ")") {
    // Could be param `)` OR parenthesized return type `(...): (A | B) =>`
    const open = pairs[i];
    if (open >= 0) {
      // Only treat `(` as a return type if preceded by `):` (not object property `prop: (...) =>`)
      if (tokens[open - 1]?.type === "punc" && tokens[open - 1].value === ":" &&
          tokens[open - 2]?.type === "punc" && tokens[open - 2].value === ")") {
        i = open - 2;
      } else {
        parenClose = i;
      }
    }
  }

  if (parenClose === -1) {
    // Scan backward skipping matched brackets to find `:` then the `)` right before it
    let angle = 0;
    let k = i;
    while (k >= 0) {
      const tk = tokens[k];
      if (tk.type === "punc") {
        if (tk.value === ")" || tk.value === "]" || tk.value === "}") {
          if (pairs[k] >= 0) { k = pairs[k] - 1; continue; }
        }
        if (tk.value === ">") { angle++; k--; continue; }
        if (tk.value === ">>") { angle += 2; k--; continue; }
        if (tk.value === "<") { angle = Math.max(0, angle - 1); k--; continue; }
        if (angle === 0 && tk.value === ":") {
          if (k > 0 && tokens[k - 1].type === "punc" && tokens[k - 1].value === ")") {
            parenClose = k - 1;
            break;
          }
          return -1; // Type-level arrow `(x: string) => void` in type alias/signature!
        }
        if (angle === 0 && (tk.value === ";" || tk.value === "{" || tk.value === "=")) return -1;
      }
      k--;
    }
  }

  if (parenClose < 0 || pairs[parenClose] < 0) return -1;
  let start = pairs[parenClose];

  // Check if this is a TS function type `(a: number) => void` rather than a runtime arrow function:
  // Runtime arrow functions are followed by `{`, `(`, JSX, identifier, literal, unary op, etc.,
  // whereas type arrows are inside type positions (e.g. after `:` / `type X =` / `<` / `|`).
  // Check preceding `<T>` generic param list
  if (start > 0 && tokens[start - 1].type === "punc" && tokens[start - 1].value === ">") {
    let depth = 1;
    let g = start - 2;
    while (g >= 0 && depth > 0) {
      if (tokens[g].type === "punc") {
        if (tokens[g].value === ">") depth++;
        else if (tokens[g].value === "<") depth--;
      }
      g--;
    }
    if (depth === 0) start = g + 1;
  }
  if (start > 0 && tokens[start - 1].type === "id" && tokens[start - 1].value === "async") {
    start--;
  }
  return start;
}

function findArrowBodyEnd(tokens, pairs, bodyStart, paramStart) {
  const first = tokens[bodyStart];
  if (!first) return -1;

  // Reject TypeScript function return types like `function foo(): () => void { ... }`
  if (
    tokens[paramStart - 1]?.type === "punc" && tokens[paramStart - 1].value === ":" &&
    tokens[paramStart - 2]?.type === "punc" && tokens[paramStart - 2].value === ")"
  ) {
    return -1;
  }

  // Block body `{ ... }`
  if (first.type === "punc" && first.value === "{") {
    return pairs[bodyStart];
  }

  // Expression body: scan forward skipping balanced (), [], {}, and JSX trees until a delimiter
  let i = bodyStart;
  let jsxDepth = 0;
  let ternaryDepth = 0;
  let lastValid = -1;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.type === "jsx_open") {
      jsxDepth++;
      lastValid = i;
      i++;
      continue;
    }
    if (t.type === "jsx_close") {
      jsxDepth = Math.max(0, jsxDepth - 1);
      lastValid = i;
      i++;
      continue;
    }
    if (jsxDepth === 0 && t.type === "punc") {
      if (t.value === "?") {
        ternaryDepth++;
        lastValid = i;
        i++;
        continue;
      }
      if (t.value === ":") {
        if (ternaryDepth > 0) {
          ternaryDepth--;
          lastValid = i;
          i++;
          continue;
        }
        break; // Belongs to enclosing ternary `cond ? (x) => expr : other`
      }
      if (t.value === "{") {
        // In JS/TS runtime expressions, `{` cannot directly follow an identifier or `>` (that's a function type `() => RetType {`)
        const prev = lastValid >= 0 ? tokens[lastValid] : null;
        if (prev && (prev.type === "id" || (prev.type === "punc" && (prev.value === ">" || prev.value === "]")))) {
          return -1;
        }
        const close = pairs[i];
        if (close < 0) break;
        lastValid = close;
        i = close + 1;
        continue;
      }
      if (t.value === "(" || t.value === "[") {
        const close = pairs[i];
        if (close < 0) break;
        lastValid = close;
        i = close + 1;
        continue;
      }
      if (t.value === "," || t.value === ";" || t.value === ")" || t.value === "]" || t.value === "}") {
        break;
      }
    }
    // Stop at statement-level keywords on a new line after a complete expression
    if (jsxDepth === 0 && lastValid >= 0 && t.line > tokens[lastValid].endLine) {
      if (
        (t.type === "id" && (t.value === "const" || t.value === "let" || t.value === "var" || t.value === "function" || t.value === "return" || t.value === "export" || t.value === "import" || t.value === "if" || t.value === "for" || t.value === "while" || t.value === "switch" || t.value === "try" || t.value === "class" || t.value === "type" || t.value === "interface"))
      ) {
        break;
      }
    }
    lastValid = i;
    i++;
  }
  return lastValid;
}

function extractFunctions(tokens, pairs, minLines) {
  const funcs = [];
  const claimedBodies = new Set();

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];

    // 1. `function` declaration or expression
    if (t.type === "id" && t.value === "function") {
      // Skip property access `obj.function`
      if (tokens[i - 1]?.type === "punc" && tokens[i - 1].value === ".") continue;
      let startIdx = i;
      if (tokens[i - 1]?.type === "id" && tokens[i - 1].value === "async") startIdx = i - 1;
      let k = i + 1;
      if (tokens[k]?.type === "punc" && tokens[k].value === "*") k++;
      let explicitName = null;
      if (tokens[k]?.type === "id") {
        explicitName = tokens[k].value;
        k++;
      }
      k = skipTypeArgs(tokens, k);
      if (tokens[k]?.type !== "punc" || tokens[k].value !== "(") continue;
      const closeParen = pairs[k];
      if (closeParen < 0) continue;
      k = skipOptionalReturnType(tokens, pairs, closeParen + 1, false);
      if (tokens[k]?.type !== "punc" || tokens[k].value !== "{") continue;
      const closeBrace = pairs[k];
      if (closeBrace < 0) continue;

      claimedBodies.add(k);
      const startLine = tokens[startIdx].line;
      const endLine = tokens[closeBrace].endLine;
      const loc = endLine - startLine + 1;
      if (loc >= minLines) {
        const displayName = explicitName || inferAssignedName(tokens, pairs, startIdx) || "fn";
        funcs.push({
          name: explicitName || displayName,
          displayName,
          line: startLine,
          endLine,
          loc,
          branches: countBranches(tokens, k + 1, closeBrace - 1),
        });
      }
      continue;
    }

    // 2. Arrow function `=>`
    if (t.type === "punc" && t.value === "=>") {
      const startIdx = findArrowParamStart(tokens, pairs, i);
      if (startIdx < 0) continue;
      const bodyStart = i + 1;
      const bodyEnd = findArrowBodyEnd(tokens, pairs, bodyStart, startIdx);
      if (bodyEnd < 0) continue;

      if (tokens[bodyStart]?.value === "{") claimedBodies.add(bodyStart);
      const startLine = tokens[startIdx].line;
      const endLine = tokens[bodyEnd].endLine;
      const loc = endLine - startLine + 1;
      if (loc >= minLines) {
        const displayName = inferAssignedName(tokens, pairs, startIdx) || "fn";
        funcs.push({
          name: displayName,
          displayName,
          line: startLine,
          endLine,
          loc,
          branches: countBranches(tokens, bodyStart, bodyEnd),
        });
      }
      continue;
    }

    // 3. Class / object method: `[mods] name[<T>](...)[: Ret] { ... }`
    if (t.type === "id" && !NON_METHOD_KW.has(t.value)) {
      const prev = tokens[i - 1];
      const validPrev =
        !prev ||
        (prev.type === "punc" && (prev.value === "{" || prev.value === ";" || prev.value === "}" || prev.value === "," || prev.value === "*")) ||
        (prev.type === "id" && METHOD_MODIFIERS.has(prev.value));
      if (!validPrev) continue;

      let k = skipTypeArgs(tokens, i + 1);
      if (tokens[k]?.type !== "punc" || tokens[k].value !== "(") continue;
      const closeParen = pairs[k];
      if (closeParen < 0) continue;
      k = skipOptionalReturnType(tokens, pairs, closeParen + 1, false);
      if (tokens[k]?.type !== "punc" || tokens[k].value !== "{") continue;
      if (claimedBodies.has(k)) continue;
      const closeBrace = pairs[k];
      if (closeBrace < 0) continue;

      let startIdx = i;
      while (startIdx > 0 && tokens[startIdx - 1].type === "id" && METHOD_MODIFIERS.has(tokens[startIdx - 1].value)) {
        startIdx--;
      }
      const startLine = tokens[startIdx].line;
      const endLine = tokens[closeBrace].endLine;
      const loc = endLine - startLine + 1;
      if (loc >= minLines) {
        funcs.push({
          name: t.value,
          displayName: t.value,
          line: startLine,
          endLine,
          loc,
          branches: countBranches(tokens, k + 1, closeBrace - 1),
        });
      }
    }
  }

  return funcs;
}

function extractHooks(tokens, pairs) {
  const names = new Map([["useState", "states"], ["useRef", "refs"], ["useEffect", "effects"]]);
  const counts = { states: 0, refs: 0, effects: 0 };

  // Collect named import aliases: `import { useState as state, useRef as ref } from "react"`
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type === "id" && tokens[i].value === "import") {
      let j = i + 1;
      if (tokens[j]?.type === "id" && tokens[j].value === "type") continue;
      while (j < tokens.length && tokens[j].value !== ";" && tokens[j].value !== "from") {
        if (tokens[j].type === "punc" && tokens[j].value === "{") {
          const close = pairs[j];
          if (close > j) {
            for (let k = j + 1; k < close; k++) {
              if (
                tokens[k].type === "id" &&
                (tokens[k].value === "useState" || tokens[k].value === "useRef" || tokens[k].value === "useEffect") &&
                tokens[k + 1]?.type === "id" && tokens[k + 1].value === "as" &&
                tokens[k + 2]?.type === "id"
              ) {
                names.set(tokens[k + 2].value, names.get(tokens[k].value));
              }
            }
            j = close;
          }
        }
        j++;
      }
    }
  }

  // Count hook calls: `useState(...)`, `useRef<T>(...)`, `React.useState(...)`
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== "id") continue;
    const field = names.get(t.value);
    if (!field) continue;
    // Exclude `function useState(` declarations
    if (tokens[i - 1]?.type === "id" && tokens[i - 1].value === "function") continue;
    const after = skipTypeArgs(tokens, i + 1);
    if (tokens[after]?.type === "punc" && tokens[after].value === "(") {
      counts[field]++;
    }
  }

  return counts;
}

function extractImports(tokens, pairs) {
  const specs = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== "id") continue;

    if (t.value === "import") {
      // Dynamic import: `import("...")` or static no-substitution template `import(`...`)`
      if (tokens[i + 1]?.type === "punc" && tokens[i + 1].value === "(") {
        const arg = tokens[i + 2];
        const next = tokens[i + 3];
        if (
          arg?.type === "str" ||
          (arg?.type === "tpl" && next?.type === "punc" && (next.value === ")" || next.value === ","))
        ) {
          specs.push(arg.value);
        }
        continue;
      }
      // Side-effect import: `import "./styles.css"`
      if (tokens[i + 1]?.type === "str") {
        specs.push(tokens[i + 1].value);
        continue;
      }
      // Static import: `import ... from "..."`
      let j = i + 1;
      while (j < tokens.length) {
        if (tokens[j].type === "punc" && tokens[j].value === "{") {
          const close = pairs[j];
          if (close > j) { j = close + 1; continue; }
        }
        if (tokens[j].type === "id" && tokens[j].value === "from" && tokens[j + 1]?.type === "str") {
          specs.push(tokens[j + 1].value);
          break;
        }
        if (tokens[j].type === "punc" && (tokens[j].value === ";" || tokens[j].value === "=")) break;
        j++;
      }
      continue;
    }

    if (t.value === "export") {
      // Re-export: `export * from "..."` or `export { ... } from "..."` or `export type { ... } from "..."`
      let j = i + 1;
      if (tokens[j]?.type === "id" && tokens[j].value === "type") j++;
      if (tokens[j]?.type === "punc" && tokens[j].value === "*") {
        j++;
        if (tokens[j]?.type === "id" && tokens[j].value === "as") j += 2;
        if (tokens[j]?.type === "id" && tokens[j].value === "from" && tokens[j + 1]?.type === "str") {
          specs.push(tokens[j + 1].value);
        }
      } else if (tokens[j]?.type === "punc" && tokens[j].value === "{") {
        const close = pairs[j];
        if (close > j && tokens[close + 1]?.type === "id" && tokens[close + 1].value === "from" && tokens[close + 2]?.type === "str") {
          specs.push(tokens[close + 2].value);
        }
      }
    }
  }
  return specs;
}

/**
 * Analyze a single TypeScript / TSX source text.
 */
export function analyzeTsSource(filePath, text, { minFuncLines = 200 } = {}) {
  const isTsx = filePath.endsWith(".tsx") || filePath.endsWith(".jsx");
  const tokens = tokenizeTS(text, isTsx);
  const pairs = buildPairMap(tokens);
  const functions = extractFunctions(tokens, pairs, minFuncLines);
  const hooks = extractHooks(tokens, pairs);
  const imports = extractImports(tokens, pairs);
  return {
    functions,
    states: hooks.states,
    refs: hooks.refs,
    effects: hooks.effects,
    imports,
  };
}
