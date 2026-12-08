import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronLeft, ChevronRight, LayoutGrid, List, Search, X } from 'lucide-react';
import { listImages, getAnalysis, reanalyze } from '../../api/images.js';
import { onImageUpdate } from '../../services/imageUpdates.js';
import ImagesTable from './ImagesTable.jsx';
import ImagesGallery from './ImagesGallery.jsx';
import ImageLightbox from './ImageLightbox.jsx';

/** Erlaubte Seitenlängen (0 = alle). */
const PAGE_SIZE_OPTIONS = [10, 20, 50, 100, 0];

/** Debounce für den Refetch der Analyse-Liste (ms): viele Events (z. B. Datei
 *  neu verarbeitet) → ein einziger Refetch statt Dauerfeuer pro Zeile. */
const REFETCH_DEBOUNCE_MS = 200;

/** Debounce für die Stichwort-Suche (ms): API-Query folgt erst nach 400 ms
 *  Pause beim Tippen (Eingabefeld bleibt sofort reaktiv). */
const SEARCH_DEBOUNCE_MS = 400;

/** Alle Status-Werte der Bild-Analyse (Reihenfolge = Anzeige im Filter). */
const ALL_STATUSES = ['pending', 'processing', 'done', 'error', 'skipped'];

/** Detailgrad für die Re-Analyse (wird an POST /api/images/reanalyze übergeben;
 *  serverseitig: Prompt-Zusatz + höheres max_tokens pro Vision-Call). */
const DETAIL_LEVELS = ['standard', 'detailed', 'exhaustive'];

/** Leerer Filter (keine Einschränkung). */
const EMPTY_FILTER = { q: '', status: [], isTable: null };

/**
 * Container der Bild-Analyse-Liste (self-contained): holt die Liste per
 * `GET /api/images/list` (server-seitig sortiert + paginiert) — NICHT per
 * WebSocket — und stellt zwei Ansichten um:
 *   - Listenansicht (`ImagesTable`, 9-Spalten-Tabelle mit Aufklapp-Details)
 *   - Galerieansicht (`ImagesGallery`, Kartenraster)
 * Filter, Sortierung, Pagination und WS-Sync sind beiden Ansichten gemeinsam;
 * der Klick auf ein Bild (Thumbnail bzw. Galerie-Karte) öffnet die Lightbox
 * (`ImageLightbox`).
 *
 * WS-Single-Events (`analysis`/`analysis:removed`) werden nur angewendet, wenn
 * die Zeile auf der aktuell geladenen Seite ist:
 *   - upsert:  Zeile ersetzen (path/imageName/page bleiben erhalten),
 *              sonst debounced Refetch (200 ms)
 *   - removed: Zeile entfernen + Refetch (Backfill)
 *
 * Aktionen: Re-Analyse (Zeile zurück auf pending; Update kommt über den Stream).
 * Aufklappbar (Listenansicht): jede Zeile lädt On-Demand die Detail-Daten
 * (`GET /api/images/detail`).
 */
