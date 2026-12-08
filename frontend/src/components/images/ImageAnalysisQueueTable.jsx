import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import { formatTime } from '../../utils/format.js';
import { reanalyze } from '../../api/images.js';

const PAGE_SIZE = 25;

/**
 * Analyse-Queue-Tabelle: Datei, Bild, Seite, Status, Retries, Fehler, Zeit,
 * Aktion (Re-Analyse bei error).
 *
 * Quelle ist der WS-Snapshot (pending/processing/error, processing zuerst) —
 * keine REST-Liste. Pagination ist client-seitig (25/Seite), wie QueueTable.
 * Kein Progress-Log: die Bild-Analyse emittiert keine progress-Events.
 */
export default function ImageAnalysisQueueTable({ rows }) {
  const { t } = useTranslation();
  const [page, setPage] = useState(0);
  const [busyHash, setBusyHash] = useState(null);

  const list = rows || [];
  const pageCount = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  const current = Math.min(page, pageCount - 1);
  const slice = list.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE);

  const handleReanalyze = async (hash) => {
    setBusyHash(hash);
    try {
      await reanalyze({ hash });
    } catch {
      // Snapshot-Update kommt über den Stream; Button bleibt bedienbar.
    } finally {
      setBusyHash(null);
    }
  };

  if (list.length === 0) {
    return <p className="files__empty">{t('images.empty.queue')}</p>;
  }

  return (
    <div className="files__table-wrap">
      <table className="files__table">
        <thead>
          <tr>
            <th>{t('images.queue.file')}</th>
            <th>{t('images.queue.image')}</th>
            <th>{t('images.queue.page')}</th>
            <th>{t('images.queue.status')}</th>
            <th>{t('images.queue.retries')}</th>
            <th>{t('images.queue.error')}</th>
            <th>{t('images.queue.enqueuedAt')}</th>
            <th>{t('images.queue.actions')}</th>
          </tr>
        </thead>
        <tbody>
          {slice.map((row) => (
            <tr key={row.hash}>
              <td className="files__cell--mono">{row.path}</td>
              <td className="files__cell--mono">{row.imageName}</td>
              <td className="files__cell--mono">{row.page ?? '—'}</td>
              <td>
                <span className={`files__status files__status--${row.status}`}>
                  {t(`images.status.${row.status}`)}
                </span>
              </td>
              <td className="files__cell--mono">{row.retries}</td>
              <td>{row.error || '—'}</td>
              <td className="files__cell--mono">{formatTime(row.enqueuedAt)}</td>
              <td>
                {row.status === 'error' && (
                  <button
                    type="button"
                    className="btn btn--secondary btn--xs"
                    title={t('images.actions.reanalyze')}
                    disabled={busyHash === row.hash}
                    onClick={() => handleReanalyze(row.hash)}
                  >
                    <RefreshCw size={14} className={busyHash === row.hash ? 'files__spin' : ''} />
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {pageCount > 1 && (
        <div className="files__pagination">
          <button
            type="button"
            className="btn btn--secondary btn--xs"
            disabled={current === 0}
            onClick={() => setPage(current - 1)}
          >
            <ChevronLeft size={14} />
          </button>
          <span>
            {current + 1} / {pageCount}
          </span>
          <button
            type="button"
            className="btn btn--secondary btn--xs"
            disabled={current >= pageCount - 1}
            onClick={() => setPage(current + 1)}
          >
            <ChevronRight size={14} />
          </button>
        </div>
      )}
    </div>
  );
}