import { Fragment, memo } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp, ChevronRight, RefreshCw } from 'lucide-react';
import { formatDateTime } from '../../utils/format.js';
import { imageDataUrl } from '../../api/images.js';
import BubbleHelp from '../ui/BubbleHelp.jsx';
import ImageTableViewer from './ImageTableViewer.jsx';

/** Spalten (sortable = API-Sort-Schlüssel; Thumbnail/Aktionen ohne Sortierung). */
const COLUMNS = [
  { key: 'thumbnail', sortable: false },
  { key: 'path', sortable: true, label: 'images.list.file' },
  { key: 'imageName', sortable: true, label: 'images.list.image' },
  { key: 'page', sortable: true, label: 'images.list.page' },
  { key: 'status', sortable: true, label: 'images.list.status' },
  { key: 'table', sortable: false, label: 'images.list.table' },
  { key: 'description', sortable: false, label: 'images.list.description' },
  { key: 'updatedAt', sortable: true, label: 'images.list.updatedAt' },
  { key: 'actions', sortable: false, label: 'images.queue.actions' },
];

/** Felder der Detail-Ansicht (On-Demand geladen). */
const DETAIL_FIELDS = [
  { key: 'model', label: 'images.detail.model' },
  { key: 'error', label: 'images.detail.error' },
  { key: 'retries', label: 'images.detail.retries', type: 'number' },
  { key: 'retryAt', label: 'images.detail.retryAt', type: 'datetime' },
  { key: 'indexedAt', label: 'images.detail.indexedAt', type: 'datetime' },
  { key: 'createdAt', label: 'images.detail.createdAt', type: 'datetime' },
  { key: 'updatedAt', label: 'images.detail.updatedAt', type: 'datetime' },
];

/** Maximale Länge der gekürzten Beschreibung in der Liste. */
const DESCRIPTION_MAX_CHARS = 120;

/** Beschreibung für die Liste kürzen (Whitespace kollabieren, abschneiden). */
function truncateDescription(text) {
  if (!text) return '—';
  const collapsed = String(text).replace(/\s+/g, ' ').trim();
  return collapsed.length > DESCRIPTION_MAX_CHARS
    ? `${collapsed.slice(0, DESCRIPTION_MAX_CHARS)}…`
    : collapsed;
}

/**
 * Detail-Zeile (aufgeklappt). Memoisiert: rendert nur, wenn detail/loading/error
 * der eigenen Analyse sich ändern.
 */
