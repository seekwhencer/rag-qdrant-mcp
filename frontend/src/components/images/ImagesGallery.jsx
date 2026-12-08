import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp, RefreshCw } from 'lucide-react';
import { imageDataUrl } from '../../api/images.js';
import BubbleHelp from '../ui/BubbleHelp.jsx';

/** Sortierfelder der Galerie (API-Sort-Schlüssel, gleiche Labels wie die Tabelle). */
const SORT_OPTIONS = [
  { key: 'updatedAt', label: 'images.list.updatedAt' },
  { key: 'path', label: 'images.list.file' },
  { key: 'imageName', label: 'images.list.image' },
  { key: 'page', label: 'images.list.page' },
  { key: 'status', label: 'images.list.status' },
];

/**
 * Eine Galerie-Karte: großes Thumbnail (klickbar → Lightbox), Status- und
 * Tabellen-Badge overlays, darunter Name/Pfad/Seite + Re-Analyse-Button.
 * Memoisiert: rendert nur, wenn sich item/isBusy/handlers ändern.
 */
const GalleryCard = memo(function GalleryCard({ item, isBusy, onOpenImage, onReanalyze }) {
  const { t } = useTranslation();

  return (
    <article className="images__gallery-card">
      <BubbleHelp text={item.description}>
        <button
          type="button"
          className="images__gallery-open"
          onClick={() => onOpenImage(item.hash)}
          title={t('images.lightbox.open')}
        >
          <img
            className="images__gallery-img"
            src={imageDataUrl(item.hash)}
            alt={item.imageName || ''}
            loading="lazy"
          />
          <span className={`files__status files__status--${item.status} images__gallery-badge`}>
            {t(`images.status.${item.status}`)}
          </span>
          {item.isTable && (
            <span className="files__tag images__gallery-table-badge">
              {t('images.list.tableBadge')}
            </span>
          )}
        </button>
      </BubbleHelp>
      <div className="images__gallery-meta">
        <div className="images__gallery-name" title={item.imageName}>
          {item.imageName}
        </div>
        <div className="images__gallery-path" title={item.path}>
          {item.path}
        </div>
        <div className="images__gallery-foot">
          <span className="images__gallery-page">
            {item.page != null ? `${t('images.list.page')} ${item.page}` : '—'}
          </span>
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
        </div>
      </div>
    </article>
  );
});

/**
 * Galerie-Ansicht der Analyse-Liste (rein presentational): Raster aus Karten
 * statt Tabellenzeilen. Daten, Filter, Pagination und WS-Events kommen vom
 * Container (ImagesList); die Sortierung wird hier über Select + Richtungs-
 * Button eingestellt (die Tabelle sortiert per Spaltenkopf).
 */
export default function ImagesGallery({
  items,
  loading,
  error,
  onRefetch,
  sort,
  dir,
  onSortField,
  onToggleSortDir,
  busyHash,
  onReanalyze,
  onOpenImage,
}) {
  const { t } = useTranslation();

  return (
    <>
      <div className="images__gallery-toolbar">
        <label className="files__filter-label" htmlFor="images-gallery-sort">
          {t('images.gallery.sort')}
        </label>
        <select
          id="images-gallery-sort"
          className="images__gallery-sort"
          value={sort}
          onChange={(e) => onSortField(e.target.value)}
        >
          {SORT_OPTIONS.map((opt) => (
            <option key={opt.key} value={opt.key}>
              {t(opt.label)}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="btn btn--secondary btn--xs images__gallery-dir"
          onClick={onToggleSortDir}
          aria-label={dir === 'asc' ? t('images.sort.asc') : t('images.sort.desc')}
          title={dir === 'asc' ? t('images.sort.asc') : t('images.sort.desc')}
        >
          {dir === 'asc' ? <ArrowUp size={14} /> : <ArrowDown size={14} />}
        </button>
      </div>

      {error ? (
        <div className="files__grid-state">
          <span>{error}</span>
          <button type="button" className="btn btn--secondary btn--xs" onClick={onRefetch}>
            <RefreshCw size={14} />
            <span>{t('images.retry')}</span>
          </button>
        </div>
      ) : items.length === 0 ? (
        loading ? (
          <div className="files__grid-state">{t('images.loading')}</div>
        ) : (
          <p className="files__empty">{t('images.empty.list')}</p>
        )
      ) : (
        <div className="images__gallery-grid">
          {items.map((item) => (
            <GalleryCard
              key={item.hash}
              item={item}
              isBusy={busyHash === item.hash}
              onOpenImage={onOpenImage}
              onReanalyze={onReanalyze}
            />
          ))}
        </div>
      )}
    </>
  );
}