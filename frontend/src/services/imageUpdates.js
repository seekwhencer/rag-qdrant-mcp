// Pub/Sub für WS image-Events (entkoppelt useImagesStream von ImagesTable).
const listeners = new Set();

/**
 * Emittiert ein Image-Update an alle abonnierten Listener.
 * Listener-Fehler werden isoliert (ein fehlerhafter Listener bricht die
 * Emission für die anderen nicht ab).
 * @param {{type:'upsert', analysis:object} | {type:'removed', hash:string}} evt
 */
export function emitImageUpdate(evt) {
  for (const listener of listeners) {
    try {
      listener(evt);
    } catch {
      // isoliert: fehlerhafter Listener darf andere nicht blockieren
    }
  }
}

/**
 * Abonniert Image-Updates.
 * @param {(evt: {type:'upsert', analysis:object} | {type:'removed', hash:string}) => void} fn
 * @returns {() => void} unsubscribe
 */
export function onImageUpdate(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}