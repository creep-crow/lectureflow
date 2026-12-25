import type { Settings } from "@/hooks/use-classroom";
import { api } from "@/lib/classroom-client";
import type { Classroom, Segment } from "@/lib/classroom-types";
import { translationKeys } from "@/lib/connection-preferences";
import {
  FastTranslator,
  applyRefinement,
  snapshotMatches,
} from "@/lib/fast-translation";
import {
  runChunkedMediaImport,
  type ImportPreview,
  type ImportProgressEvent,
  type ImportRunResult,
} from "@/lib/media-import";
import { clampSegmentOffset, normalizeSegmentForSave } from "@/lib/save-queue";
import {
  createSegmentJournal,
  journalKey,
  type SegmentJournal,
} from "@/lib/segment-journal";
import { splitFinalizedUtterance } from "@/lib/segment-sync";
import type { TranslationGroup } from "@/lib/semantic-translation";
import { translationApi } from "@/lib/translation-client";
import {
  translationStageOptions,
  type TranslationStage,
} from "@/lib/translation-config";
import { TranslationKeyPool } from "@/lib/translation-key-pool";

const MAX_SEGMENTS_PER_SAVE = 50;

export type RecordsImportParams = {
  file: File;
  title: string;
  settings: Settings;
  signal: AbortSignal;
  onProgress: (event: ImportProgressEvent) => void;
  journal?: SegmentJournal;
};

