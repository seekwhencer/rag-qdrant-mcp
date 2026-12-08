/**
 * Rendert eine extrahierte Tabelle (table_json) als HTML-Tabelle.
 *
 * Unterstützte Shapes (spiegelt ImageAnalysisService._tableMarkdown):
 *   - { title, headers, rows }   — einzelne Tabelle (title optional/null)
 *   - { tables: [{…}, …] }       — mehrere Tabellen
 *   - [{…}, …]                   — mehrere Tabellen (Array direkt, multipleTables-Modus)
 *
 * Zellen sind Strings; React escaped die Inhalte (kein dangerouslySetInnerHTML).
 */

/** Prüft, ob ein Wert eine gerenderte Tabelle ist (headers-Array Pflicht). */
function isTable(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.headers);
}

/** tableJson → Liste von Tabellen (leere Liste = nichts renderbar). */
function normalizeTables(tableJson) {
  if (!tableJson) return [];
  if (Array.isArray(tableJson)) return tableJson.filter(isTable);
  if (Array.isArray(tableJson.tables)) return tableJson.tables.filter(isTable);
  if (isTable(tableJson)) return [tableJson];
  return [];
}

/** Eine einzelne Tabelle ({ title, headers, rows }). */
function Table({ table }) {
  const headers = Array.isArray(table.headers) ? table.headers : [];
  const rows = Array.isArray(table.rows) ? table.rows : [];

  return (
    <div className="images__table-viewer-table">
      {table.title ? <div className="images__table-viewer-title">{table.title}</div> : null}
      <table className="images__table-viewer-grid">
        {headers.length > 0 && (
          <thead>
            <tr>
              {headers.map((header, i) => (
                <th key={i}>{header}</th>
              ))}
            </tr>
          </thead>
        )}
        <tbody>
          {rows.map((row, ri) => (
            <tr key={ri}>
              {(Array.isArray(row) ? row : []).map((cell, ci) => (
                <td key={ci}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** true, wenn tableJson mindestens eine renderbare Tabelle enthält. */
export function hasRenderableTable(tableJson) {
  return normalizeTables(tableJson).length > 0;
}

export default function ImageTableViewer({ tableJson }) {
  const tables = normalizeTables(tableJson);
  if (tables.length === 0) return null;

  return (
    <div className="images__table-viewer">
      {tables.map((table, i) => (
        <Table key={i} table={table} />
      ))}
    </div>
  );
}