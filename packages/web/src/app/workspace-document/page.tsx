import '../globals.css';
import { SessionBootstrap } from '@/components/SessionBootstrap';
import { WorkspaceOfficeSurface } from '@/components/workbench/content-editor/WorkspaceOfficeSurface';
import { WorkspacePluginFilePreview } from '@/components/workbench/WorkspacePluginFilePreview';
import { ThemeTokenStylesheet } from '../ThemeTokenStylesheet';

export default async function WorkspaceDocumentPage({
  searchParams,
}: {
  searchParams: Promise<{ worktreeId?: string; path?: string; mode?: string; embedded?: string }>;
}) {
  const { worktreeId, path, mode, embedded } = await searchParams;
  if (typeof worktreeId !== 'string' || !worktreeId || typeof path !== 'string' || !path) return null;
  const target = { worktreeId, path };
  return (
    <>
      <ThemeTokenStylesheet />
      <SessionBootstrap />
      <main className="flex h-dvh min-h-0 flex-col overflow-hidden bg-cafe-surface-sunken">
        {mode === 'edit' && /\.docx$/i.test(path) ? (
          <WorkspaceOfficeSurface worktreeId={worktreeId} path={path} embedded={embedded === '1'} />
        ) : (
          <WorkspacePluginFilePreview
            target={target}
            embedded={embedded === '1'}
            showPluginSettings={/\.(docx|pdf|pptx|xlsx)$/i.test(path)}
            fallback={<p className="p-4 text-sm text-cafe-muted">暂无文件预览。</p>}
          />
        )}
      </main>
    </>
  );
}
