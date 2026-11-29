import type { ArtifactShelf } from '@cat-cafe/shared';

export function ArtifactShelfTabs({
  shelf,
  workCount,
  materialCount,
  showMaterials,
  labels,
  onChange,
}: {
  shelf: ArtifactShelf;
  workCount: number | null;
  materialCount: number | null;
  showMaterials: boolean;
  labels: { work: string; material: string; count: (count: number) => string };
  onChange: (shelf: ArtifactShelf) => void;
}) {
  return (
    <h2 className="flex items-center gap-3 text-sm">
      {(['work', ...(showMaterials ? ['material' as const] : [])] as const).map((value) => {
        const count = value === 'work' ? workCount : materialCount;
        return (
          <button
            key={value}
            type="button"
            data-artifact-shelf={value}
            aria-pressed={shelf === value}
            className={`shell-focusable ${shelf === value ? 'font-semibold text-cafe' : 'font-normal text-cafe-secondary'}`}
            onClick={() => onChange(value)}
          >
            {labels[value]}
            {count === null ? '' : ` · ${labels.count(count)}`}
          </button>
        );
      })}
    </h2>
  );
}
