import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronLeft, ChevronRight, Image as ImageIcon, RefreshCw, Table as TableIcon, X } from 'lucide-react';
import { imageDataUrl } from '../../api/images.js';
import ImageTableViewer, { hasRenderableTable } from './ImageTableViewer.jsx';

/**
 * Lightbox: zeigt ein Bild groß über der Seite (Overlay).
 *
 * Navigation innerhalb der aktuell geladenen Liste (items/index):
 *   - Pfeiltasten links/rechts oder die Buttons an den Rändern
 *   - Escape oder Klick auf den Hintergrund schließt
 * Nachbarn werden beim Öffnen/Wechsel preloaded, damit die Navigation
 * verzögerungsfrei wirkt. Die Seitenrollung wird gesperrt, solange das
 * Overlay offen ist.
 *
 * @param {object[]} items - Die aktuelle Seite der Analyse-Liste
 * @param {number} index - Index des angezeigten Bildes in `items`
 * @param {() => void} onClose
 * @param {(index: number) => void} onNavigate
 */
export default function ImageLightbox({ items, index, onClose, onNavigate }) {
  const { t } = useTranslation();
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  // Ansichts-Umschalter: 'image' (Bild) oder 'table' (gerenderte table_json).
  const [view, setView] = useState('image');

  const item = items[index];

  // Bild verschwunden (z. B. WS-Event `removed`) → Lightbox schließen.
  useEffect(() => {
    if (!item) onClose();
  }, [item, onClose]);

  // Lade-Zustand pro Bild zurücksetzen; beim Bildwechsel zurück zur Bild-Ansicht.
  useEffect(() => {
    setLoaded(false);
    setFailed(false);
    setView('image');
  }, [item?.hash]);

  // Seitenrollung sperren, solange das Overlay offen ist.
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  const go = useCallback(
    (delta) => {
      const next = index + delta;
      if (next >= 0 && next < items.length) onNavigate(next);
    },
    [index, items.length, onNavigate]
  );

  // Tastatur: Escape schließen, Pfeiltasten navigieren.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowLeft') go(-1);
      else if (e.key === 'ArrowRight') go(1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [go, onClose]);

  // Nachbarn preloaden (Browser-Cache → sofortige Navigation).
  useEffect(() => {
    for (const i of [index - 1, index + 1]) {
      const neighbor = items[i];
      if (!neighbor) continue;
      const img = new Image();
      img.src = imageDataUrl(neighbor.hash);
    }
  }, [index, items]);

  if (!item) return null;

  const hasPrev = index > 0;
  const hasNext = index < items.length - 1;
  // Umschalter nur, wenn eine renderbare Tabelle vorhanden ist.
  const hasTable = hasRenderableTable(item.tableJson);
  const showTable = view === 'table' && hasTable;

  return (
    <div
      className="images__lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={item.imageName || t('images.lightbox.open')}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <button
        type="button"
        className="images__lightbox-close"
        onClick={onClose}
        aria-label={t('images.lightbox.close')}
        title={t('images.lightbox.close')}
      >
        <X size={18} />
      </button>

      {hasTable && (
        <button
          type="button"
          className="images__lightbox-view-toggle"
          onClick={() => setView(showTable ? 'image' : 'table')}
          aria-pressed={showTable}
          title={showTable ? t('images.lightbox.showImage') : t('images.lightbox.showTable')}
        >
          {showTable ? <ImageIcon size={16} /> : <TableIcon size={16} />}
          <span>{showTable ? t('images.lightbox.showImage') : t('images.lightbox.showTable')}</span>
        </button>
      )}

      {hasPrev && (
        <button
          type="button"
          className="images__lightbox-nav images__lightbox-nav--prev"
          onClick={() => go(-1)}
          aria-label={t('images.lightbox.prev')}
          title={t('images.lightbox.prev')}
        >
          <ChevronLeft size={22} />
        </button>
      )}
      {hasNext && (
        <button
          type="button"
          className="images__lightbox-nav images__lightbox-nav--next"
          onClick={() => go(1)}
          aria-label={t('images.lightbox.next')}
          title={t('images.lightbox.next')}
        >
          <ChevronRight size={22} />
        </button>
      )}

      <figure
        className={
          item.description
            ? 'images__lightbox-figure images__lightbox-figure--with-desc'
            : 'images__lightbox-figure'
        }
      >
        <div className="images__lightbox-stage">
          {showTable ? (
            <div className="images__lightbox-table">
              <ImageTableViewer tableJson={item.tableJson} />
            </div>
          ) : failed ? (
            <div className="images__lightbox-error">{t('images.lightbox.error')}</div>
          ) : (
            <>
              <img
                className="images__lightbox-img"
                src={imageDataUrl(item.hash)}
                alt={item.imageName || ''}
                onLoad={() => setLoaded(true)}
                onError={() => setFailed(true)}
              />
              {!loaded && (
                <div className="images__lightbox-loading">
                  <RefreshCw size={20} className="files__spin" />
                  <span>{t('images.lightbox.loading')}</span>
                </div>
              )}
            </>
          )}
        </div>
        <figcaption className="images__lightbox-caption">
          <span className="images__lightbox-name">{item.imageName}</span>
          <span className="images__lightbox-meta">
            {item.path}
            {item.page != null ? ` · ${t('images.list.page')} ${item.page}` : ''}
          </span>
          {item.description && (
            <p className="images__lightbox-description">{item.description}</p>
          )}
        </figcaption>
      </figure>
    </div>
  );
}