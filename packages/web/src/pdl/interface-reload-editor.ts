// This route mounts the collaborative editor for DOCX. The plugin does not expose
// unsaved state to the top-level page, so protect the frame even while it loads.
export function hasOpenWorkspaceDocumentEditor(document: Document): boolean {
  const frames = document.querySelectorAll<HTMLIFrameElement>('iframe[src^="/workspace-document?"]');
  return Array.from(frames).some((frame) => /\.docx$/i.test(new URL(frame.src).searchParams.get('path') ?? ''));
}
