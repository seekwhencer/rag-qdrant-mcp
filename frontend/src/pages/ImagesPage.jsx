import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pause, Play, RotateCcw } from 'lucide-react';
import { useImagesStream } from '../hooks/useImagesStream.js';
import { pauseQueue, resumeQueue, retryErroredQueue } from '../api/images.js';
import ImageAnalysisQueueTable from '../components/images/ImageAnalysisQueueTable.jsx';
import ImagesList from '../components/images/ImagesList.jsx';
import { formatTime } from '../utils/format.js';

const STAT_KEYS = [
  { key: 'pending', label: 'images.stats.pending' },
  { key: 'processing', label: 'images.stats.processing' },
  { key: 'done', label: 'images.stats.done' },
  { key: 'error', label: 'images.stats.error' },
  { key: 'images', label: 'images.stats.images' },
  { key: 'tables', label: 'images.stats.tables' },
];

/**
 * Queue-Steuerung für die Bild-Analyse: Pause/Resume + Fehler neu starten.
 * Der Server antwortet mit einem Snapshot, der WebSocket pusht es weiter.
 */
function ImageQueueControls({ paused }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);

  const run = async (fn) => {
    setBusy(true);
    try {
      await fn();
    } catch {
      // Fehleranzeige kommt über den Stream/Server; Buttons bleiben bedienbar.
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="files__controls">
      {paused ? (
        <button type="button" className="btn btn--secondary btn--sm" disabled={busy} onClick={() => run(resumeQueue)}>
          <Play size={16} />
          <span>{t('images.queue.resume')}</span>
        </button>
      ) : (
        <button type="button" className="btn btn--secondary btn--sm" disabled={busy} onClick={() => run(pauseQueue)}>
          <Pause size={16} />
          <span>{t('images.queue.pause')}</span>
        </button>
      )}
      <button type="button" className="btn btn--secondary btn--sm" disabled={busy} onClick={() => run(retryErroredQueue)}>
        <RotateCcw size={16} />
        <span>{t('images.queue.retryErrored')}</span>
      </button>
    </div>
  );
}

export default function ImagesPage() {
  const { t } = useTranslation();
  const { data, connected, error } = useImagesStream();

  const stats = data?.stats;

  return (
    <div className="files-page">
      <div className="files">
        <header className="files__header">
          <div>
            <h1 className="files__title">{t('images.title')}</h1>
            <p className="files__subtitle">
              {t('images.subtitle')}{' '}
              <span className={`files__status${connected ? ' is-on' : ' is-off'}`}>
                {connected ? t('images.live') : t('images.offline')}
              </span>
            </p>
          </div>
          {data && (
            <span className="files__updated" title={data.ts}>
              {t('images.updated')} {formatTime(data.ts)}
            </span>
          )}
        </header>

        {error && <div className="files__error">{t('images.error')}</div>}
        {!data && !error && <div className="files__loading">{t('images.loading')}</div>}

        {data && (
          <>
            <div className="files__stats">
              {STAT_KEYS.map((s) => (
                <div key={s.key} className={`files__stat files__stat--${s.key}`}>
                  <span className="files__stat-label">{t(s.label)}</span>
                  <span className="files__stat-value">{stats?.[s.key] ?? 0}</span>
                </div>
              ))}
            </div>

            <section className="files__section">
              <div className="files__section-header">
                <h2>{t('images.queue.title')}</h2>
                <ImageQueueControls paused={Boolean(data.paused)} />
              </div>
              <ImageAnalysisQueueTable rows={data.queue || []} />
            </section>

            <section className="files__section">
              <div className="files__section-header">
                <h2>{t('images.list.title')}</h2>
              </div>
              <ImagesList />
            </section>
          </>
        )}
      </div>
    </div>
  );
}