export default function ImagesList() {
  const { t } = useTranslation();

  const [view, setView] = useState('list');
  const [sort, setSort] = useState('updatedAt');
  const [dir, setDir] = useState('desc');
  const [pageSize, setPageSize] = useState(20);
  const [page, setPage] = useState(1);
  const [items, setItems] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [busyHash, setBusyHash] = useState(null);
  const [expandedHashes, setExpandedHashes] = useState(() => new Set());
  const [details, setDetails] = useState({});
  const [loadingHashes, setLoadingHashes] = useState(() => new Set());
  const [errorHashes, setErrorHashes] = useState(() => new Set());
  // UI-Filter (Stichwort, Status, Tabelle).
  const [filter, setFilter] = useState(EMPTY_FILTER);
  // Entprelltes Stichwort (400 ms): die API-Query nutzt diesen Wert, das
  // Eingabefeld folgt sofortiger Tippen.
  const [debouncedQ, setDebouncedQ] = useState('');
  // Detailgrad für die Re-Analyse (gilt für alle Re-Analyse-Buttons in dieser Ansicht).
  const [detailLevel, setDetailLevel] = useState('standard');
  // Lightbox: Index des angezeigten Bildes in `items` (null = geschlossen).
  const [lightboxIndex, setLightboxIndex] = useState(null);

  /** Filter ändern + auf Seite 1 zurück (sonst könnte die aktuelle Seite leer sein). */
  const handleFilterChange = useCallback((next) => {
    setFilter(next);
    setPage(1);
    // Stichwort geleert (z. B. Reset/X-Clear) → Debounce überspringen.
    if (next.q === '') setDebouncedQ('');
  }, []);

  // Stichwort entprellen: neuer Timer pro Eingabe, API-Query wartet 400 ms.
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(filter.q), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [filter.q]);

  // Refs: halten Callbacks stabil (für memo) + vermeiden Stale-Closures.
  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);
  const expandedRef = useRef(expandedHashes);
  useEffect(() => {
    expandedRef.current = expandedHashes;
  }, [expandedHashes]);
  const detailsRef = useRef(details);
  useEffect(() => {
    detailsRef.current = details;
  }, [details]);
  const loadingHashesRef = useRef(loadingHashes);
  useEffect(() => {
    loadingHashesRef.current = loadingHashes;
  }, [loadingHashes]);

  /** Manueller Refetch-Trigger (z. B. Backfill nach `analysis:removed`). */
  const refetch = useCallback(() => setReloadKey((k) => k + 1), []);

  // Debounced Refetch: mehrere Events → ein einziger Refetch (Trailing-Debounce).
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
  // Stichwort: entprellter Wert (`debouncedQ`); Status/Tabelle sofort.
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    listImages({ page, pageSize, sort, dir, filter: buildApiFilter({ ...filter, q: debouncedQ }) })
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
  }, [page, pageSize, sort, dir, debouncedQ, filter.status, filter.isTable, reloadKey]);

  /**
   * Detail-Daten einer Analyse laden (On-Demand). Stabil (useCallback + Refs) →
   * memoisierte Zeilen bleiben referenziell gleich.
   */
  const loadDetail = useCallback(async (hash) => {
    if (loadingHashesRef.current.has(hash)) return;
    setLoadingHashes((prev) => new Set(prev).add(hash));
    setErrorHashes((prev) => {
      const next = new Set(prev);
      next.delete(hash);
      return next;
    });
    try {
      const detail = await getAnalysis(hash);
      setDetails((prev) => ({ ...prev, [hash]: detail }));
    } catch {
      setErrorHashes((prev) => new Set(prev).add(hash));
    } finally {
      setLoadingHashes((prev) => {
        const next = new Set(prev);
        next.delete(hash);
        return next;
      });
    }
  }, []);

  // WS-Single-Events (einmalig abonniert).
  useEffect(
    () =>
      onImageUpdate((evt) => {
        if (evt.type === 'upsert') {
          const cur = itemsRef.current;
          const idx = cur.findIndex((i) => i.hash === evt.analysis.hash);
          if (idx === -1) {
            // Zeile NICHT auf dieser Seite → debounced Refetch,
            // sonst würde sie nie erscheinen.
            scheduleRefetch();
            return;
          }
          const next = [...cur];
          // Analyse-Felder ersetzen; path/imageName/page ändern sich pro
          // Hash nicht → bleiben von der Listen-Zeile erhalten.
          next[idx] = { ...cur[idx], ...evt.analysis };
          setItems(next);
          // Detail-Cache: Analyse hat sich geändert → Cache ist stale.
          // Zeile offen → sofort frische Daten laden; sonst Cache verwerfen.
          const cached = detailsRef.current[evt.analysis.hash];
          if (cached && cached.updatedAt !== evt.analysis.updatedAt) {
            if (expandedRef.current.has(evt.analysis.hash)) {
              loadDetail(evt.analysis.hash);
            } else {
              setDetails((prev) => {
                const n = { ...prev };
                delete n[evt.analysis.hash];
                return n;
              });
            }
          }
        } else if (evt.type === 'removed') {
          const cur = itemsRef.current;
          if (!cur.some((i) => i.hash === evt.hash)) return; // nicht hier → ignorieren
          setItems(cur.filter((i) => i.hash !== evt.hash)); // Zeile entfernen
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

  /** Galerie: Sortierfeld wählen (Richtung zurück auf desc). Immer Seite 1. */
  const handleSortField = useCallback((key) => {
    setSort(key);
    setDir('desc');
    setPage(1);
  }, []);

  /** Galerie: Sortierrichtung umkehren. Immer Seite 1. */
  const handleToggleSortDir = useCallback(() => {
    setDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    setPage(1);
  }, []);

  const handlePageSizeChange = (value) => {
    setPageSize(value);
    setPage(1);
  };

  const handleReanalyze = useCallback(async (hash) => {
    setBusyHash(hash);
    try {
      await reanalyze({ hash, detail: detailLevel });
    } catch {
      // Update kommt über den Stream; Button bleibt bedienbar.
    } finally {
      setBusyHash(null);
    }
  }, [detailLevel]);

  /**
   * Zeile auf-/zuklappen. Beim Aufklappen werden die Detail-Daten On-Demand
   * geladen — aber nur, wenn der Cache fehlt oder STALE ist (Analyse wurde
   * zwischenzeitlich geändert → `updatedAt` weicht ab).
   * Unveränderte Analysen nutzen den Cache (kein unnötiger Request).
   * Stabil (useCallback + Refs) → memoisierte Zeilen bleiben referenziell gleich.
   */
  const handleToggleExpand = useCallback(
    (hash) => {
      const willExpand = !expandedRef.current.has(hash);
      setExpandedHashes((prev) => {
        const next = new Set(prev);
        if (next.has(hash)) next.delete(hash);
        else next.add(hash);
        return next;
      });

      if (!willExpand) return;
      const cached = detailsRef.current[hash];
      const entry = itemsRef.current.find((i) => i.hash === hash);
      const stale = !cached || (entry && cached.updatedAt !== entry.updatedAt);
      if (stale) loadDetail(hash);
    },
    [loadDetail]
  );

  /** Bild öffnen: Lightbox auf den Index des Bildes in der aktuellen Liste setzen. */
  const openLightbox = useCallback((hash) => {
    const idx = itemsRef.current.findIndex((i) => i.hash === hash);
    if (idx !== -1) setLightboxIndex(idx);
  }, []);

  const closeLightbox = useCallback(() => setLightboxIndex(null), []);

  const pageCount = pageSize === 0 ? 1 : Math.max(1, Math.ceil(total / pageSize));

  return (
    <>
      {/* Filter-Leiste: Stichwort + Status (Multi-Select) + Tabelle (Single-Select)
          + Views-Umschalter (Liste/Galerie). */}
      <div className="files__filter">
        <div className="files__filter-field files__filter-field--q">
          <label className="files__filter-label" htmlFor="images-filter-q">
            {t('images.filter.q')}
          </label>
          <div className="files__filter-q-wrap">
            <Search size={14} className="files__filter-q-icon" aria-hidden="true" />
            <input
              id="images-filter-q"
              type="text"
              className="files__filter-input"
              value={filter.q}
              placeholder={t('images.filter.qPlaceholder')}
              onChange={(e) => handleFilterChange({ ...filter, q: e.target.value })}
            />
            {filter.q && (
              <button
                type="button"
                className="files__filter-clear"
                onClick={() => handleFilterChange({ ...filter, q: '' })}
                aria-label={t('images.filter.clear')}
              >
                <X size={12} />
              </button>
            )}
          </div>
        </div>

        <div className="files__filter-field files__filter-field--status">
          <span className="files__filter-label">{t('images.list.status')}</span>
          <div className="files__filter-chips" role="group" aria-label={t('images.list.status')}>
            {ALL_STATUSES.map((status) => {
              const selected = filter.status.includes(status);
              return (
                <button
                  key={status}
                  type="button"
                  className={`files__chip${selected ? ' files__chip--on' : ''}`}
                  aria-pressed={selected}
                  onClick={() =>
                    handleFilterChange({
                      ...filter,
                      status: selected
                        ? filter.status.filter((s) => s !== status)
                        : [...filter.status, status],
                    })
                  }
                >
                  {t(`images.status.${status}`)}
                </button>
              );
            })}
          </div>
        </div>

        <div className="files__filter-field files__filter-field--event">
          <span className="files__filter-label">{t('images.list.table')}</span>
          <div className="files__filter-chips" role="group" aria-label={t('images.list.table')}>
            {[
              { value: null, label: t('images.filter.isTable.all') },
              { value: true, label: t('images.filter.isTable.yes') },
              { value: false, label: t('images.filter.isTable.no') },
            ].map((option) => {
              const selected = filter.isTable === option.value;
              return (
                <button
                  key={String(option.value)}
                  type="button"
                  className={`files__chip${selected ? ' files__chip--on' : ''}`}
                  aria-pressed={selected}
                  onClick={() => handleFilterChange({ ...filter, isTable: option.value })}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="files__filter-field images__filter-field--detail">
          <label className="files__filter-label" htmlFor="images-detail-level">
            {t('images.detailLevel.label')}
          </label>
          <select
            id="images-detail-level"
            className="images__detail-select"
            value={detailLevel}
            onChange={(e) => setDetailLevel(e.target.value)}
            title={t('images.detailLevel.hint')}
          >
            {DETAIL_LEVELS.map((level) => (
              <option key={level} value={level}>
                {t(`images.detailLevel.${level}`)}
              </option>
            ))}
          </select>
        </div>

        {hasActiveFilter(filter) && (
          <button
            type="button"
            className="btn btn--secondary btn--xs files__filter-reset"
            onClick={() => handleFilterChange({ ...EMPTY_FILTER })}
          >
            <X size={14} />
            <span>{t('images.filter.reset')}</span>
          </button>
        )}

        <div className="images__view-toggle" role="group" aria-label={t('images.view.label')}>
          <button
            type="button"
            className={view === 'list' ? 'is-on' : ''}
            aria-pressed={view === 'list'}
            onClick={() => setView('list')}
            title={t('images.view.list')}
          >
            <List size={14} />
          </button>
          <button
            type="button"
            className={view === 'gallery' ? 'is-on' : ''}
            aria-pressed={view === 'gallery'}
            onClick={() => setView('gallery')}
            title={t('images.view.gallery')}
          >
            <LayoutGrid size={14} />
          </button>
        </div>
      </div>

      {view === 'list' ? (
        <ImagesTable
          items={items}
          loading={loading}
          error={error}
          onRefetch={refetch}
          sort={sort}
          dir={dir}
          onSort={handleSort}
          expandedHashes={expandedHashes}
          onToggleExpand={handleToggleExpand}
          details={details}
          loadingHashes={loadingHashes}
          errorHashes={errorHashes}
          busyHash={busyHash}
          onReanalyze={handleReanalyze}
          onOpenImage={openLightbox}
        />
      ) : (
        <ImagesGallery
          items={items}
          loading={loading}
          error={error}
          onRefetch={refetch}
          sort={sort}
          dir={dir}
          onSortField={handleSortField}
          onToggleSortDir={handleToggleSortDir}
          busyHash={busyHash}
          onReanalyze={handleReanalyze}
          onOpenImage={openLightbox}
        />
      )}

      {/* Footer: Seitenlänge + Navigation (beide Ansichten). */}
      <div className="files__pagination">
        <div className="files__page-size">
          <label htmlFor="images-page-size">{t('images.pageSize.label')}</label>
          <select
            id="images-page-size"
            value={pageSize}
            onChange={(e) => handlePageSizeChange(Number(e.target.value))}
          >
            {PAGE_SIZE_OPTIONS.map((size) => (
              <option key={size} value={size}>
                {size === 0 ? t('images.pageSize.all') : size}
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

      {lightboxIndex !== null && (
        <ImageLightbox
          items={items}
          index={lightboxIndex}
          onClose={closeLightbox}
          onNavigate={setLightboxIndex}
        />
      )}
    </>
  );
}

/** UI-Filter → API-Filter (nur gesetzte Werte; null = kein Filter). */
function buildApiFilter(filter) {
  if (!filter) return null;
  const api = {};
  if (filter.q && filter.q.trim() !== '') api.q = filter.q.trim();
  if (Array.isArray(filter.status) && filter.status.length > 0) api.status = filter.status;
  if (filter.isTable === true) api.isTable = true;
  if (filter.isTable === false) api.isTable = false;
  return Object.keys(api).length > 0 ? api : null;
}

/** Ist irgendein Filter aktiv? */
function hasActiveFilter(filter) {
  return buildApiFilter(filter) !== null;
}