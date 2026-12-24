import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import { ApiError, type Project } from "../src/lib/api.ts";
import {
  basenameOfPath,
  canonicalizeFileRef,
  classifyFileRefMediaKind,
  classifyMarkdownHref,
  describeFilePreviewError,
  formatFileActionError,
  getRevealActionLabel,
  isBareFileWithLineRef,
  markdownUrlTransform,
  matchProjectRelativePath,
  normalizeLocalFileHrefForSanitize,
  parseLocalFileRef,
  rehypeNormalizeLocalFileHrefs,
  resolveRelativeFileRef,
} from "../src/lib/fileRef.ts";
import { parseCodePathRef } from "../src/components/markdown/preprocess.ts";

test("markdownUrlTransform preserves file://, Windows paths, relative paths, and safe raster data URIs while blocking XSS", () => {
  assert.equal(
    markdownUrlTransform("file:///Users/alice/repos/clowder-ai/DESIGN.md#L35-L37", "href"),
    "file:///Users/alice/repos/clowder-ai/DESIGN.md#L35-L37",
  );
  assert.equal(
    markdownUrlTransform("file:///C:/Users/alice/repo/DESIGN.md#L10-L20", "href"),
    "file:///C:/Users/alice/repo/DESIGN.md#L10-L20",
  );
  assert.equal(
    markdownUrlTransform("C:\\Users\\alice\\repo\\shot.png", "src"),
    "C:\\Users\\alice\\repo\\shot.png",
  );
  assert.equal(
    markdownUrlTransform("\\\\fileserver\\share\\doc.pdf", "href"),
    "\\\\fileserver\\share\\doc.pdf",
  );
  assert.equal(markdownUrlTransform("DESIGN.md", "href"), "DESIGN.md");
  assert.equal(markdownUrlTransform("DESIGN.md:10", "href"), "DESIGN.md:10");
  assert.equal(markdownUrlTransform("LeadRoster.tsx:457", "href"), "LeadRoster.tsx:457");
  assert.equal(markdownUrlTransform("LeadRoster.tsx:L457-L460", "href"), "LeadRoster.tsx:L457-L460");
  assert.equal(markdownUrlTransform("./assets/chart.png", "src"), "./assets/chart.png");
  assert.equal(markdownUrlTransform("https://example.com/a", "href"), "https://example.com/a");
  assert.equal(
    markdownUrlTransform("data:image/png;base64,iVBORw0KGgo=", "src"),
    "data:image/png;base64,iVBORw0KGgo=",
  );

  // Dangerous schemes must be stripped to empty string.
  assert.equal(markdownUrlTransform("javascript:alert(1)", "href"), "");
  assert.equal(markdownUrlTransform("javascript:123", "href"), "");
  assert.equal(markdownUrlTransform("vbscript:msgbox(1)", "href"), "");
  assert.equal(markdownUrlTransform("data:text/html,<script>alert(1)</script>", "href"), "");
  assert.equal(markdownUrlTransform("data:image/svg+xml;base64,PHN2Zz4=", "src"), "");
  assert.equal(markdownUrlTransform("data:image/png;base64,iVBORw0KGgo=", "href"), "");
});

