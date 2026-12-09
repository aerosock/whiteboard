// IndexedDB storage for original imported PDF bytes so PDF export can overlay
// vector ink directly onto the original vector PDF pages without losing quality.

const DB_NAME = "wb_pdf_store";
const DB_VERSION = 1;
const STORE_NAME = "pdfs";

function openPdfDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Failed to open PDF database"));
  });
}

/**
 * Persist original PDF binary data keyed by board ID.
 * Fails silently if IndexedDB is blocked/full so import still succeeds.
 */
export async function saveBoardPdfBytes(boardId: string, bytes: ArrayBuffer): Promise<void> {
  try {
    const db = await openPdfDb();
    const copy = bytes.slice(0);
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      store.put(copy, boardId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("Failed to save PDF bytes"));
      tx.onabort = () => reject(tx.error || new Error("PDF storage transaction aborted"));
    });
    db.close();
  } catch (err) {
    console.warn("Could not persist original PDF bytes to IndexedDB:", err);
  }
}

/**
 * Load previously stored original PDF binary data for a board, or null if absent.
 */
export async function getBoardPdfBytes(boardId: string): Promise<ArrayBuffer | null> {
  try {
    const db = await openPdfDb();
    const result = await new Promise<ArrayBuffer | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(boardId);
      req.onsuccess = () => {
        const val = req.result;
        if (val instanceof ArrayBuffer) {
          resolve(val);
        } else if (ArrayBuffer.isView(val)) {
          resolve(val.buffer.slice(val.byteOffset, val.byteOffset + val.byteLength) as ArrayBuffer);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => reject(req.error || new Error("Failed to read PDF bytes"));
    });
    db.close();
    return result;
  } catch (err) {
    console.warn("Could not read original PDF bytes from IndexedDB:", err);
    return null;
  }
}

/**
 * Remove stored original PDF bytes when a board is deleted or overwritten.
 */
export async function deleteBoardPdfBytes(boardId: string): Promise<void> {
  try {
    const db = await openPdfDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      store.delete(boardId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("Failed to delete PDF bytes"));
    });
    db.close();
  } catch (err) {
    console.warn("Could not delete original PDF bytes from IndexedDB:", err);
  }
}
