/**
 * Konstanten + Helfer für den File-List-Filter.
 *
 * Die Slider haben einen festen, großzügigen Wertebereich. Ein Wert am
 * jeweiligen Rand (Min = 0, Max = *_MAX) bedeutet "kein Filter" und wird
 * NICHT an die API gesendet (sonst wäre z. B. `size <= 1GB` ein echter Filter).
 */

/** Maximalgröße für den Size-Slider: 1 GB (Bytes). */
export const SIZE_MAX = 1073741824;
/** Schrittweite Size-Slider: 1 MB (Bytes). */
export const SIZE_STEP = 1048576;

/** Maximaldauer für den Duration-Slider: 1 Stunde (ms). */
export const DURATION_MAX = 3600000;
/** Schrittweite Duration-Slider: 1 s (ms). */
export const DURATION_STEP = 1000;

/** Alle Status-Werte (Reihenfolge = Anzeige im Filter). */
export const ALL_STATUSES = [
  'pending',
  'processing',
  'done',
  'error',
  'cancelled',
  'deleted',
  'skipped',
];

/** Alle Event-Werte (Reihenfolge = Anzeige im Filter). */
export const ALL_EVENTS = ['create', 'modify', 'delete', 'null'];

/** Leerer Filter (keine Einschränkung). */
export const EMPTY_FILTER = {
  q: '',
  sizeMin: 0,
  sizeMax: SIZE_MAX,
  durationMin: 0,
  durationMax: DURATION_MAX,
  status: [],
  lastEvent: '',
};

/**
 * Baut aus dem UI-Filter-Objekt den API-Filter (nur aktive Werte).
 * Werte am Slider-Rand (0 bzw. *_MAX) gelten als "kein Filter" und werden
 * weggelassen. Gibt `null` zurück, wenn gar kein Filter aktiv ist.
 * @param {object} filter - UI-Filter (Shape wie EMPTY_FILTER)
 * @returns {object|null} API-Filter oder null
 */
export function buildApiFilter(filter) {
  if (!filter) return null;
  const api = {};
  if (filter.q && filter.q.trim() !== '') api.q = filter.q.trim();
  if (Number.isFinite(filter.sizeMin) && filter.sizeMin > 0) api.sizeMin = filter.sizeMin;
  if (Number.isFinite(filter.sizeMax) && filter.sizeMax < SIZE_MAX) api.sizeMax = filter.sizeMax;
  if (Number.isFinite(filter.durationMin) && filter.durationMin > 0) api.durationMin = filter.durationMin;
  if (Number.isFinite(filter.durationMax) && filter.durationMax < DURATION_MAX) api.durationMax = filter.durationMax;
  if (Array.isArray(filter.status) && filter.status.length > 0) api.status = filter.status;
  if (filter.lastEvent) api.lastEvent = filter.lastEvent;
  return Object.keys(api).length > 0 ? api : null;
}

/** Ist irgendein Filter aktiv? */
export function hasActiveFilter(filter) {
  return buildApiFilter(filter) !== null;
}