test("classifyMarkdownHref distinguishes local files, anchors, and external URLs", () => {
  assert.deepEqual(
    classifyMarkdownHref("file:///Users/alice/repo/DESIGN.md#L35-L37"),
    { kind: "file", fileRef: "file:///Users/alice/repo/DESIGN.md#L35-L37" },
  );
  assert.deepEqual(
    classifyMarkdownHref("/Users/alice/repo/AGENTS.md"),
    { kind: "file", fileRef: "/Users/alice/repo/AGENTS.md" },
  );
  assert.deepEqual(
    classifyMarkdownHref("C:\\Users\\alice\\repo\\shot.png"),
    { kind: "file", fileRef: "C:\\Users\\alice\\repo\\shot.png" },
  );
  assert.deepEqual(
    classifyMarkdownHref("DESIGN.md"),
    { kind: "file", fileRef: "DESIGN.md" },
  );
  assert.deepEqual(
    classifyMarkdownHref("LeadRoster.tsx:457"),
    { kind: "file", fileRef: "LeadRoster.tsx:457" },
  );
  assert.deepEqual(
    classifyMarkdownHref("DESIGN.md:10-20"),
    { kind: "file", fileRef: "DESIGN.md:10-20" },
  );
  assert.deepEqual(
    classifyMarkdownHref("./internal/server/visuals.go#L10-L20"),
    { kind: "file", fileRef: "./internal/server/visuals.go#L10-L20" },
  );
  assert.deepEqual(classifyMarkdownHref("#section-1"), { kind: "anchor" });
  assert.deepEqual(classifyMarkdownHref("https://github.com/org/repo"), { kind: "external" });
  assert.deepEqual(classifyMarkdownHref("mailto:hi@example.com"), { kind: "external" });
  assert.deepEqual(classifyMarkdownHref("obsidian://open?vault=notes"), { kind: "external" });
});

test("normalizeLocalFileHrefForSanitize preserves bare file:line and Windows paths without weakening XSS filtering", () => {
  assert.equal(isBareFileWithLineRef("LeadRoster.tsx:457"), true);
  assert.equal(isBareFileWithLineRef("LeadRoster.tsx:L457-L460"), true);
  assert.equal(isBareFileWithLineRef("LeadRoster.tsx:457:12"), true);
  assert.equal(isBareFileWithLineRef("javascript:alert(1)"), false);
  assert.equal(isBareFileWithLineRef("javascript:457"), false);
  assert.equal(isBareFileWithLineRef("obsidian://open:12"), false);

  assert.equal(normalizeLocalFileHrefForSanitize("LeadRoster.tsx:457"), "./LeadRoster.tsx:457");
  assert.equal(normalizeLocalFileHrefForSanitize("DESIGN.md:10-20"), "./DESIGN.md:10-20");
  assert.equal(
    normalizeLocalFileHrefForSanitize("C:\\Users\\alice\\My Docs\\LeadRoster.tsx#L457"),
    "file:///C:/Users/alice/My%20Docs/LeadRoster.tsx#L457",
  );
  assert.equal(
    normalizeLocalFileHrefForSanitize("\\\\server\\share\\my file.md#L12"),
    "file://server/share/my%20file.md#L12",
  );
  assert.equal(normalizeLocalFileHrefForSanitize("javascript:alert(1)"), "javascript:alert(1)");
  assert.equal(normalizeLocalFileHrefForSanitize("https://example.com:8080"), "https://example.com:8080");

  const lColon = parseLocalFileRef("web/src/components/LeadRoster.tsx:L457-L460");
  assert.equal(lColon.path, "web/src/components/LeadRoster.tsx");
  assert.equal(lColon.startLine, 457);
  assert.equal(lColon.endLine, 460);

  const hashCol = parseLocalFileRef("file:///Users/alice/repo/LeadRoster.tsx#L457C12");
  assert.equal(hashCol.path, "/Users/alice/repo/LeadRoster.tsx");
  assert.equal(hashCol.startLine, 457);
  assert.equal(hashCol.endLine, undefined);

  const hashColRange = parseLocalFileRef("LeadRoster.tsx#L457C1-L460C20");
  assert.equal(hashColRange.path, "LeadRoster.tsx");
  assert.equal(hashColRange.startLine, 457);
  assert.equal(hashColRange.endLine, 460);

  const codeLRef = parseCodePathRef("LeadRoster.tsx:L457");
  assert.ok(codeLRef);
  assert.equal(codeLRef.path, "LeadRoster.tsx");
  assert.equal(codeLRef.startLine, 457);

  const codeHashColRef = parseCodePathRef("web/src/components/LeadRoster.tsx#L457C12");
  assert.ok(codeHashColRef);
  assert.equal(codeHashColRef.path, "web/src/components/LeadRoster.tsx");
  assert.equal(codeHashColRef.startLine, 457);
});

