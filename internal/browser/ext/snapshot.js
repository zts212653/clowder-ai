// Accessibility tree snapshot builder over Chrome DevTools Protocol.
// Produces a compact, token-efficient indented tree with stable short refs (e1, e2...).

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "treeitem",
  "gridcell",
  "columnheader",
  "rowheader",
  "summary",
]);

const INTERACTIVE_DESCEND_ROLES = new Set([
  "listbox",
  "combobox",
  "treeitem",
  "gridcell",
]);

const LAYERS = new Set(["dialog", "alertdialog", "menu", "listbox"]);
const NOTICES = new Set(["alert", "status"]);
const LANDMARK_ROLES = new Set([
  "menu",
  "heading",
  "main",
  "navigation",
  "dialog",
  "alertdialog",
  "alert",
  "status",
  "banner",
  "complementary",
  "contentinfo",
  "form",
  "region",
  "table",
  "list",
  "listitem",
  "img",
]);

const CONTAINER_REF_ROLES = new Set(["dialog", "alertdialog", "img", "region"]);

const SKIP_ROLES = new Set([
  "none",
  "presentation",
  "InlineTextBox",
  "LineBreak",
  "generic",
  "LayoutTable",
  "LayoutTableRow",
  "LayoutTableCell",
]);

function axVal(field) {
  if (!field) return "";
  if (typeof field.value === "string") return field.value;
  if (typeof field.value === "number" || typeof field.value === "boolean") {
    return String(field.value);
  }
  return "";
}

function cleanText(s, limit = 200) {
  const flat = String(s || "").replace(/\s+/g, " ").trim();
  if (flat.length <= limit) return flat;
  return flat.slice(0, limit - 1) + "…";
}

function propMap(node) {
  const map = Object.create(null);
  for (const p of node.properties || []) {
    map[p.name] = p.value?.value;
  }
  return map;
}

function formatLine(role, name, ref, props, val) {
  const parts = [role];
  if (name) parts.push(JSON.stringify(cleanText(name, 160)));
  if (ref) parts.push(`[ref=${ref}]`);
  if (props.level) parts.push(`level=${props.level}`);
  if (props.checked === true || props.checked === "true") parts.push("[checked]");
  else if (props.checked === "mixed") parts.push("[mixed]");
  if (props.selected === true) parts.push("[selected]");
  if (props.expanded === true) parts.push("[expanded]");
  else if (props.expanded === false) parts.push("[collapsed]");
  if (props.disabled === true) parts.push("[disabled]");
  if (props.focused === true) parts.push("[focused]");
  if (props.required === true) parts.push("[required]");
  if (props.invalid && props.invalid !== "false") parts.push("[invalid]");
  if (val && val !== name) parts.push(`value=${JSON.stringify(cleanText(val, 120))}`);
  if (props.url && role === "link") parts.push(`url=${cleanText(props.url, 120)}`);
  return parts.join(" ");
}

async function collectFrameTree(sendCDP) {
  try {
    const ft = await sendCDP("Page.getFrameTree");
    const list = [];
    const walkFrames = (node) => {
      if (!node || !node.frame) return;
      list.push({ id: node.frame.id, url: node.frame.url, parentId: node.frame.parentId });
      for (const ch of node.childFrames || []) walkFrames(ch);
    };
    walkFrames(ft.frameTree);
    if (list.length > 0) return list;
  } catch {
    // Fallback to main frame only
  }
  return [{ id: "" }];
}

function createRefAssigner(prevRefs) {
  const refStore = new Map();
  let refSeq = 0;

  // Reuse ref numbers for matching backendDOMNodeId so refs remain stable across snapshots
  const prevByNode = new Map();
  for (const [ref, meta] of prevRefs.entries()) {
    if (meta && meta.backendDOMNodeId) {
      prevByNode.set(`${meta.frameId || ""}:${meta.backendDOMNodeId}`, ref);
      const n = Number(ref.slice(1));
      if (Number.isFinite(n) && n > refSeq) refSeq = n;
    }
  }

  const assignRef = (frameId, backendDOMNodeId, role, name) => {
    const key = `${frameId || ""}:${backendDOMNodeId}`;
    let ref = prevByNode.get(key);
    if (!ref) {
      refSeq += 1;
      ref = `e${refSeq}`;
    }
    refStore.set(ref, { backendDOMNodeId, frameId: frameId || "", role, name });
    return ref;
  };

  return { refStore, assignRef };
}