async function saveSegmentBatch(
  classroomId: string,
  segments: Segment[],
  signal?: AbortSignal,
) {
  if (!segments.length) return;
  for (let i = 0; i < segments.length; i += MAX_SEGMENTS_PER_SAVE) {
    if (signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    const batch = segments
      .slice(i, i + MAX_SEGMENTS_PER_SAVE)
      .map((segment) => normalizeSegmentForSave(segment));
    await api(`/api/classrooms/${encodeURIComponent(classroomId)}/segments`, {
      method: "POST",
      signal,
      body: JSON.stringify({ segments: batch }),
    });
  }
}

export async function runRecordsMediaImport(
  params: RecordsImportParams,
): Promise<ImportRunResult> {
  const { file, title, settings, signal, onProgress } = params;
  const trimmedTitle = title.trim() || "导入的英语课堂";

  return runChunkedMediaImport({
    file,
    signal,
    onProgress,
    setup: async ({ decoded, chunks, getProgressState, emitChunkProgress }) => {
      const classroom = await api<Classroom>("/api/classrooms", {
        method: "POST",
        signal,
        body: JSON.stringify({ title: trimmedTitle }),
      });

      const classroomId = classroom.id;
      const activeJournal = params.journal ?? createSegmentJournal();
      const ownsJournal = !params.journal;
      const journalOps = new Set<Promise<unknown>>();
      const trackJournalOp = <T,>(op: Promise<T>): Promise<T> => {
        journalOps.add(op);
        void op.finally(() => {
          journalOps.delete(op);
        });
        return op;
      };
      let nextVersion = 0;
      let nextSeq = 0;
      const seqById = new Map<string, number>();
      const latestVersionById = new Map<string, number>();
      let segments: Segment[] = [];
      let lastOffset = 0;
      const acknowledgedIds = new Set<string>();
      const recoverablePendingIds = new Set<string>();
      const inFlightSaveIds = new Set<string>();
      const failedTranslationIds = new Set<string>();
      const unpersistedTranslationIds = new Set<string>();
      const unpersistedSegmentIds = new Set<string>();
      let latestPreview: ImportPreview | undefined;

      const canPersistToReloadableJournal = async (): Promise<boolean> => {
        if (!ownsJournal) return true;
        if (typeof activeJournal.isDurable !== "function") return false;
        try {
          return await activeJournal.isDurable();
        } catch {
          return false;
        }
      };

      const hasUnacknowledgedSave = (id: string): boolean =>
        recoverablePendingIds.has(id) ||
        inFlightSaveIds.has(id) ||
        unpersistedTranslationIds.has(id) ||
        unpersistedSegmentIds.has(id);

      const getCounts = (options?: { includeInFlight?: boolean }) => {
        const includeInFlight = options?.includeInFlight ?? true;
        const queued = new Set<string>(recoverablePendingIds);
        if (includeInFlight) {
          for (const id of inFlightSaveIds) {
            queued.add(id);
          }
        }
        const failed = new Set<string>(failedTranslationIds);
        for (const id of unpersistedTranslationIds) {
          failed.add(id);
        }
        return {
          savedSegments: acknowledgedIds.size,
          queuedSegments: queued.size,
          failedTranslations: failed.size,
          unpersistedTranslations: unpersistedTranslationIds.size,
          unpersistedSegments: unpersistedSegmentIds.size,
          transcribedSegments: segments.length,
        };
      };

      const keys = translationKeys(settings);
      const pool = new TranslationKeyPool(
        keys,
        settings.translationConcurrency,
      );

      let saveChain: Promise<void> = Promise.resolve();
      const queueSave = (toSave: Segment[]) => {
        const entries = toSave.map((seg) => {
          const normalized = normalizeSegmentForSave(seg);
          const version = ++nextVersion;
          let seq = seqById.get(normalized.id);
          if (seq === undefined) {
            seq = ++nextSeq;
            seqById.set(normalized.id, seq);
          }
          latestVersionById.set(normalized.id, version);
          inFlightSaveIds.add(normalized.id);
          unpersistedTranslationIds.delete(normalized.id);
          unpersistedSegmentIds.delete(normalized.id);
          return {
            key: journalKey(classroomId, normalized.id),
            classroomId,
            segment: normalized,
            version,
            seq,
            updatedAt: Date.now(),
          };
        });
        const persistedById = new Map<string, boolean>();
        const persistPromise = trackJournalOp(
          (async () => {
            const reloadable = await canPersistToReloadableJournal();
            await Promise.all(
              entries.map(async (entry) => {
                if (!reloadable) {
                  persistedById.set(entry.segment.id, false);
                  if (latestVersionById.get(entry.segment.id) === entry.version) {
                    recoverablePendingIds.delete(entry.segment.id);
                  }
                  return;
                }
                try {
                  await activeJournal.putPending(entry);
                  persistedById.set(entry.segment.id, true);
                  if (latestVersionById.get(entry.segment.id) === entry.version) {
                    recoverablePendingIds.add(entry.segment.id);
                  }
                } catch {
                  persistedById.set(entry.segment.id, false);
                  if (latestVersionById.get(entry.segment.id) === entry.version) {
                    recoverablePendingIds.delete(entry.segment.id);
                  }
                }
              }),
            );
          })(),
        );
        const step = saveChain
          .catch(() => {})
          .then(async () => {
            await persistPromise;
            try {
              await saveSegmentBatch(
                classroomId,
                entries.map((entry) => entry.segment),
                signal,
              );
              await trackJournalOp(
                Promise.all(
                  entries.map((entry) =>
                    persistedById.get(entry.segment.id)
                      ? activeJournal
                          .ackPending(classroomId, entry.segment.id, entry.version)
                          .catch(() => undefined)
                      : Promise.resolve(),
                  ),
                ),
              );
              for (const entry of entries) {
                if (latestVersionById.get(entry.segment.id) === entry.version) {
                  recoverablePendingIds.delete(entry.segment.id);
                  unpersistedTranslationIds.delete(entry.segment.id);
                  unpersistedSegmentIds.delete(entry.segment.id);
                }
                acknowledgedIds.add(entry.segment.id);
              }
            } catch (err) {
              for (const entry of entries) {
                if (latestVersionById.get(entry.segment.id) === entry.version) {
                  if (!persistedById.get(entry.segment.id)) {
                    recoverablePendingIds.delete(entry.segment.id);
                    if (
                      acknowledgedIds.has(entry.segment.id) &&
                      Boolean(entry.segment.chinese)
                    ) {
                      unpersistedTranslationIds.add(entry.segment.id);
                    } else if (!acknowledgedIds.has(entry.segment.id)) {
                      unpersistedSegmentIds.add(entry.segment.id);
                    }
                  }
                }
              }
              throw err;
            } finally {
              for (const entry of entries) {
                if (latestVersionById.get(entry.segment.id) === entry.version) {
                  inFlightSaveIds.delete(entry.segment.id);
                }
              }
            }
          });
        saveChain = step;
        return step;
      };

      function requestTranslation<T>(
        path: string,
        payload: Record<string, unknown>,
        stage: TranslationStage,
      ) {
        const { thinking, thinkingControl } = translationStageOptions(
          stage,
          settings.translationThinking,
          settings.translationThinkingControl,
        );
        return pool.run((key) =>
          translationApi<T>(
            path,
            {
              method: "POST",
              signal,
              timeoutMs:
                settings.translationStream || thinking ? 180000 : 55000,
              headers: key ? { "x-translation-key": key } : {},
              body: JSON.stringify({
                ...payload,
                classroomId,
                model: settings.translationModel,
                baseUrl: settings.translationUrl,
                protocol: settings.translationProtocol,
                stream: settings.translationStream,
                thinking,
                thinkingControl,
              }),
            },
            settings.translationStream,
            () => {},
          ),
        );
      }

      const translator = new FastTranslator({
        concurrency: () => pool.concurrency,
        snapshot: () => segments,
        translate: async (fragment, context, lookback) => {
          const result = await requestTranslation<{
            translation: string;
            fidelityPassed?: boolean;
          }>(
            "/api/translate",
            {
              text: fragment.text,
              context,
              ...(lookback.length ? { lookback } : {}),
            },
            "draft",
          );
          return result.fidelityPassed === false
            ? { translation: result.translation, fidelityPassed: false }
            : result.translation;
        },
        refine: async (window) => {
          const result = await requestTranslation<{
            groups: TranslationGroup[];
          }>(
            "/api/translate/segments",
            {
              fragments: window.fragments,
              drafts: window.drafts,
              context: window.context,
              force: true,
            },
            "refine",
          );
          return result.groups;
        },
        onDraft: (fragment, translation) => {
          if (signal.aborted) return;
          failedTranslationIds.delete(fragment.id);
          let updated: Segment | undefined;
          segments = segments.map((s) => {
            if (s.id === fragment.id) {
              updated = {
                ...s,
                chinese: translation,
                translation_group: [],
                translationError: false,
                refinementError: false,
              };
              return updated;
            }
            return s;
          });
          if (updated) {
            void queueSave([updated]).catch(() => {});
            if (latestPreview && latestPreview.segmentId === updated.id) {
              latestPreview = {
                ...latestPreview,
                chinese: translation,
              };
              const progressState = getProgressState();
              onProgress({
                phase:
                  progressState.completedChunks >= chunks.length
                    ? "translating"
                    : "transcribing",
                durationSeconds: decoded.durationSeconds,
                completedChunks: progressState.completedChunks,
                currentChunk: progressState.currentChunk,
                totalChunks: chunks.length,
                classroomId,
                ...getCounts(),
                preview: latestPreview,
              });
            }
          }
        },
        onRefined: async (window, groups) => {
          if (signal.aborted) return false;
          if (!snapshotMatches(segments, window.expected)) return false;
          await saveChain.catch(() => {});
          if (signal.aborted) return false;
          if (window.expected.some((row) => hasUnacknowledgedSave(row.id))) {
            throw new Error("初译尚未保存，保留现有译文，请先重试同步。");
          }
          if (!snapshotMatches(segments, window.expected)) return false;
          await api(`/api/classrooms/${encodeURIComponent(classroomId)}/refine`, {
            method: "POST",
            signal,
            body: JSON.stringify({ expected: window.expected, groups }),
          });
          if (signal.aborted || !snapshotMatches(segments, window.expected)) {
            return false;
          }
          segments = applyRefinement(segments, window.expected, groups);
          for (const row of window.expected) {
            failedTranslationIds.delete(row.id);
          }
          return true;
        },
        onPending: () => {},
        onError: (_message, ids) => {
          if (signal.aborted) return;
          for (const id of ids) {
            failedTranslationIds.add(id);
          }
        },
      });

      const onAbort = () => {
        translator.dispose();
      };
      signal.addEventListener("abort", onAbort, { once: true });

      return {
        classroomId,
        transcribeConfig: {
          geminiKey: settings.geminiKey,
          chunkModel: settings.chunkModel,
        },
        onChunkTranscript: async ({
          text,
          offsetMs,
          chunkIndex,
          totalChunks,
        }) => {
          const nextOffset = clampSegmentOffset(Math.max(lastOffset, offsetMs));
          const parts = splitFinalizedUtterance(text, nextOffset);
          if (!parts.length) return;
          lastOffset = parts[parts.length - 1].offset_ms;
          segments = [...segments, ...parts];
          const lastPart = parts[parts.length - 1];
          latestPreview = {
            segmentId: lastPart.id,
            offsetMs: lastPart.offset_ms,
            english: lastPart.english,
            chinese: "",
          };
          const savePromise = queueSave(parts);
          emitChunkProgress(chunkIndex, totalChunks);
          await savePromise;
          emitChunkProgress(chunkIndex, totalChunks);
          for (const seg of parts) {
            translator.append({ id: seg.id, text: seg.english });
          }
        },
        hasImportedSegments: () => segments.length > 0,
        getCounts,
        isPartial: (counts) =>
          counts.queuedSegments > 0 ||
          counts.failedTranslations > 0 ||
          (counts.unpersistedSegments ?? 0) > 0,
        finishTranslation: () => translator.finish(),
        drainSaves: () => saveChain.catch(() => {}),
        finalizePendingSaves: async () => {
          if (journalOps.size > 0) {
            await Promise.allSettled([...journalOps]);
          }
        },
        disposeTranslator: () => {
          translator.dispose();
        },
        getPreview: () => latestPreview,
        onError: ({ completedChunks, currentChunk, counts, preview }) => {
          onProgress({
            phase: "error",
            durationSeconds: decoded.durationSeconds,
            completedChunks,
            currentChunk,
            totalChunks: chunks.length,
            classroomId,
            ...counts,
            preview,
          });
        },
        cleanup: async () => {
          signal.removeEventListener("abort", onAbort);
          translator.dispose();
          pool.dispose?.();
          if (journalOps.size > 0) {
            await Promise.allSettled([...journalOps]);
          }
          if (ownsJournal) {
            activeJournal.close();
          }
        },
      };
    },
  });
}
