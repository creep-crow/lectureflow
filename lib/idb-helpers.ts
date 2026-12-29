export function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

export function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () =>
      reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () =>
      reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

export function isClosedConnectionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: unknown; code?: unknown; message?: unknown };
  const name = typeof err.name === "string" ? err.name : "";
  const message = typeof err.message === "string" ? err.message : "";
  if (name === "InvalidStateError" || err.code === 11) {
    return true;
  }
  return /database connection is closing|connection.*closed/i.test(message);
}

export function isPermanentStorageError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: unknown; code?: unknown };
  const name = typeof err.name === "string" ? err.name : "";
  return name === "SecurityError" || err.code === 18;
}

export function isQuotaExceededError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: unknown; code?: unknown };
  const name = typeof err.name === "string" ? err.name : "";
  return name === "QuotaExceededError" || err.code === 22;
}

export function isTransientStorageError(error: unknown): boolean {
  if (isPermanentStorageError(error) || isQuotaExceededError(error)) {
    return false;
  }
  if (isClosedConnectionError(error)) return true;
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: unknown; code?: unknown; message?: unknown };
  const name = typeof err.name === "string" ? err.name : "";
  const message = typeof err.message === "string" ? err.message : "";
  if (
    name === "AbortError" ||
    err.code === 20 ||
    name === "UnknownError" ||
    name === "TransactionInactiveError"
  ) {
    return true;
  }
  return /transaction aborted|transaction failed|indexeddb request failed/i.test(
    message,
  );
}
