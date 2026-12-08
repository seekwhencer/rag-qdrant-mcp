import { useEffect, useRef, useState } from 'react';
import { emitImageUpdate } from '../services/imageUpdates.js';

const RECONNECT_MS = 2000;

/**
 * WebSocket-Client für die Bild-Analyse (/images).
 * Liefert: data (Snapshot: Stats + Queue), connected, error.
 *
 * Kein Pollen: der Server pusht einen Snapshot auf Connect und danach
 * Updates, wenn sich etwas ändert (Queue, Stats).
 *
 * Protokoll:
 *   { type: 'snapshot', data: snapshot } — einmalig auf Connect
 *   { type: 'update',   data: snapshot } — debounced ~100 ms bei jeder Änderung
 *   { type: 'analysis', data: row }      — Single-Analyse-Upsert (Status-Transition)
 *   { type: 'analysis:removed', hash }   — Single-Analyse-Removal (hash top-level)
 *
 * Kein 'progress'-Event: die Bild-Analyse hat keine Progress-Zeilen-Quelle
 * (ein Vision-HTTP-Call pro Bild, anders als FileQueue mit Log-Zeilen pro Job).
 */
export function useImagesStream({ enabled = true } = {}) {
  const [data, setData] = useState(null);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState(null);
  const wsRef = useRef(null);
  const timerRef = useRef(null);

  useEffect(() => {
    if (!enabled) return;
    let closed = false;

    function connect() {
      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(`${proto}://${window.location.host}/images`);
      wsRef.current = ws;

      ws.onopen = () => {
        setConnected(true);
        setError(null);
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'snapshot' || msg.type === 'update') {
            setData(msg.data);
          } else if (msg.type === 'analysis') {
            // Single-Analyse-Upsert → Pub/Sub (Consumer entscheidet, ob die Zeile auf der geladenen Seite ist).
            emitImageUpdate({ type: 'upsert', analysis: msg.data });
          } else if (msg.type === 'analysis:removed') {
            emitImageUpdate({ type: 'removed', hash: msg.hash });
          }
        } catch { /* malformed → ignorieren */ }
      };

      ws.onclose = () => {
        setConnected(false);
        if (!closed) timerRef.current = setTimeout(connect, RECONNECT_MS);
      };

      ws.onerror = () => setError(new Error('WebSocket-Fehler'));
    }

    connect();

    return () => {
      closed = true;
      clearTimeout(timerRef.current);
      wsRef.current?.close();
    };
  }, [enabled]);

  return { data, connected, error };
}