test("parseLocalFileRef and canonicalizeFileRef deduplicate POSIX & Windows refs cleanly", () => {
  const posixProjects: Project[] = [
    { id: "p1", name: "clowder-ai", path: "/Users/alice/repos/clowder-ai", createdAt: "" },
  ];
  const fromURI = canonicalizeFileRef(
    "file:///Users/alice/repos/clowder-ai/DESIGN.md#L35-L37",
    posixProjects,
  );
  const fromAbs = canonicalizeFileRef("/Users/alice/repos/clowder-ai/DESIGN.md", posixProjects);
  const fromRel = canonicalizeFileRef("DESIGN.md", posixProjects);
  assert.equal(fromURI, "/Users/alice/repos/clowder-ai/DESIGN.md");
  assert.equal(fromAbs, fromURI);
  assert.equal(fromRel, fromURI);

  const decoded = parseLocalFileRef("file:///Users/alice/Obsidian%E7%AC%94%E8%AE%B0/my%20doc.md#L12-L18");
  assert.equal(decoded.path, "/Users/alice/Obsidian笔记/my doc.md");
  assert.equal(decoded.basename, "my doc.md");
  assert.equal(decoded.startLine, 12);
  assert.equal(decoded.endLine, 18);
  assert.equal(decoded.displayPath, "/Users/alice/Obsidian笔记/my doc.md:12-18");

  const winProjects: Project[] = [
    { id: "p2", name: "clowder-ai", path: "C:\\Users\\alice\\clowder-ai", createdAt: "" },
  ];
  const winFromURI = canonicalizeFileRef(
    "file:///C:/Users/alice/clowder-ai/DESIGN.md#L5",
    winProjects,
  );
  const winFromTwoSlashURI = canonicalizeFileRef(
    "file://C:/Users/alice/clowder-ai/DESIGN.md#L5",
    winProjects,
  );
  const winFromLowerTwoSlashURI = parseLocalFileRef(
    "file://c:/Users/alice/clowder-ai/DESIGN.md#L5",
  );
  const winFromAbs = canonicalizeFileRef("C:\\Users\\alice\\clowder-ai\\DESIGN.md", winProjects);
  const winFromRel = canonicalizeFileRef("DESIGN.md", winProjects);
  assert.equal(winFromURI, "C:/Users/alice/clowder-ai/DESIGN.md");
  assert.equal(winFromTwoSlashURI, winFromURI);
  assert.equal(winFromLowerTwoSlashURI.path, "c:/Users/alice/clowder-ai/DESIGN.md");
  assert.equal(winFromLowerTwoSlashURI.startLine, 5);
  assert.equal(winFromAbs, winFromURI);
  assert.equal(winFromRel, winFromURI);

  const uncFromURI = parseLocalFileRef("file://server/share/my%20file.md#L12");
  assert.equal(uncFromURI.path, "//server/share/my file.md");
  assert.equal(uncFromURI.startLine, 12);

  const winMatched = matchProjectRelativePath("file:///C:/Users/alice/clowder-ai/web/src/App.tsx", winProjects);
  assert.ok(winMatched);
  assert.equal(winMatched.relPath, "web/src/App.tsx");
  assert.equal(winMatched.absPath, "C:\\Users\\alice\\clowder-ai\\web\\src\\App.tsx");

  assert.equal(basenameOfPath("C:\\Users\\alice\\shot.png"), "shot.png");
});