const ImageDetail = memo(function ImageDetail({ detail, isLoading, hasError }) {
  const { t } = useTranslation();

  const renderValue = (field, value) => {
    if (value === null || value === undefined || value === '') return '—';
    if (field.type === 'number') return value;
    return formatDateTime(value);
  };

  return (
    <div>
      {isLoading && <div className="files__detail-state">{t('images.detail.loading')}</div>}
      {!isLoading && hasError && (
        <div className="files__detail-state files__detail-state--error">
          {t('images.detail.loadError')}
        </div>
      )}
      {!isLoading && !hasError && detail && (
        <>
          <div className="files__detail-item">
            <span className="files__detail-label">{t('images.detail.description')}</span>
            <p className="images__description">{detail.description || '—'}</p>
          </div>
          {detail.tableJson ? (
            <div className="files__detail-item">
              <span className="files__detail-label">{t('images.detail.table')}</span>
              <ImageTableViewer tableJson={detail.tableJson} />
            </div>
          ) : null}
          <dl className="files__detail">
            {DETAIL_FIELDS.map((field) => (
              <div key={field.key} className="files__detail-item">
                <dt className="files__detail-label">{t(field.label)}</dt>
                <dd className="files__detail-value">{renderValue(field, detail[field.key])}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
    </div>
  );
});

/**
 * Eine Analyse-Zeile. Memoisiert: rendert nur, wenn item/isExpanded/isBusy sich
 * ändern — nicht bei Page-/Sort-/Detail-Wechseln anderer Zeilen.
 */
const ImageRow = memo(function ImageRow({
  item,
  isExpanded,
  isBusy,
  onToggleExpand,
  onReanalyze,
  onOpenImage,
  detail,
  isLoading,
  hasError,
}) {
  const { t } = useTranslation();

  return (
    <Fragment>
      <tr>
        <td className="images__thumb-cell">
          <BubbleHelp text={item.description}>
            <button
              type="button"
              className="images__thumb-btn"
              onClick={() => onOpenImage(item.hash)}
              title={t('images.lightbox.open')}
            >
              <img
                className="images__thumb"
                src={imageDataUrl(item.hash)}
                alt={item.imageName || ''}
                loading="lazy"
              />
            </button>
          </BubbleHelp>
        </td>
        <td className="files__cell--mono">
          <button
            type="button"
            className="files__expand-btn"
            onClick={() => onToggleExpand(item.hash)}
            aria-expanded={isExpanded}
            title={isExpanded ? t('images.detail.collapse') : t('images.detail.expand')}
          >
            <ChevronRight
              size={14}
              className={`files__chevron${isExpanded ? ' files__chevron--open' : ''}`}
            />
          </button>
          {item.path}
        </td>
        <td className="files__cell--mono">{item.imageName}</td>
        <td className="files__cell--mono">{item.page ?? '—'}</td>
        <td>
          <span className={`files__status files__status--${item.status}`}>
            {t(`images.status.${item.status}`)}
          </span>
        </td>
        <td>
          {item.isTable ? <span className="files__tag">{t('images.list.tableBadge')}</span> : '—'}
        </td>
        <td>{truncateDescription(item.description)}</td>
        <td className="files__cell--mono">{formatDateTime(item.updatedAt)}</td>
        <td>
          {item.status !== 'skipped' && (
            <button
              type="button"
              className="btn btn--secondary btn--xs"
              title={t('images.actions.reanalyze')}
              disabled={isBusy}
              onClick={() => onReanalyze(item.hash)}
            >
              <RefreshCw size={14} className={isBusy ? 'files__spin' : ''} />
            </button>
          )}
        </td>
      </tr>
      {isExpanded && (
        <tr className="files__detail-row">
          <td colSpan={9}>
            <ImageDetail detail={detail} isLoading={isLoading} hasError={hasError} />
          </td>
        </tr>
      )}
    </Fragment>
  );
});

/** Sortierbarer Spaltenkopf (th + Button, wie FilesTable). */
function SortHeader({ col, sort, dir, onSort }) {
  const { t } = useTranslation();
  return (
    <th
      className="sortable"
      aria-sort={sort === col.key ? (dir === 'asc' ? 'ascending' : 'descending') : undefined}
    >
      <button type="button" className="files__sort-btn" onClick={() => onSort(col.key)}>
        {t(col.label)}
        {sort === col.key &&
          (dir === 'asc' ? (
            <ArrowUp size={12} className="files__sort-icon" />
          ) : (
            <ArrowDown size={12} className="files__sort-icon" />
          ))}
      </button>
    </th>
  );
}

/**
 * Analyse-Tabelle (Listenansicht). Rein presentational: Daten, Filter,
 * Pagination, WS-Events und Actions kommen vom Container (ImagesList), das
 * hier nur die 9-Spalten-Tabelle rendert (Thumbnail · Datei · Bild · Seite ·
 * Status · Tabelle · Beschreibung · Zeit · Aktion). Zeilen sind memoisiert
 * (`ImageRow`/`ImageDetail`).
 */
export default function ImagesTable({
  items,
  loading,
  error,
  onRefetch,
  sort,
  dir,
  onSort,
  expandedHashes,
  onToggleExpand,
  details,
  loadingHashes,
  errorHashes,
  busyHash,
  onReanalyze,
  onOpenImage,
}) {
  const { t } = useTranslation();

  return (
    <div className="files__table-wrap">
      <table className="files__table">
        <thead>
          <tr>
            {COLUMNS.map((col) =>
              col.sortable ? (
                <SortHeader key={col.key} col={col} sort={sort} dir={dir} onSort={onSort} />
              ) : (
                <th key={col.key}>{col.label ? t(col.label) : ''}</th>
              )
            )}
          </tr>
        </thead>
        <tbody>
          {error ? (
            <tr>
              <td colSpan={9}>
                <div className="files__grid-state">
                  <span>{error}</span>
                  <button type="button" className="btn btn--secondary btn--xs" onClick={onRefetch}>
                    <RefreshCw size={14} />
                    <span>{t('images.retry')}</span>
                  </button>
                </div>
              </td>
            </tr>
          ) : items.length === 0 ? (
            loading ? (
              <tr>
                <td colSpan={9}>
                  <div className="files__grid-state">{t('images.loading')}</div>
                </td>
              </tr>
            ) : (
              <tr>
                <td colSpan={9}>
                  <p className="files__empty">{t('images.empty.list')}</p>
                </td>
              </tr>
            )
          ) : (
            items.map((item) => (
              <ImageRow
                key={item.hash}
                item={item}
                isExpanded={expandedHashes.has(item.hash)}
                isBusy={busyHash === item.hash}
                onToggleExpand={onToggleExpand}
                onReanalyze={onReanalyze}
                onOpenImage={onOpenImage}
                detail={details[item.hash]}
                isLoading={loadingHashes.has(item.hash)}
                hasError={errorHashes.has(item.hash)}
              />
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}