import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

/** Verzögerung vor dem Schließen (ms): Überbrückung zwischen Trigger und Bubble. */
const HIDE_DELAY_MS = 150;

/** Abstand zum Viewport-Rand (px), an dem die Bubble geklemmt wird. */
const VIEWPORT_MARGIN = 8;

/**
 * Wiederverwendbare Bubble-Hilfe: zeigt `text` als Bubble bei Mouse-Over
 * (und Fokus) unter dem Kind-Element.
 *
 * Die Bubble wird per Portal mit `position: fixed` gerendert und damit von
 * overflow-Containern (Tabellen, Karten, Scroll-Bereiche) NICHT abgeschnitten.
 * Standard steht sie UNTER dem Trigger; nur wenn unten nicht genug Platz im
 * Viewport ist, kippt sie darüber. Sie wird an den Viewport geklemmt und
 * bleibt offen, solange die Maus auf der Bubble selbst liegt (scrollbarer
 * Text bei langen Beschreibungen).
 *
 * @param {string} text - Inhalt der Bubble (leer → keine Bubble, Kind unverändert)
 * @param {React.ReactNode} children - einzelnes Trigger-Element (Hover-/Fokus-Ziel)
 * @param {number} [maxWidth=320] - maximale Breite der Bubble in Pixel
 */
export default function BubbleHelp({ text, children, maxWidth = 320 }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState(null);
  const [box, setBox] = useState(null);
  const anchorRef = useRef(null);
  const bubbleRef = useRef(null);
  const hideTimerRef = useRef(null);

  /** Trigger-Rect messen → Bubble standardmäßig unter dem Trigger platzieren. */
  const place = useCallback(() => {
    const el = anchorRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const centerX = r.left + r.width / 2;
    setPos({ top: r.bottom + VIEWPORT_MARGIN, placement: 'bottom', centerX });
  }, []);

  const show = useCallback(() => {
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    place();
    setOpen(true);
  }, [place]);

  const scheduleHide = useCallback(() => {
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    hideTimerRef.current = setTimeout(() => setOpen(false), HIDE_DELAY_MS);
  }, []);

  useEffect(
    () => () => {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    },
    []
  );

  // Platzierung + geklemmte Position aus dem gemessenen Bubble-Rect ableiten
  // (vor dem Paint, damit kein Flackern der Schätzung sichtbar wird):
  // Standard ist unten; passt die Bubble dort nicht hinein, wandert sie nach
  // oben (sofern dort mehr Platz ist) und wird auf den verfügbaren Platz
  // begrenzt (scrollt intern), damit sie immer im Viewport bleibt.
  useLayoutEffect(() => {
    if (!open || !pos || !bubbleRef.current || !anchorRef.current) return;
    const anchor = anchorRef.current.getBoundingClientRect();
    const contentHeight = bubbleRef.current.scrollHeight;
    const spaceBelow = window.innerHeight - VIEWPORT_MARGIN - anchor.bottom;
    const spaceAbove = anchor.top - VIEWPORT_MARGIN;
    let placement = 'bottom';
    let top = anchor.bottom + VIEWPORT_MARGIN;
    if (contentHeight > spaceBelow) {
      if (contentHeight <= spaceAbove || spaceAbove > spaceBelow) {
        placement = 'top';
        top = anchor.top - VIEWPORT_MARGIN;
      }
    }
    const space = placement === 'bottom' ? spaceBelow : spaceAbove;
    const maxHeight = Math.max(60, Math.min(240, Math.floor(space)));
    const width = bubbleRef.current.getBoundingClientRect().width;
    const maxLeft = Math.max(
      VIEWPORT_MARGIN,
      window.innerWidth - width - VIEWPORT_MARGIN
    );
    const left = Math.max(VIEWPORT_MARGIN, Math.min(pos.centerX - width / 2, maxLeft));
    const arrow = Math.max(12, Math.min(pos.centerX - left, width - 12));
    setBox((prev) =>
      prev &&
      Math.abs(prev.left - left) < 1 &&
      Math.abs(prev.arrow - arrow) < 1 &&
      prev.maxHeight === maxHeight
        ? prev
        : { left, arrow, maxHeight }
    );
    setPos((prev) =>
      prev.placement === placement && prev.top === top ? prev : { ...prev, placement, top }
    );
  }, [open, pos]);

  // Offen halten/umpositionieren bei Scroll+Resize; Escape schließt.
  useEffect(() => {
    if (!open) return undefined;
    const reposition = () => place();
    const onKey = (e) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('resize', reposition);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('scroll', reposition, true);
      window.removeEventListener('resize', reposition);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, place]);

  if (!text) return children;

  return (
    <>
      <span
        ref={anchorRef}
        className="bubble-help__anchor"
        onMouseEnter={show}
        onMouseLeave={scheduleHide}
        onFocus={show}
        onBlur={scheduleHide}
      >
        {children}
      </span>
      {open &&
        pos &&
        createPortal(
          <div
            ref={bubbleRef}
            className={`bubble-help bubble-help--${pos.placement}`}
            role="tooltip"
            style={{
              top: pos.top,
              left: box ? box.left : pos.centerX,
              maxWidth,
              maxHeight: box ? box.maxHeight : 240,
              transform: pos.placement === 'top' ? 'translateY(-100%)' : undefined,
            }}
            onMouseEnter={show}
            onMouseLeave={scheduleHide}
          >
            <span className="bubble-help__arrow" style={{ left: box ? box.arrow : undefined }} />
            <span className="bubble-help__text">{text}</span>
          </div>,
          document.body
        )}
    </>
  );
}