test("media kind, OS file manager labels, and Windows inline code refs", () => {
  assert.equal(classifyFileRefMediaKind("file:///tmp/chart.png"), "image");
  assert.equal(classifyFileRefMediaKind("docs/report.pdf"), "pdf");
  assert.equal(classifyFileRefMediaKind("demo.mp4"), "video");
  assert.equal(classifyFileRefMediaKind("voice.m4a"), "audio");
  assert.equal(classifyFileRefMediaKind("internal/server/"), "dir");

  assert.equal(getRevealActionLabel("darwin"), "在 Finder 中显示");
  assert.equal(getRevealActionLabel("windows"), "在文件资源管理器中显示");
  assert.equal(getRevealActionLabel("linux"), "在文件管理器中显示");

  const winCodeRef = parseCodePathRef("C:\\Users\\alice\\repo\\main.go:42:7");
  assert.ok(winCodeRef);
  assert.equal(winCodeRef.path, "C:\\Users\\alice\\repo\\main.go");
  assert.equal(winCodeRef.startLine, 42);

  const relWinRef = parseCodePathRef("internal\\engine\\engine.go:100-120");
  assert.ok(relWinRef);
  assert.equal(relWinRef.path, "internal\\engine\\engine.go");
  assert.equal(relWinRef.startLine, 100);
  assert.equal(relWinRef.endLine, 120);

  // Explicit local paths with spaces, directories, and arbitrary data/ML extensions
  const spacePosix = parseCodePathRef("/Users/alice/My Docs/Screen Recording 2026.mov");
  assert.ok(spacePosix);
  assert.equal(spacePosix.path, "/Users/alice/My Docs/Screen Recording 2026.mov");

  const dirPosix = parseCodePathRef("/Users/alice/Obsidian笔记/AI 记忆/");
  assert.ok(dirPosix);
  assert.equal(dirPosix.isDir, true);

  const mlExt = parseCodePathRef("data/checkpoints/model.safetensors");
  assert.ok(mlExt);
  assert.equal(mlExt.path, "data/checkpoints/model.safetensors");

  const homePath = parseCodePathRef("~/Downloads/train set.parquet");
  assert.ok(homePath);
  assert.equal(homePath.path, "~/Downloads/train set.parquet");

  // Reject code/regex/shell noise and single-segment route paths
  assert.equal(parseCodePathRef("const x = 1"), null);
  assert.equal(parseCodePathRef("// a comment"), null);
  assert.equal(parseCodePathRef("/* block comment */"), null);
  assert.equal(parseCodePathRef("/^[a-z]+$/i"), null);
  assert.equal(parseCodePathRef("/api"), null);
  assert.equal(parseCodePathRef(`/bin/sh -c "echo hi"`), null);
  assert.equal(parseCodePathRef("v2.0.1"), null);
});

