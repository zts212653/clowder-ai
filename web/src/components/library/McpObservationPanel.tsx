import { Terminal } from "lucide-react";
import type { LibraryMcpObservation } from "../../lib/api/library";
import { useI18n } from "../../lib/i18n";
import { sourceStateTags } from "./mcpSourceObservation";

export function McpObservationPanel({ observations }: { observations?: LibraryMcpObservation[] }) {
  const { L } = useI18n();
  const rows = observations?.map((row) => ({ row, tags: sourceStateTags(row, L) }))
    .filter(({ tags }) => tags.length > 0);
  if (!rows?.length) return null;
  return (
    <>
      <div className="lib-group-head">
        <span className="lib-group-label">{L("需要关注的配置", "Configurations to check")}</span>
      </div>
      <div className="lib-card">
        {rows.map(({ row, tags }) => (
          <div className="lib-row is-stacked lib-mcp-row lib-set" key={row.name}>
            <div className="lib-row-main">
              <span className="lib-glyph"><Terminal size={14} /></span>
              <div className="lib-who">
                <div className="lib-name-line">
                  <span className="lib-name is-mono-name" title={row.name}>{row.name}</span>
                  {tags.map(({ label, warn }) => (
                    <span key={label} className={warn ? "lib-tag is-warn" : "lib-tag"}>{label}</span>
                  ))}
                </div>
                {row.agents?.length ? (
                  <div className="lib-sub is-mono" title={row.configPath}>{row.agents.join(" · ")}</div>
                ) : null}
              </div>
            </div>
          </div>
        ))}
      </div>
    </>
  );
}
