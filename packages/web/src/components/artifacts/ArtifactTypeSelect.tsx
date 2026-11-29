import { matchesWorkType, type ThreadArtifactDTO, WORK_TYPE_FILTERS, type WorkTypeFilter } from '@cat-cafe/shared';

export function ArtifactTypeSelect({
  value,
  artifacts,
  onChange,
  label,
  allTypes,
  labels,
}: {
  value: WorkTypeFilter;
  artifacts: readonly ThreadArtifactDTO[];
  onChange: (value: WorkTypeFilter) => void;
  label: string;
  allTypes: string;
  labels: Record<WorkTypeFilter, string>;
}) {
  return (
    <select
      aria-label={label}
      value={value}
      className="v2-works-type shell-focusable"
      onChange={(event) => onChange(event.target.value as WorkTypeFilter)}
    >
      <option value="all">{allTypes}</option>
      {WORK_TYPE_FILTERS.filter((type) => type !== 'all').map((type) => {
        const count = artifacts.filter((item) => matchesWorkType(item, type)).length;
        return count || type === value ? (
          <option key={type} value={type}>
            {labels[type]}
            {count ? ` · ${count}` : ''}
          </option>
        ) : null;
      })}
    </select>
  );
}
