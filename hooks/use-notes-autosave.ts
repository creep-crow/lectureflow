"use client";
import { useEffect, useState, useSyncExternalStore, useCallback } from "react";
import { api } from "@/lib/classroom-client";
import type { Classroom, ClassroomData } from "@/lib/classroom-types";
import {
  DEFAULT_NOTES_DEBOUNCE_MS,
  NotesAutosaveController,
} from "@/lib/notes-autosave";

export type UseNotesAutosaveOptions = {
  debounceMs?: number;
  onSaved?: (classroom: Classroom) => void;
  onConflictLoaded?: (data: ClassroomData) => void;
};

export function useNotesAutosave(options: UseNotesAutosaveOptions = {}) {
  const { debounceMs = DEFAULT_NOTES_DEBOUNCE_MS, onSaved, onConflictLoaded } =
    options;

  const [controller] = useState(
    () =>
      new NotesAutosaveController({
        debounceMs,
        patchNotes: (id, notes, revision) =>
          api<Classroom>(`/api/classrooms/${encodeURIComponent(id)}`, {
            method: "PATCH",
            body: JSON.stringify({ notes, revision }),
          }),
        fetchLatest: (id) =>
          api<ClassroomData>(
            `/api/classrooms/${encodeURIComponent(id)}?segments=0`,
          ),
      }),
  );

  useEffect(() => {
    controller.setCallbacks({ onSaved, onConflictLoaded });
  }, [controller, onSaved, onConflictLoaded]);

  useEffect(() => () => controller.dispose(), [controller]);

  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  const setDraft = useCallback(
    (next: string) => controller.setDraft(next),
    [controller],
  );
  const saveNow = useCallback(() => controller.saveNow(), [controller]);
  const flush = useCallback(() => controller.flush(), [controller]);
  const discard = useCallback(() => controller.discard(), [controller]);
  const loadClassroom = useCallback(
    (classroom: Classroom | null) => controller.loadClassroom(classroom),
    [controller],
  );
  const flushAndLoadClassroom = useCallback(
    (classroom: Classroom | null) => controller.flushAndLoadClassroom(classroom),
    [controller],
  );
  const syncFromServer = useCallback(
    (classroom: Classroom) => controller.syncFromServer(classroom),
    [controller],
  );
  const hasPendingWork = useCallback(
    () => controller.hasPendingWork(),
    [controller],
  );

  return {
    ...snapshot,
    setDraft,
    saveNow,
    flush,
    discard,
    loadClassroom,
    flushAndLoadClassroom,
    syncFromServer,
    hasPendingWork,
  };
}