test("parseCodePathRef rejects multi-segment API/route paths while preserving real POSIX paths", () => {
  // Multi-segment HTTP endpoints, route templates, query strings, and bare root segments must stay plain inline code.
  const rejected = [
    "/api/v1/health",
    "/api/v1/topics",
    "/api/v1/library/skills",
    "/v1/chat/completions",
    "/v2/models",
    "/auth/callback",
    "/users/profile",
    "/users/:id",
    "/api/v1/topics/:id/messages",
    "/api/v1/topics/{id}",
    "/api/v1/ingest/{sourceId}",
    "/api/v1/topics?limit=20",
    "/api/v1/openapi.json",
    "/v1/models/gpt-4.1",
    "/api/v1/",
    "/auth/callback/",
    "/static/*filepath",
    "/home/:tab",
    "/dev/status?verbose=1",
    "/robots.txt",
    "/index.html",
    "/tmp",
    "/home",
    "/Users",
  ];
  for (const sample of rejected) {
    assert.equal(parseCodePathRef(sample), null, `expected route/non-file ${sample} to be rejected`);
  }

  // Real POSIX absolute paths (standard roots, extensionless system files, dirs, file://, and non-root files with ext/line)
  const accepted: Array<{ input: string; path: string; isDir?: boolean; startLine?: number; endLine?: number }> = [
    { input: "/Users/alice/repo/Makefile", path: "/Users/alice/repo/Makefile" },
    { input: "/home/alice/project/README", path: "/home/alice/project/README" },
    { input: "/tmp/out", path: "/tmp/out" },
    { input: "/tmp/out.log", path: "/tmp/out.log" },
    { input: "/tmp/", path: "/tmp/", isDir: true },
    { input: "/etc/hosts", path: "/etc/hosts" },
    { input: "/etc/hosts:10", path: "/etc/hosts", startLine: 10 },
    { input: "/var/log/syslog", path: "/var/log/syslog" },
    { input: "/opt/homebrew/bin/go", path: "/opt/homebrew/bin/go" },
    { input: "/private/var/folders/xx/foo", path: "/private/var/folders/xx/foo" },
    { input: "/mnt/c/Users/alice/notes", path: "/mnt/c/Users/alice/notes" },
    { input: "/nix/store/abc-pkg/bin/tool", path: "/nix/store/abc-pkg/bin/tool" },
    { input: "file:///api/v1/health", path: "/api/v1/health" },
    { input: "file:///custom/noext/doc", path: "/custom/noext/doc" },
    { input: "/repo/a.ts", path: "/repo/a.ts" },
    { input: "/app/Dockerfile", path: "/app/Dockerfile" },
    { input: "/abs/path/My Video.mp4", path: "/abs/path/My Video.mp4" },
    { input: "/workspace/handler:42", path: "/workspace/handler", startLine: 42 },
    { input: "/custom/script#L12-L20", path: "/custom/script", startLine: 12, endLine: 20 },
    { input: "~/notes/todo", path: "~/notes/todo" },
    { input: "internal/server/", path: "internal/server/", isDir: true },
  ];
  for (const tc of accepted) {
    const parsed = parseCodePathRef(tc.input);
    assert.ok(parsed, `expected local path ${tc.input} to be recognized`);
    assert.equal(parsed.path, tc.path);
    assert.equal(parsed.isDir, tc.isDir);
    assert.equal(parsed.startLine, tc.startLine);
    assert.equal(parsed.endLine, tc.endLine);
  }
});

test("ReactMarkdown + rehypeNormalizeLocalFileHrefs + rehypeSanitize preserves file:line and Windows links while blocking XSS", () => {
  const schema = {
    ...defaultSchema,
    protocols: {
      ...defaultSchema.protocols,
      href: ["http", "https", "mailto", "file"],
      src: ["http", "https", "file", "data"],
    },
  };

  const renderHref = (md: string) => {
    let seenHref: string | undefined;
    renderToStaticMarkup(
      React.createElement(
        ReactMarkdown,
        {
          remarkPlugins: [remarkGfm],
          rehypePlugins: [rehypeRaw, rehypeNormalizeLocalFileHrefs, [rehypeSanitize, schema]],
          urlTransform: markdownUrlTransform,
          components: {
            a({ href, children }) {
              seenHref = href;
              return React.createElement("a", { href }, children);
            },
          },
        },
        md,
      ),
    );
    return seenHref;
  };

  const bareRef = renderHref("[LeadRoster.tsx:457](LeadRoster.tsx:457)");
  assert.equal(bareRef, "./LeadRoster.tsx:457");
  assert.deepEqual(classifyMarkdownHref(bareRef), {
    kind: "file",
    fileRef: "./LeadRoster.tsx:457",
  });

  const mdLineRef = renderHref("[DESIGN.md](DESIGN.md:10-20)");
  assert.equal(mdLineRef, "./DESIGN.md:10-20");
  assert.deepEqual(classifyMarkdownHref(mdLineRef), {
    kind: "file",
    fileRef: "./DESIGN.md:10-20",
  });

  const winRef = renderHref("[LeadRoster](C:\\Users\\alice\\repo\\LeadRoster.tsx:457)");
  assert.equal(winRef, "file:///C:/Users/alice/repo/LeadRoster.tsx:457");
  assert.deepEqual(classifyMarkdownHref(winRef), {
    kind: "file",
    fileRef: "file:///C:/Users/alice/repo/LeadRoster.tsx:457",
  });

  const fileUriRef = renderHref("[LeadRoster](file:///Users/alice/repo/LeadRoster.tsx#L457-L460)");
  assert.equal(fileUriRef, "file:///Users/alice/repo/LeadRoster.tsx#L457-L460");

  // Dangerous schemes remain stripped by sanitize + urlTransform.
  assert.equal(renderHref("[xss](javascript:alert(1))"), undefined);
  assert.equal(renderHref("[xss2](javascript:457)"), undefined);
});

