import { MemoryWatcherAuthor } from '@/components/memory/page/MemoryAuthorBadge';
import { ShellCatAvatar } from '@/components/shell/ShellCatAvatar';
import { useShellCopy } from '@/components/shell/shell-copy';
import { useShellLanguage } from '@/components/shell/shell-language';
import { useCatData } from '@/hooks/useCatData';
import { approvalMemberCopy } from './approval-member.shell-copy';

/** Readable decision participants from the same registry as Chat; an unknown address is not a name. */
export function ApprovalMember({
  catId,
  showModel = true,
  anonymousWatcher = false,
}: {
  catId: string;
  showModel?: boolean;
  anonymousWatcher?: boolean;
}) {
  const { getCatById } = useCatData({ fetch: false });
  const t = useShellCopy(approvalMemberCopy);
  const language = useShellLanguage();
  const cat = catId ? getCatById(catId) : undefined;
  if (anonymousWatcher) {
    const catName = cat ? cat.nickname?.trim() || cat.displayName : '';
    if (catId && catName) {
      return <MemoryWatcherAuthor catId={catId} catName={catName} size={20} language={language} fetchCats={false} />;
    }
    return <span className="inline-flex max-w-full items-center gap-1.5 align-middle">{t.watcher}</span>;
  }
  return (
    <span className="inline-flex max-w-full items-center gap-1.5 align-middle">
      <ShellCatAvatar catId={catId} size={20} />
      <span className="min-w-0 break-words">
        {cat ? cat.nickname?.trim() || cat.displayName : t.unavailable}
        {showModel && cat?.defaultModel ? (
          <span className="text-[var(--shell-muted)]"> · {cat.defaultModel}</span>
        ) : null}
      </span>
    </span>
  );
}
