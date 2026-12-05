'use strict';
/*
 * IndexedDB:
 *  - tasks : trạng thái mỗi download (segments, size, etag...) để resume sau khi tắt trình duyệt
 *  - chunks: dữ liệu đã tải, mỗi bản ghi = {taskId, offset, size, blob}
 */
const DB = (() => {
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open('pdm', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('tasks', { keyPath: 'id' });
        const chunks = db.createObjectStore('chunks', { autoIncrement: true });
        chunks.createIndex('taskId', 'taskId', { unique: false });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  /** Chạy fn(store) trong 1 transaction, resolve khi transaction commit. */
  async function run(storeName, mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const req = fn(tx.objectStore(storeName));
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
  }

  return {
    putTask: (task) => run('tasks', 'readwrite', (s) => s.put(task)),
    deleteTask: (id) => run('tasks', 'readwrite', (s) => s.delete(id)),
    getAllTasks: () => run('tasks', 'readonly', (s) => s.getAll()),
    addChunk: (chunk) => run('chunks', 'readwrite', (s) => s.add(chunk)),
    getChunks: (taskId) => run('chunks', 'readonly', (s) => s.index('taskId').getAll(taskId)),
    deleteChunks: (taskId) =>
      run('chunks', 'readwrite', (s) => {
        const req = s.index('taskId').getAllKeys(taskId);
        req.onsuccess = () => { for (const key of req.result) s.delete(key); };
      }).then(() => undefined),
  };
})();
