import type { CommonsTableSummary } from "../../lib/api";
import { useI18n } from "../../lib/i18n";

export interface DataSchemaPanelProps {
  tableSummary: CommonsTableSummary;
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
}

export function DataSchemaPanel({ tableSummary, copiedKey, onCopy }: DataSchemaPanelProps) {
  const { L } = useI18n();

  return (
    <div className="data-schema-wrap">
      <div className="data-schema-head">
        <h4 className="data-schema-title">
          {L(`字段清单（${tableSummary.columns.length} 列）`, `Columns (${tableSummary.columns.length})`)}
        </h4>
      </div>
      <table className="data-schema-cols">
        <thead>
          <tr>
            <th>{L("列名", "Column")}</th>
            <th>{L("类型", "Type")}</th>
            <th>{L("主键", "Primary Key")}</th>
            <th>{L("约束", "Nullable")}</th>
            <th>{L("默认值", "Default")}</th>
          </tr>
        </thead>
        <tbody>
          {tableSummary.columns.map((c) => (
            <tr key={c.name}>
              <td>
                <span className="data-cell-num">{c.name}</span>
              </td>
              <td>
                <span className="data-type-tag">{c.type || "ANY"}</span>
              </td>
              <td>
                {c.pk ? <span className="data-pk-tag">PK</span> : <span className="data-cell-null">—</span>}
              </td>
              <td>{c.notNull ? "NOT NULL" : <span className="data-cell-null">{L("可空", "Nullable")}</span>}</td>
              <td>
                {c.defaultValue ? (
                  <span className="data-cell-json">{c.defaultValue}</span>
                ) : (
                  <span className="data-cell-null">—</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="data-schema-head">
        <h4 className="data-schema-title">{L("建表定义（sqlite_schema）", "DDL (sqlite_schema)")}</h4>
        {tableSummary.ddl && (
          <button
            type="button"
            className="data-mini-btn"
            onClick={() => onCopy(`ddl::${tableSummary.name}`, tableSummary.ddl)}
          >
            {copiedKey === `ddl::${tableSummary.name}` ? L("已复制", "Copied") : L("复制 SQL", "Copy SQL")}
          </button>
        )}
      </div>
      <pre className="data-ddl-block">{tableSummary.ddl || L("-- 无 DDL 定义", "-- No DDL available")}</pre>
    </div>
  );
}
