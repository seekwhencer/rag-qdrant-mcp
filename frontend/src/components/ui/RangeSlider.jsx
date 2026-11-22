/**
 * Von-Bis-Slider (dual-thumb). Gleiche Optik wie `Slider` (`.ui-slider`),
 * aber zwei Regler (Min + Max) auf einer Spur.
 *
 * - `valueMin`/`valueMax`: aktuelle Werte (werden geclampt).
 * - `onChange(min, max)`: wird bei jeder Bewegung aufgerufen.
 * - `formatValue(v)`: optionale Anzeige-Formatierung (z. B. Bytes → "12 MB").
 * - Der Min-Regler darf den Max-Regler nicht übersteigen und umgekehrt.
 * - Z-Index-Heuristik: wenn der Min-Regler in der oberen Hälfte liegt, wird er
 *   nach vorne gezogen, damit beide Daumen auch am Rand greifbar bleiben.
 */
export default function RangeSlider({
  id,
  label,
  min = 0,
  max = 100,
  step = 1,
  valueMin,
  valueMax,
  onChange,
  formatValue,
  style,
}) {
  const toNum = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  };
  const lo = Math.min(max, Math.max(min, toNum(valueMin, min)));
  const hi = Math.min(max, Math.max(min, toNum(valueMax, max)));

  const span = max - min || 1;
  const loPct = ((lo - min) / span) * 100;
  const hiPct = ((hi - min) / span) * 100;

  const handleMin = (e) => onChange(Math.min(Number(e.target.value), hi), hi);
  const handleMax = (e) => onChange(lo, Math.max(Number(e.target.value), lo));

  const fmt = (v) => (formatValue ? formatValue(v) : v);

  return (
    <div className="range-slider" style={style}>
      {label && (
        <label className="range-slider__label" htmlFor={id}>
          {label}
        </label>
      )}
      <div className="range-slider__row">
        <div className="range-slider__track-wrap">
          <div className="range-slider__track" aria-hidden="true" />
          <div
            className="range-slider__range"
            style={{ left: `${loPct}%`, right: `${100 - hiPct}%` }}
            aria-hidden="true"
          />
          <input
            id={id}
            type="range"
            className="ui-slider__input"
            style={{ zIndex: lo > (min + max) / 2 ? 5 : 3 }}
            min={min}
            max={max}
            step={step}
            value={lo}
            onChange={handleMin}
            aria-label={`${label || 'range'} min`}
          />
          <input
            type="range"
            className="ui-slider__input"
            style={{ zIndex: 4 }}
            min={min}
            max={max}
            step={step}
            value={hi}
            onChange={handleMax}
            aria-label={`${label || 'range'} max`}
          />
        </div>
        <span className="range-slider__value">
          {fmt(lo)} – {fmt(hi)}
        </span>
      </div>
    </div>
  );
}
