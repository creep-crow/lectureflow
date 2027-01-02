"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  toRecoveryError,
  type RecoveryError,
} from "@/lib/classroom-client";
import type { Folder } from "@/lib/classroom-types";

export type FoldersCatalogResponse = {
  folders: Folder[];
  unfiled_count: number;
  available_tags?: string[];
};

export type FolderCatalogStatus = "idle" | "loading" | "ready" | "error";

export type UseFolderCatalogOptions = {
  enabled?: boolean;
};

export type FolderCatalogState = {
  status: FolderCatalogStatus;
  folders: Folder[];
  unfiledCount: number;
  availableTags: string[];
  error: RecoveryError | null;
  loading: boolean;
  ready: boolean;
  retry: () => void;
  refresh: () => void;
};

export function useFolderCatalog(
  options: UseFolderCatalogOptions = {},
): FolderCatalogState {
  const { enabled = true } = options;
  const [status, setStatus] = useState<FolderCatalogStatus>(
    enabled ? "loading" : "idle",
  );
  const [folders, setFolders] = useState<Folder[]>([]);
  const [unfiledCount, setUnfiledCount] = useState(0);
  const [availableTags, setAvailableTags] = useState<string[]>([]);
  const [error, setError] = useState<RecoveryError | null>(null);
  const [requestSeq, setRequestSeq] = useState(0);
  const enabledRef = useRef(enabled);

  useEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const abort = new AbortController();
    let active = true;
    void Promise.resolve().then(() => {
      if (!active || abort.signal.aborted) return;
      setStatus("loading");
      setError(null);
      void api<FoldersCatalogResponse>("/api/folders", { signal: abort.signal })
        .then((data) => {
          if (!active || abort.signal.aborted) return;
          setFolders(Array.isArray(data.folders) ? data.folders : []);
          setUnfiledCount(
            typeof data.unfiled_count === "number" ? data.unfiled_count : 0,
          );
          setAvailableTags(
            Array.isArray(data.available_tags) ? data.available_tags : [],
          );
          setError(null);
          setStatus("ready");
        })
        .catch((err) => {
          if (!active || abort.signal.aborted) return;
          setError(toRecoveryError(err, "加载课程文件夹失败，请重试。"));
          setStatus("error");
        });
    });
    return () => {
      active = false;
      abort.abort();
    };
  }, [enabled, requestSeq]);

  const reload = useCallback(() => {
    if (!enabledRef.current) return;
    setRequestSeq((prev) => prev + 1);
  }, []);

  return {
    status,
    folders,
    unfiledCount,
    availableTags,
    error,
    loading: status === "loading",
    ready: status === "ready",
    retry: reload,
    refresh: reload,
  };
}
