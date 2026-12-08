/**
 * Images-API-Client.
 *
 * Endpunkte (gleiche Origin):
 *   GET    /api/images/list?page&pageSize&sort&dir&q&status&isTable → Paginierte + sortierte Analyse-Liste
 *   GET    /api/images/detail?hash=… → Vollständige Analyse-Zeile (On-Demand)
 *   POST   /api/images/reanalyze → { count, snapshot }
 *   POST   /api/images/queue/pause → Snapshot
 *   POST   /api/images/queue/resume → Snapshot
 *   POST   /api/images/queue/retry-errored → { count, snapshot }
 */
const API_BASE = '/api/images';

/**
 * Führt einen JSON-Request aus und liefert den Response-Body.
 * @param {string} path - Der API-Pfad
 * @param {object} [options={}] - Fetch-Optionen (method, body)
 * @returns {Promise<object>} Der Response-Body
 */
async function request(path, options = {}) {
  let res;
  try {
    res = await fetch(path, {
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      ...options,
    });
  } catch (err) {
    throw new Error('Connection to server failed.');
  }

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body.error || `Request failed with status ${res.status}`);
  }
  return body;
}

/**
 * Paginierte + sortierte Analyse-Liste (nur eine Seite) + optional UI-Filter.
 * @param {{page?:number, pageSize?:number, sort?:string, dir?:string, filter?:object}} [params={}]
 *   page: ≥1 (Default 1); pageSize: 10|20|50|100|0 (0=alle, Default 20);
 *   sort: updatedAt|status|path|page|imageName (Default updatedAt); dir: asc|desc (Default desc)
 *   filter: { q, status: string[], isTable: boolean|null }
 *     — nur gesetzte Werte werden gesendet (leerer Filter → keine Parameter).
 * @returns {Promise<{items:object[], total:number, page:number, pageSize:number, sort:string, dir:string}>}
 */
export const listImages = ({ page = 1, pageSize = 20, sort = 'updatedAt', dir = 'desc', filter } = {}) => {
  const q = new URLSearchParams({ page: String(page), pageSize: String(pageSize), sort, dir });
  if (filter) {
    if (filter.q) q.set('q', filter.q);
    if (Array.isArray(filter.status) && filter.status.length > 0) q.set('status', filter.status.join(','));
    if (filter.isTable === true) q.set('isTable', 'true');
    if (filter.isTable === false) q.set('isTable', 'false');
  }
  return request(`${API_BASE}/list?${q.toString()}`);
};

/** URL für das Original-Bild (wird per Hash ausgeliefert: GET /api/files/images/data). */
export const imageDataUrl = (hash) => `/api/files/images/data?hash=${encodeURIComponent(hash)}`;

/** Vollständige Analyse-Zeile (description, tableJson, model, error, Zeitstempel). */
export const getAnalysis = (hash) =>
  request(`${API_BASE}/detail?hash=${encodeURIComponent(hash)}`);

/** Re-Analyse: { hash } einzeln oder { path } alle Bilder einer Datei.
 *  Optional `detail` ('standard'|'detailed'|'exhaustive'): Detailgrad für den
 *  nächsten Vision-Call (ausführlichere Beschreibung, höheres Token-Limit). */
export const reanalyze = ({ hash, path, detail } = {}) =>
  request(`${API_BASE}/reanalyze`, { method: 'POST', body: JSON.stringify({ hash, path, detail }) });

/** Pause: Dispatcher stoppt, laufende Worker laufen zu Ende. */
export const pauseQueue = () => request(`${API_BASE}/queue/pause`, { method: 'POST' });

/** Resume: Dispatcher läuft weiter. */
export const resumeQueue = () => request(`${API_BASE}/queue/resume`, { method: 'POST' });

/** Retry: alle error-Zeilen zurück auf pending. */
export const retryErroredQueue = () => request(`${API_BASE}/queue/retry-errored`, { method: 'POST' });