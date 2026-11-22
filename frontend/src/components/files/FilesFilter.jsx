import { useTranslation } from 'react-i18next';
import { Search, X } from 'lucide-react';
import RangeSlider from '../ui/RangeSlider.jsx';
import { formatBytes, formatDuration } from '../../utils/format.js';
import {
  SIZE_MAX,
  SIZE_STEP,
  DURATION_MAX,
  DURATION_STEP,
  ALL_STATUSES,
  ALL_EVENTS,
  EMPTY_FILTER,
  hasActiveFilter,
} from '../../utils/filesFilter.js';

/**
 * Filter-Leiste über der File-Liste (Nicht-Queue).
 *
 * Filter:
 *   - Stichwort (case-insensitive LIKE auf path)
 *   - Size: Von-Bis-Slider (Bytes)
 *   - Duration: Von-Bis-Slider (ms)
 *   - Status: Multi-Select (Chips), Auswahlreihenfolge = Sortierung
 *   - Last event: Single-Select (Chips, nur einer aktiv; inkl. "Keines" = NULL)
 *
 * Der Filter-Zustand wird vom Parent (FilesTable) gehalten; dieses Component
 * ist rein kontrolliert (`filter` + `onChange`).
 */
export default function FilesFilter({ filter, onChange }) {
  const { t } = useTranslation();
  const active = hasActiveFilter(filter);

  const set = (patch) => onChange({ ...filter, ...patch });

  /** Status umschalten; Auswahlreihenfolge wird beibehalten (neu = anhängen). */
  const toggleStatus = (status) => {
    const isSelected = filter.status.includes(status);
    const next = isSelected ? filter.status.filter((s) => s !== status) : [...filter.status, status];
    set({ status: next });
  };

  /** Last event: Single-Select (nur einer aktiv). Aktiven Chip erneut klicken → "Alle". */
  const selectEvent = (ev) => {
    set({ lastEvent: filter.lastEvent === ev ? '' : ev });
  };

  return (
    <div className="files__filter">
      {/* Stichwort */}
      <div className="files__filter-field files__filter-field--q">
        <label className="files__filter-label" htmlFor="files-filter-q">
          {t('files.filter.q')}
        </label>
        <div className="files__filter-q-wrap">
          <Search size={14} className="files__filter-q-icon" aria-hidden="true" />
          <input
            id="files-filter-q"
            type="text"
            className="files__filter-input"
            value={filter.q}
            placeholder={t('files.filter.qPlaceholder')}
            onChange={(e) => set({ q: e.target.value })}
          />
          {filter.q && (
            <button
              type="button"
              className="files__filter-clear"
              onClick={() => set({ q: '' })}
              aria-label={t('files.filter.clear')}
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Size */}
      <div className="files__filter-field files__filter-field--range">
        <RangeSlider
          id="files-filter-size"
          label={t('files.files.size')}
          min={0}
          max={SIZE_MAX}
          step={SIZE_STEP}
          valueMin={filter.sizeMin}
          valueMax={filter.sizeMax}
          onChange={(lo, hi) => set({ sizeMin: lo, sizeMax: hi })}
          formatValue={formatBytes}
        />
      </div>

      {/* Duration */}
      <div className="files__filter-field files__filter-field--range">
        <RangeSlider
          id="files-filter-duration"
          label={t('files.files.duration')}
          min={0}
          max={DURATION_MAX}
          step={DURATION_STEP}
          valueMin={filter.durationMin}
          valueMax={filter.durationMax}
          onChange={(lo, hi) => set({ durationMin: lo, durationMax: hi })}
          formatValue={formatDuration}
        />
      </div>

      {/* Last event (Single-Select, nur einer aktiv) */}
      <div className="files__filter-field files__filter-field--event">
        <span className="files__filter-label">{t('files.files.lastEvent')}</span>
        <div className="files__filter-chips" role="group" aria-label={t('files.files.lastEvent')}>
          <button
            type="button"
            className={`files__chip${filter.lastEvent === '' ? ' files__chip--on' : ''}`}
            aria-pressed={filter.lastEvent === ''}
            title={t('files.filter.event.all')}
            onClick={() => selectEvent('')}
          >
            {t('files.filter.event.all')}
          </button>
          {ALL_EVENTS.map((ev) => {
            const selected = filter.lastEvent === ev;
            return (
              <button
                key={ev}
                type="button"
                className={`files__chip${selected ? ' files__chip--on' : ''}`}
                aria-pressed={selected}
                title={t(`files.event.${ev}`)}
                onClick={() => selectEvent(ev)}
              >
                {t(`files.event.${ev}`)}
              </button>
            );
          })}
        </div>
      </div>

      {/* Status (Multi-Select, Auswahlreihenfolge = Sortierung) */}
      <div className="files__filter-field files__filter-field--status">
        <span className="files__filter-label">{t('files.files.status')}</span>
        <div className="files__filter-chips" role="group" aria-label={t('files.files.status')}>
          {ALL_STATUSES.map((status) => {
            const index = filter.status.indexOf(status);
            const selected = index !== -1;
            return (
              <button
                key={status}
                type="button"
                className={`files__chip${selected ? ' files__chip--on' : ''}`}
                aria-pressed={selected}
                title={
                  selected
                    ? t('files.filter.status.orderHint', { order: index + 1 })
                    : t('files.filter.status.toggleHint')
                }
                onClick={() => toggleStatus(status)}
              >
                {selected && <span className="files__chip-order">{index + 1}</span>}
                {t(`files.status.${status}`)}
              </button>
            );
          })}
        </div>
      </div>

      {/* Reset */}
      {active && (
        <button type="button" className="btn btn--secondary btn--xs files__filter-reset" onClick={() => onChange({ ...EMPTY_FILTER })}>
          <X size={14} />
          <span>{t('files.filter.reset')}</span>
        </button>
      )}
    </div>
  );
}