test("resolveRelativeFileRef resolves relative links/images against external and workspace base directories", () => {
  const base = "/Users/alice/Obsidian笔记/Project";
  assert.equal(resolveRelativeFileRef("./arch.md#L10-L20", base), "/Users/alice/Obsidian笔记/Project/arch.md:10-20");
  assert.equal(resolveRelativeFileRef("../INDEX.md", base), "/Users/alice/Obsidian笔记/INDEX.md");
  assert.equal(resolveRelativeFileRef("images/flow.png", base), "/Users/alice/Obsidian笔记/Project/images/flow.png");
  assert.equal(resolveRelativeFileRef("my%20note.md:5", base), "/Users/alice/Obsidian笔记/Project/my note.md:5");
  assert.equal(resolveRelativeFileRef("sub/", base), "/Users/alice/Obsidian笔记/Project/sub/");

  // Already-absolute references remain untouched.
  assert.equal(resolveRelativeFileRef("/tmp/abs.md", base), "/tmp/abs.md");
  assert.equal(resolveRelativeFileRef("~/other.md", base), "~/other.md");
  assert.equal(resolveRelativeFileRef("file:///tmp/a.md#L3", base), "file:///tmp/a.md#L3");

  // Windows & tilde base directories preserve separator & root prefix.
  assert.equal(
    resolveRelativeFileRef("../other.md:5", "C:\\Users\\alice\\Notes\\Sub"),
    "C:\\Users\\alice\\Notes\\other.md:5",
  );
  assert.equal(
    resolveRelativeFileRef("./pic.png", "~/Obsidian/Proj"),
    "~/Obsidian/Proj/pic.png",
  );
});

test("describeFilePreviewError and formatFileActionError distinguish unresolved_path from not_found", () => {
  const unresolvedZh = describeFilePreviewError(
    { code: "unresolved_path", message: "path cannot be resolved in current project or topic history" },
    "zh-CN",
  );
  assert.equal(unresolvedZh.title, "无法定位该文件");
  assert.match(unresolvedZh.subtitle, /文件名或相对路径/);

  const unresolvedEn = describeFilePreviewError(
    { code: "unresolved_path", message: "path cannot be resolved in current project or topic history" },
    "en",
  );
  assert.equal(unresolvedEn.title, "Unable to locate file");
  assert.match(unresolvedEn.subtitle, /filename or relative path/i);

  const notFoundZh = describeFilePreviewError({ code: "not_found", message: "file not found" }, "zh-CN");
  assert.equal(notFoundZh.title, "找不到该文件");
  assert.match(notFoundZh.subtitle, /移动、重命名或清理/);

  const actionUnresolved = formatFileActionError(
    new ApiError(404, "path cannot be resolved in current project or topic history", "unresolved_path", "runtime.py"),
    "fallback",
    "zh-CN",
  );
  assert.match(actionUnresolved, /无法定位该文件/);

  const actionNotFound = formatFileActionError(
    new ApiError(404, "file not found", "not_found", "C:\\missing.py"),
    "fallback",
    "zh-CN",
  );
  assert.match(actionNotFound, /找不到该文件/);
});