function walkAXTree(startNodeId, baseIndent, frame, byId, ctx) {
  const walkChildren = (node, nextDepth) => {
    for (const cid of node.childIds || []) walk(cid, nextDepth);
  };

  const walk = (nodeId, depth) => {
    if (ctx.isTruncated()) return;
    const node = byId.get(nodeId);
    if (!node) return;
    byId.delete(nodeId);
    if (node.ignored) {
      walkChildren(node, depth);
      return;
    }

    const role = axVal(node.role);
    const name = cleanText(axVal(node.name), 200);
    const val = cleanText(axVal(node.value), 140);
    const props = propMap(node);
    const isInteractive = INTERACTIVE_ROLES.has(role);
    const hasBackend = typeof node.backendDOMNodeId === "number" && node.backendDOMNodeId > 0;

    if (role === "RootWebArea") {
      if (depth === baseIndent && frame.parentId && name) {
        ctx.pushLine(depth, `iframe ${JSON.stringify(name)}`);
        walkChildren(node, depth + 1);
      } else {
        walkChildren(node, depth);
      }
      return;
    }

    if (SKIP_ROLES.has(role)) {
      walkChildren(node, depth);
      return;
    }

    if (ctx.interactiveOnly && !LAYERS.has(role) && !NOTICES.has(role)) {
      if (isInteractive || role === "heading") {
        const ref = isInteractive && hasBackend
          ? ctx.assignRef(frame.id, node.backendDOMNodeId, role, name)
          : "";
        ctx.pushLine(depth, formatLine(role, name, ref, props, val));
        walkChildren(node, depth + 1);
      } else {
        walkChildren(node, depth);
      }
      return;
    }

    if (isInteractive) {
      const ref = hasBackend ? ctx.assignRef(frame.id, node.backendDOMNodeId, role, name) : "";
      ctx.pushLine(depth, formatLine(role, name, ref, props, val));
      // Still descend in case interactive container holds controls (e.g. listbox/row)
      if (INTERACTIVE_DESCEND_ROLES.has(role)) walkChildren(node, depth + 1);
      return;
    }

    if (role === "StaticText") {
      if (name) ctx.pushLine(depth, `text ${JSON.stringify(name)}`);
      return;
    }

    if (LANDMARK_ROLES.has(role) || name) {
      // Assign ref to notable containers with backendDOMNodeId so ref-scoped snapshots/scroll/screenshot work
      const ref = hasBackend && CONTAINER_REF_ROLES.has(role)
        ? ctx.assignRef(frame.id, node.backendDOMNodeId, role, name)
        : "";
      ctx.pushLine(depth, formatLine(role, name, ref, props, val));
      walkChildren(node, depth + 1);
      return;
    }

    walkChildren(node, depth);
  };

  if (!ctx.targetRootBackendId) {
    for (const roles of [LAYERS, NOTICES]) {
      for (const n of byId.values()) {
        if (!n.ignored && roles.has(axVal(n.role))) walk(n.nodeId, baseIndent);
      }
    }
  }
  walk(startNodeId, baseIndent);
}

async function renderFrameSnapshot(sendCDP, frame, baseIndent, ctx) {
  if (ctx.isTruncated()) return;
  let res;
  try {
    res = await sendCDP(
      "Accessibility.getFullAXTree",
      frame.id ? { frameId: frame.id } : {},
    );
  } catch {
    return;
  }
  const nodes = res?.nodes || [];
  if (!nodes.length) return;

  const byId = new Map();
  for (const n of nodes) byId.set(n.nodeId, n);

  let startNode = nodes[0];
  if (ctx.targetRootBackendId) {
    if ((frame.id || "") !== ctx.targetRootFrameId) return;
    const found = nodes.find((n) => n.backendDOMNodeId === ctx.targetRootBackendId);
    if (!found) return;
    startNode = found;
  }

  walkAXTree(startNode.nodeId, baseIndent, frame, byId, ctx);
}

/**
 * Capture an accessibility tree snapshot via CDP, assign short refs, and store
 * ref -> { backendDOMNodeId, frameId, role, name } in `refStore`.
 */
export async function captureSnapshot(sendCDP, opts = {}) {
  const interactiveOnly = Boolean(opts.interactive);
  const maxChars = Math.max(1000, Math.min(200000, Number(opts.maxChars) || 60000));
  const rootRef = opts.ref || "";
  const prevRefs = opts.prevRefs || new Map();

  let targetRootBackendId = null;
  let targetRootFrameId = null;
  if (rootRef) {
    const existing = prevRefs.get(rootRef);
    if (!existing) {
      return { error: { code: "STALE_REF", message: `Unknown ref ${rootRef}. Take a fresh snapshot.` } };
    }
    targetRootBackendId = existing.backendDOMNodeId;
    targetRootFrameId = existing.frameId || "";
  }

  const frames = await collectFrameTree(sendCDP);
  const { refStore, assignRef } = createRefAssigner(prevRefs);
  const lines = [];
  let charCount = 0;
  let truncated = false;

  const ctx = {
    interactiveOnly,
    targetRootBackendId,
    targetRootFrameId,
    assignRef,
    isTruncated: () => truncated,
    pushLine: (indent, text) => {
      if (truncated) return;
      const line = `${"  ".repeat(Math.min(indent, 14))}- ${text}`;
      if (charCount + line.length + 1 > maxChars) {
        truncated = true;
        return;
      }
      lines.push(line);
      charCount += line.length + 1;
    },
  };

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (f.url === "about:blank" && i > 0) continue;
    await renderFrameSnapshot(sendCDP, f, i === 0 ? 0 : 1, ctx);
  }

  if (truncated) {
    lines.push("... (truncated; pass maxChars or interactive: true to narrow)");
  }

  return {
    text: lines.join("\n"),
    refs: refStore,
    truncated,
  };
}
