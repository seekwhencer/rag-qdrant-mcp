// Pub/Sub für WS file-Events (entkoppelt useFilesStream von FilesTable).
const listeners = new Set();

/**
 * Emittiert ein File-Update an alle abonnierten Listener.
 * Listener-Fehler werden isoliert (ein fehlerhafter Listener bricht die
 * Emission für die anderen nicht ab).
 * @param {{type:'upsert', entry:object} | {type:'removed', path:string}} evt
 */
export function emitFileUpdate(evt) {
  for (const listener of listeners) {
    try {
      listener(evt);
    } catch {
      // isoliert: fehlerhafter Listener darf andere nicht blockieren
    }
  }
}

/**
 * Abonniert File-Updates.
 * @param {(evt: {type:'upsert', entry:object} | {type:'removed', path:string}) => void} fn
 * @returns {() => void} unsubscribe
 */
export function onFileUpdate(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
