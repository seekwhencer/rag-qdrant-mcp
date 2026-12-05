import { useCallback, useEffect, useRef, useState, memo } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, RefreshCw, Trash2 } from 'lucide-react';
import { formatBytes, formatDuration, formatFinished, formatDateTime } from '../../utils/format.js';
import { listFiles, requeueFile, getFileDetail, deleteTombstones } from '../../api/files.js';
import { onFileUpdate } from '../../services/fileUpdates.js';
import { useAppSettings } from '../../services/appSettings.js';
import FilesFilter from './FilesFilter.jsx';
import { EMPTY_FILTER, buildApiFilter } from '../../utils/filesFilter.js';

/** Felder der Detail-Ansicht (On-Demand geladen). */
const DETAIL_FIELDS = [
  { key: 'chunkCount', label: 'files.detail.chunkCount', type: 'number' },
  { key: 'imageCount', label: 'files.detail.imageCount', type: 'number' },
  { key: 'mtime', label: 'files.detail.mtime', type: 'datetime' },
  { key: 'ctime', label: 'files.detail.ctime', type: 'datetime' },
  { key: 'processedAt', label: 'files.detail.processedAt', type: 'datetime' },
  { key: 'startedAt', label: 'files.detail.startedAt', type: 'datetime' },
  { key: 'finishedAt', label: 'files.detail.finishedAt', type: 'datetime' },
  { key: 'createdAt', label: 'files.detail.createdAt', type: 'datetime' },
  { key: 'updatedAt', label: 'files.detail.updatedAt', type: 'datetime' },
];

/** Sortierbare Spalten (key = API-Sort-Schlüssel, label = i18n-Key). */
const SORTABLE_COLUMNS = [
  { key: 'path', label: 'files.files.path' },
  { key: 'size', label: 'files.files.size' },
  { key: 'chunkCount', label: 'files.files.chunkCount' },
  { key: 'duration', label: 'files.files.duration' },
  { key: 'finishedAt', label: 'files.files.finishedAt' },
  { key: 'status', label: 'files.files.status' },
  { key: 'lastEvent', label: 'files.files.lastEvent' },
];

/** Erlaubte Seitenlängen (0 = alle). */
const PAGE_SIZE_OPTIONS = [10, 20, 50, 100, 0];

/** Debounce für den Refetch der File-Liste (ms): viele neue/entfernte Files
 *  (z. B. Copy/Extract) → ein einziger Refetch statt Dauerfeuer pro File. */
const REFETCH_DEBOUNCE_MS = 200;

/**
 * Detail-Zeile (aufgeklappt). Memoisiert: rendert nur, wenn detail/loading/error
 * der eigenen Datei sich ändern.
 */
