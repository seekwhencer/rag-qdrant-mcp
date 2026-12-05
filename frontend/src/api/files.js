/**
 * Files-API-Client.
 *
 * Endpunkte (gleiche Origin):
 *   GET    /api/files/list?page&pageSize&sort&dir → Paginierte + sortierte File-Liste
 *   GET    /api/files/detail?path=… → Detail einer Datei (On-Demand)
 *   POST   /api/files/queue/pause  → Snapshot
 *   POST   /api/files/queue/resume → Snapshot
 *   POST   /api/files/queue/abort  → Snapshot
 *   POST   /api/files/queue/clear  → { count, snapshot }
 *   DELETE /api/files/queue/:jobId → { job, snapshot }
 *   DELETE /api/files/tombstones   → { count, snapshot }
 *   POST   /api/files/requeue      → { job, snapshot }
 */
const API_BASE = '/api/files';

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
 * Paginierte + sortierte File-Liste (nur eine Seite) + optional UI-Filter.
 * @param {{page?:number, pageSize?:number, sort?:string, dir?:string, filter?:object}} [params={}]
 *   page: ≥1 (Default 1); pageSize: 10|20|50|100|0 (0=alle, Default 20);
 *   sort: path|size|duration|mtime|status|lastEvent (Default mtime); dir: asc|desc (Default desc)
 *   filter: { q, sizeMin, sizeMax, durationMin, durationMax, status: string[], lastEvent }
 *     — nur gesetzte Werte werden gesendet (leerer Filter → keine Parameter).
 * @returns {Promise<{items:object[], total:number, page:number, pageSize:number, sort:string, dir:string}>}
 */
export const listFiles = ({ page = 1, pageSize = 20, sort = 'finishedAt', dir = 'desc', filter } = {}) => {
  const q = new URLSearchParams({ page: String(page), pageSize: String(pageSize), sort, dir });
  if (filter) {
    if (filter.q) q.set('q', filter.q);
    if (Number.isFinite(filter.sizeMin)) q.set('sizeMin', String(filter.sizeMin));
    if (Number.isFinite(filter.sizeMax)) q.set('sizeMax', String(filter.sizeMax));
    if (Number.isFinite(filter.durationMin)) q.set('durationMin', String(filter.durationMin));
    if (Number.isFinite(filter.durationMax)) q.set('durationMax', String(filter.durationMax));
    if (Array.isArray(filter.status) && filter.status.length > 0) q.set('status', filter.status.join(','));
    if (filter.lastEvent) q.set('lastEvent', filter.lastEvent);
  }
  return request(`${API_BASE}/list?${q.toString()}`);
};

/** Pause: Dispatcher stoppt, aktive Jobs laufen zu Ende. */
export const pauseQueue = () => request(`${API_BASE}/queue/pause`, { method: 'POST' });

/** Resume: Dispatcher läuft weiter. */
export const resumeQueue = () => request(`${API_BASE}/queue/resume`, { method: 'POST' });

/** Abort: alle pending → cancelled, aktive Jobs via AbortSignal. */
export const abortQueue = () => request(`${API_BASE}/queue/abort`, { method: 'POST' });

/** Retry: alle error-Jobs zurück auf pending. */
export const retryErroredQueue = () => request(`${API_BASE}/queue/retry-errored`, { method: 'POST' });

/** Queue leeren: alle Jobs außer den laufenden verwerfen. */
export const clearQueue = () => request(`${API_BASE}/queue/clear`, { method: 'POST' });

/** Tombstones entfernen: files-Zeilen mit Status 'deleted' löschen. */
export const deleteTombstones = () => request(`${API_BASE}/tombstones`, { method: 'DELETE' });

/** Pending-Job entfernen (nur pending löschbar). */
export const removeJob = (jobId) => request(`${API_BASE}/queue/${jobId}`, { method: 'DELETE' });

/** Requeue: Datei erneut in die Queue (force → neu verarbeiten, Qdrant-Daten vorher löschen). */
export const requeueFile = (path) =>
  request(`${API_BASE}/requeue`, { method: 'POST', body: JSON.stringify({ path }) });

/** Detail einer Datei (On-Demand): Snapshot-Shape + createdAt. */
export const getFileDetail = (path) =>
  request(`${API_BASE}/detail?path=${encodeURIComponent(path)}`);
