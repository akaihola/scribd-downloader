// Blob storage shared by the service worker and the offscreen document.
//
// Both run on the same extension origin, so an IndexedDB database is the one
// place where a file written by the service worker can be read back by the
// offscreen page that turns it into a blob: URL.

const DB_NAME = 'scribd-downloader';
const DB_VERSION = 1;
const STORE_NAME = 'blobs';

let dbPromise = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch((error) => {
      // Let the next call retry from scratch.
      dbPromise = null;
      throw error;
    });
  }
  return dbPromise;
}

/** Run one request in its own transaction and resolve with its result. */
async function transact(mode, run) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, mode);
    const request = run(tx.objectStore(STORE_NAME));
    let result;
    request.onsuccess = () => {
      result = request.result;
    };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Storage transaction was aborted.'));
  });
}

/** Store a Blob under `key`, replacing any value already there. */
export function putBlob(key, blob) {
  return transact('readwrite', (store) => store.put(blob, key)).then(() => undefined);
}

/** Read the Blob stored under `key`, or undefined when it is missing. */
export function getBlob(key) {
  return transact('readonly', (store) => store.get(key));
}

/** Remove the Blob stored under `key`. */
export function deleteBlob(key) {
  return transact('readwrite', (store) => store.delete(key)).then(() => undefined);
}

/** Remove every stored Blob. */
export function clearBlobs() {
  return transact('readwrite', (store) => store.clear()).then(() => undefined);
}