const FileDetail = memo(function FileDetail({ detail, isLoading, hasError }) {
  const { t } = useTranslation();

  const renderValue = (field, value) => {
    if (value === null || value === undefined || value === '') return '—';
    if (field.type === 'number') return value;
    return formatDateTime(value);
  };

  return (
    <div className="files__grid-detail" role="row">
      {isLoading && <div className="files__detail-state">{t('files.detail.loading')}</div>}
      {!isLoading && hasError && (
        <div className="files__detail-state files__detail-state--error">
          {t('files.detail.error')}
        </div>
      )}
      {!isLoading && !hasError && detail && (
        <dl className="files__detail">
          {DETAIL_FIELDS.map((field) => (
            <div key={field.key} className="files__detail-item">
              <dt className="files__detail-label">{t(field.label)}</dt>
              <dd className="files__detail-value">{renderValue(field, detail[field.key])}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
});

/**
 * Eine Datei-Zeile. Memoisiert: rendert nur, wenn file/isExpanded/isBusy sich
 * ändern — nicht bei Page-/Sort-/Detail-Wechseln anderer Zeilen.
 */
const FileRow = memo(function FileRow({
  file,
  isExpanded,
  isBusy,
  onToggleExpand,
  onRequeue,
  detail,
  isLoading,
  hasError,
}) {
  const { t } = useTranslation();
  const finished = file.finishedAt ? formatFinished(file.finishedAt) : null;

  return (
    <div className={`files__grid-row${isExpanded ? ' files__row--expanded' : ''}`} role="row">
      <div className="files__grid-cell files__cell--mono" role="gridcell">
        <button
          type="button"
          className="files__expand-btn"
          onClick={() => onToggleExpand(file.path)}
          aria-expanded={isExpanded}
          title={isExpanded ? t('files.detail.collapse') : t('files.detail.expand')}
        >
          <ChevronRight
            size={14}
            className={`files__chevron${isExpanded ? ' files__chevron--open' : ''}`}
          />
        </button>
        {file.path}
      </div>
      <div className="files__grid-cell files__cell--mono" role="gridcell">
        {file.status === 'deleted' ? '—' : formatBytes(file.size)}
      </div>
      <div className="files__grid-cell files__cell--mono" role="gridcell">
        {file.chunkCount != null ? file.chunkCount : '—'}
      </div>
      <div className="files__grid-cell files__cell--mono" role="gridcell">
        {file.processingDurationMs ? formatDuration(file.processingDurationMs) : '—'}
      </div>
      <div className="files__grid-cell files__cell--mono" role="gridcell">
        {finished ? (
          <span className="files__finished">
            <span className="files__finished-time">{finished.time}</span>
            {finished.date && <span className="files__finished-date">{finished.date}</span>}
          </span>
        ) : (
          '—'
        )}
      </div>
      <div className="files__grid-cell" role="gridcell">
        <span className={`files__status files__status--${file.status}`}>
          {t(`files.status.${file.status}`)}
        </span>
      </div>
      <div className="files__grid-cell" role="gridcell">
        <span className={`files__tag files__tag--${file.lastEvent}`}>
          {t(`files.event.${file.lastEvent}`)}
        </span>
      </div>
      <div className="files__grid-cell" role="gridcell">
        <button
          type="button"
          className="btn btn--secondary btn--xs"
          title={t('files.files.requeue')}
          disabled={isBusy}
          onClick={() => onRequeue(file.path)}
        >
          <RefreshCw size={14} className={isBusy ? 'files__spin' : ''} />
        </button>
      </div>
      {isExpanded && (
        <FileDetail detail={detail} isLoading={isLoading} hasError={hasError} />
      )}
    </div>
  );
});

/**
 * Files-Liste (self-contained): holt die Liste per `GET /api/files/list`
 * (server-seitig sortiert + paginiert) — NICHT per WebSocket.
 *
 * Technisch eine DIV-Grid (kein <table>):
 *   - Der Wrapper (`.files__table-wrap`) + Kopf + Pagination bleiben MONTIERT.
 *     Nur der Body (`.files__grid-body`) wird ausgetauscht → kein "Blitzen".
 *   - Beim Page-/Sort-Wechsel bleiben die alten Zeilen sichtbar, bis die neuen
 *     ankommen (kein Clearing auf `loading`).
 *   - Zeilen sind memoisiert (`FileRow`/`FileDetail`): nur die betroffene Zeile
 *     rendert neu (Expand, Requeue, Detail-Load), nicht die ganze Liste.
 *
 * WS-Single-File-Events (`file`/`file:removed`) werden nur angewendet, wenn
 * die Datei auf der aktuell geladenen Seite ist (A4):
 *   - upsert:  Zeile ersetzen, sonst ignorieren
 *   - removed: Zeile entfernen + Refetch (Backfill)
 *
 * Aktionen: Requeue (Datei erneut in die Queue → Qdrant-Daten werden gelöscht + neu verarbeitet).
 * Aufklappbar: jede Zeile lädt On-Demand die Detail-Daten (`GET /api/files/detail`).
 */
export default function FilesTable({ tombstoneCount = 0 }) {
  const { t } = useTranslation();
  const app = useAppSettings();

  const [sort, setSort] = useState(app.filesSortKey);
  const [dir, setDir] = useState(app.filesSortDir);
  const [pageSize, setPageSize] = useState(app.filesPageSize);
  const [page, setPage] = useState(1);
  const [items, setItems] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [busyPath, setBusyPath] = useState(null);
  const [busyTombstones, setBusyTombstones] = useState(false);
  const [expandedPaths, setExpandedPaths] = useState(() => new Set());
  const [details, setDetails] = useState({});
  const [loadingPaths, setLoadingPaths] = useState(() => new Set());
  const [errorPaths, setErrorPaths] = useState(() => new Set());
  // UI-Filter (Stichwort, Size, Duration, Status, Last event).
  const [filter, setFilter] = useState(EMPTY_FILTER);

  /** Filter ändern + auf Seite 1 zurück (sonst könnte die aktuelle Seite leer sein). */
  const handleFilterChange = useCallback((next) => {
    setFilter(next);
    setPage(1);
  }, []);

  // Refs: halten Callbacks stabil (für memo) + vermeiden Stale-Closures.
  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);
  const expandedRef = useRef(expandedPaths);
  useEffect(() => {
    expandedRef.current = expandedPaths;
  }, [expandedPaths]);
  const detailsRef = useRef(details);
  useEffect(() => {
    detailsRef.current = details;
  }, [details]);
  const loadingPathsRef = useRef(loadingPaths);
  useEffect(() => {
    loadingPathsRef.current = loadingPaths;
  }, [loadingPaths]);

  /** Manueller Refetch-Trigger (z. B. Backfill nach `file:removed`). */
  const refetch = useCallback(() => setReloadKey((k) => k + 1), []);

  // Debounced Refetch: mehrere File-Events (Copy/Extract) → ein einziger
  // Refetch (Trailing-Debounce: feuert 200 ms nach dem letzten Event).
  const refetchTimerRef = useRef(null);
  const scheduleRefetch = useCallback(() => {
    if (refetchTimerRef.current) clearTimeout(refetchTimerRef.current);
    refetchTimerRef.current = setTimeout(() => {
      refetchTimerRef.current = null;
      refetch();
    }, REFETCH_DEBOUNCE_MS);
  }, [refetch]);
  // Timer bei Unmount räumen (kein Refetch nach dem Aufräumen).
  useEffect(
    () => () => {
      if (refetchTimerRef.current) clearTimeout(refetchTimerRef.current);
    },
    []
  );

  // Liste laden (server-seitig sortiert + paginiert + gefiltert).
  // WICHTIG: `items` wird NICHT gecleart → alte Zeilen bleiben sichtbar, bis
  // die neuen ankommen (kein Blitzen beim Page-/Sort-/Filter-Wechsel).
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    listFiles({ page, pageSize, sort, dir, filter: buildApiFilter(filter) })
      .then((res) => {
        if (cancelled) return;
        setItems(res.items);
        setTotal(res.total);
        // page clampen (falls total gesunken ist).
        const pageCount = pageSize === 0 ? 1 : Math.max(1, Math.ceil(res.total / pageSize));
        if (page > pageCount) setPage(pageCount);
      })
      .catch((err) => {
        if (!cancelled) setError(err.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [page, pageSize, sort, dir, filter, reloadKey]);

  /**
   * Detail-Daten einer Datei laden (On-Demand). Stabil (useCallback + Refs) →
   * memoisierte Zeilen bleiben referenziell gleich.
   */
  const loadDetail = useCallback(async (path) => {
    if (loadingPathsRef.current.has(path)) return;
    setLoadingPaths((prev) => new Set(prev).add(path));
    setErrorPaths((prev) => {
      const next = new Set(prev);
      next.delete(path);
      return next;
    });
    try {
      const detail = await getFileDetail(path);
      setDetails((prev) => ({ ...prev, [path]: detail }));
    } catch {
      setErrorPaths((prev) => new Set(prev).add(path));
    } finally {
      setLoadingPaths((prev) => {
        const next = new Set(prev);
        next.delete(path);
        return next;
      });
    }
  }, []);

  // WS-Single-File-Events (einmalig abonniert).
  useEffect(
    () =>
      onFileUpdate((evt) => {
        if (evt.type === 'upsert') {
          const cur = itemsRef.current;
          const idx = cur.findIndex((i) => i.path === evt.entry.path);
          if (idx === -1) {
            // Neue/geänderte Datei NICHT auf dieser Seite → debounced Refetch,
            // sonst würde sie nie erscheinen. Bei vielen Files (Copy/Extract)
            // feuert das nur EINMAL (Debounce), nicht pro File.
            scheduleRefetch();
            return;
          }
          const next = [...cur];
          next[idx] = evt.entry; // Zeile ersetzen
          setItems(next);
          // Detail-Cache: Datei hat sich geändert (z. B. neu verarbeitet) →
          // Cache ist stale. Zeile offen → sofort frische Daten laden;
          // sonst Cache verwerfen (nächstes Aufklappen lädt neu).
          const cached = detailsRef.current[evt.entry.path];
          if (cached && cached.updatedAt !== evt.entry.updatedAt) {
            if (expandedRef.current.has(evt.entry.path)) {
              loadDetail(evt.entry.path);
            } else {
              setDetails((prev) => {
                const n = { ...prev };
                delete n[evt.entry.path];
                return n;
              });
            }
          }
        } else if (evt.type === 'removed') {
          const cur = itemsRef.current;
          if (!cur.some((i) => i.path === evt.path)) return; // nicht hier → ignorieren
          setItems(cur.filter((i) => i.path !== evt.path)); // Zeile entfernen
          scheduleRefetch(); // Seite neu laden (Backfill, debounced)
        }
      }),
    [scheduleRefetch, loadDetail]
  );

  /** Spaltenkopf-Klick: neue Spalte → sort + dir=desc; aktive Spalte → dir toggeln. Immer Seite 1. */
  const handleSort = (key) => {
    if (key === sort) {
      setDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSort(key);
      setDir('desc');
    }
    setPage(1);
  };

  const handlePageSizeChange = (value) => {
    setPageSize(value);
    setPage(1);
  };

  const handleRequeue = useCallback(async (path) => {
    setBusyPath(path);
    try {
      await requeueFile(path);
    } catch {
      // Update kommt über den Stream (file-Event); Button bleibt bedienbar.
    } finally {
      setBusyPath(null);
    }
  }, []);

  /**
   * Tombstones entfernen (files-Zeilen mit Status 'deleted'). Die Zeilen
   * verschwinden über die WS-Events (`file:removed`) aus der Liste; der
   * Zähler (Stats-Snapshot) aktualisiert den Button.
   */
  const handleDeleteTombstones = useCallback(async () => {
    setBusyTombstones(true);
    try {
      await deleteTombstones();
    } catch {
      // Update kommt über den Stream; Button bleibt bedienbar.
    } finally {
      setBusyTombstones(false);
    }
  }, []);

  /**
   * Zeile auf-/zuklappen. Beim Aufklappen werden die Detail-Daten On-Demand
   * geladen — aber nur, wenn der Cache fehlt oder STALE ist (Datei wurde
   * zwischenzeitlich geändert, z. B. neu verarbeitet → `updatedAt` weicht ab).
   * Unveränderte Dateien nutzen den Cache (kein unnötiger Request).
   * Stabil (useCallback + Refs) → memoisierte Zeilen bleiben referenziell gleich.
   */
  const handleToggleExpand = useCallback(
    (path) => {
      const willExpand = !expandedRef.current.has(path);
      setExpandedPaths((prev) => {
        const next = new Set(prev);
        if (next.has(path)) next.delete(path);
        else next.add(path);
        return next;
      });

      if (!willExpand) return;
      const cached = detailsRef.current[path];
      const entry = itemsRef.current.find((i) => i.path === path);
      const stale = !cached || (entry && cached.updatedAt !== entry.updatedAt);
      if (stale) loadDetail(path);
    },
    [loadDetail]
  );

  const pageCount = pageSize === 0 ? 1 : Math.max(1, Math.ceil(total / pageSize));

  return (
    <>
      <FilesFilter filter={filter} onChange={handleFilterChange} />
      <div className="files__table-wrap">
      <div className="files__grid" role="table">
        {/* Kopf: bleibt montiert. Nur das Icon der aktiven Spalte ändert sich beim Sortieren. */}
        <div className="files__grid-head" role="row">
          {SORTABLE_COLUMNS.map((col) => (
            <div
              key={col.key}
              className="files__grid-cell files__grid-cell--head files__grid-cell--sortable"
              role="columnheader"
              aria-sort={sort === col.key ? (dir === 'asc' ? 'ascending' : 'descending') : undefined}
            >
              <button type="button" className="files__sort-btn" onClick={() => handleSort(col.key)}>
                {t(col.label)}
                {sort === col.key &&
                  (dir === 'asc' ? (
                    <ArrowUp size={12} className="files__sort-icon" />
                  ) : (
                    <ArrowDown size={12} className="files__sort-icon" />
                  ))}
              </button>
            </div>
          ))}
          <div className="files__grid-cell files__grid-cell--head" role="columnheader">
            {t('files.queue.actions')}
          </div>
        </div>

        {/* Body: wird ausgetauscht (Loading/Empty/Error/Zeilen) — Wrapper + Kopf bleiben. */}
        <div className="files__grid-body">
          {error ? (
            <div className="files__grid-state">
              <span>{error}</span>
              <button type="button" className="btn btn--secondary btn--xs" onClick={refetch}>
                <RefreshCw size={14} />
                <span>{t('files.retry')}</span>
              </button>
            </div>
          ) : items.length === 0 ? (
            loading ? (
              <div className="files__grid-state">{t('files.loading')}</div>
            ) : (
              <p className="files__empty">{t('files.empty.files')}</p>
            )
          ) : (
            items.map((f) => (
              <FileRow
                key={f.path}
                file={f}
                isExpanded={expandedPaths.has(f.path)}
                isBusy={busyPath === f.path}
                onToggleExpand={handleToggleExpand}
                onRequeue={handleRequeue}
                detail={details[f.path]}
                isLoading={loadingPaths.has(f.path)}
                hasError={errorPaths.has(f.path)}
              />
            ))
          )}
        </div>
      </div>

      {/* Footer: bleibt montiert, zeigt immer die aktuelle Seite. */}
      <div className="files__pagination">
        <div className="files__page-size">
          <label htmlFor="files-page-size">{t('files.pageSize.label')}</label>
          <select
            id="files-page-size"
            value={pageSize}
            onChange={(e) => handlePageSizeChange(Number(e.target.value))}
          >
            {PAGE_SIZE_OPTIONS.map((size) => (
              <option key={size} value={size}>
                {size === 0 ? t('files.pageSize.all') : size}
              </option>
            ))}
          </select>
        </div>
        {pageSize !== 0 && (
          <div className="files__pagination-nav">
            <button
              type="button"
              className="btn btn--secondary btn--xs"
              disabled={page <= 1}
              onClick={() => setPage(page - 1)}
            >
              <ChevronLeft size={14} />
            </button>
            <span>
              {page} / {pageCount}
            </span>
            <button
              type="button"
              className="btn btn--secondary btn--xs"
              disabled={page >= pageCount}
              onClick={() => setPage(page + 1)}
            >
              <ChevronRight size={14} />
            </button>
          </div>
        )}
      </div>

      {/* Ende der Liste: Tombstones (Gelöschte-Einträge) entfernen. */}
      {tombstoneCount > 0 && (
        <div className="files__tombstones">
          <button
            type="button"
            className="btn btn--secondary btn--xs"
            disabled={busyTombstones}
            onClick={handleDeleteTombstones}
          >
            <Trash2 size={14} />
            <span>{t('files.files.deleteTombstones', { count: tombstoneCount })}</span>
          </button>
        </div>
      )}
    </div>
    </>
  );
}
