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
  decodeAndResampleMedia,
  isAbortError,
  slicePcmIntoChunks,
  transcribeMediaChunks,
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

async function waitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (signal.aborted) {
    void promise.catch(() => {});
    return { aborted: true };
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      void promise.catch(() => {});
      resolve({ aborted: true });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          resolve({ aborted: true });
        } else {
          resolve({ aborted: false, value });
        }
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          resolve({ aborted: true });
        } else {
          reject(err);
        }
      },
    );
  });
}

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

  onProgress({
    phase: "decoding",
    completedChunks: 0,
    currentChunk: 0,
    totalChunks: 0,
    savedSegments: 0,
    queuedSegments: 0,
    failedTranslations: 0,
    transcribedSegments: 0,
  });

  const decoded = await decodeAndResampleMedia(file, { signal });
  const chunks = slicePcmIntoChunks(decoded.pcm, {
    sampleRate: decoded.sampleRate,
  });

  if (signal.aborted) {
    return {
      classroomId: null,
      phase: "cancelled",
      savedSegments: 0,
      queuedSegments: 0,
      failedTranslations: 0,
      transcribedSegments: 0,
      cancelled: true,
    };
  }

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
  const pendingSaveIds = new Set<string>();
  const failedTranslationIds = new Set<string>();
  let latestPreview: ImportPreview | undefined;
  let currentChunk = 0;
  let completedChunks = 0;

  const getCounts = () => ({
    savedSegments: acknowledgedIds.size,
    queuedSegments: pendingSaveIds.size,
    failedTranslations: failedTranslationIds.size,
    transcribedSegments: segments.length,
  });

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
      pendingSaveIds.add(normalized.id);
      return {
        key: journalKey(classroomId, normalized.id),
        classroomId,
        segment: normalized,
        version,
        seq,
        updatedAt: Date.now(),
      };
    });
    const persistPromise = trackJournalOp(
      Promise.all(
        entries.map((entry) =>
          activeJournal.putPending(entry).catch(() => undefined),
        ),
      ),
    );
    const step = saveChain
      .catch(() => {})
      .then(async () => {
        await persistPromise;
        await saveSegmentBatch(
          classroomId,
          entries.map((entry) => entry.segment),
          signal,
        );
        await trackJournalOp(
          Promise.all(
            entries.map((entry) =>
              activeJournal
                .ackPending(classroomId, entry.segment.id, entry.version)
                .catch(() => undefined),
            ),
          ),
        );
        for (const entry of entries) {
          if (latestVersionById.get(entry.segment.id) === entry.version) {
            pendingSaveIds.delete(entry.segment.id);
          }
          acknowledgedIds.add(entry.segment.id);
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
          timeoutMs: settings.translationStream || thinking ? 180000 : 55000,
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
          onProgress({
            phase: completedChunks >= chunks.length ? "translating" : "transcribing",
            durationSeconds: decoded.durationSeconds,
            completedChunks,
            currentChunk,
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
      if (window.expected.some((row) => pendingSaveIds.has(row.id))) {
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

  try {
    const summary = await transcribeMediaChunks({
      chunks,
      sampleRate: decoded.sampleRate,
      signal,
      transcribe: async (audio, previousTranscript, reqSignal) => {
        const result = await api<{ text: string }>("/api/gemini/transcribe", {
          method: "POST",
          signal: reqSignal,
          headers: settings.geminiKey
            ? { "x-gemini-key": settings.geminiKey }
            : {},
          body: JSON.stringify({
            audio,
            model: settings.chunkModel,
            classroomId,
            ...(previousTranscript ? { previousTranscript } : {}),
          }),
        });
        return result.text;
      },
      onProgress: (info) => {
        completedChunks = info.completedChunks;
        currentChunk = info.currentChunk;
        onProgress({
          phase: "transcribing",
          durationSeconds: decoded.durationSeconds,
          completedChunks: info.completedChunks,
          currentChunk: info.currentChunk,
          totalChunks: info.totalChunks,
          retrying: info.retrying,
          classroomId,
          ...getCounts(),
          preview: latestPreview,
        });
      },
      onChunkTranscript: async ({ text, offsetMs, chunkIndex, totalChunks }) => {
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
        onProgress({
          phase: "transcribing",
          durationSeconds: decoded.durationSeconds,
          completedChunks: chunkIndex,
          currentChunk: chunkIndex,
          totalChunks,
          classroomId,
          ...getCounts(),
          preview: latestPreview,
        });
        await savePromise;
        onProgress({
          phase: "transcribing",
          durationSeconds: decoded.durationSeconds,
          completedChunks: chunkIndex,
          currentChunk: chunkIndex,
          totalChunks,
          classroomId,
          ...getCounts(),
          preview: latestPreview,
        });
        for (const seg of parts) {
          translator.append({ id: seg.id, text: seg.english });
        }
      },
    });

    if (!summary.cancelled && !signal.aborted && segments.length > 0) {
      onProgress({
        phase: "translating",
        durationSeconds: decoded.durationSeconds,
        completedChunks: summary.completedChunks,
        currentChunk: summary.completedChunks,
        totalChunks: summary.totalChunks,
        classroomId,
        ...getCounts(),
        preview: latestPreview,
      });
      const finishOutcome = await waitWithAbort(translator.finish(), signal);
      if (finishOutcome.aborted || signal.aborted) {
        translator.dispose();
      } else {
        await waitWithAbort(saveChain.catch(() => {}), signal);
      }
    }

    const cancelled = summary.cancelled || signal.aborted;
    if (cancelled) {
      translator.dispose();
    }
    const finalCounts = getCounts();
    const finalPhase: "completed" | "partial" | "cancelled" = cancelled
      ? "cancelled"
      : finalCounts.queuedSegments > 0 || finalCounts.failedTranslations > 0
        ? "partial"
        : "completed";

    onProgress({
      phase: finalPhase,
      durationSeconds: decoded.durationSeconds,
      completedChunks: summary.completedChunks,
      currentChunk: summary.completedChunks,
      totalChunks: summary.totalChunks,
      classroomId,
      ...finalCounts,
      preview: latestPreview,
    });

    return {
      classroomId,
      phase: finalPhase,
      ...finalCounts,
      cancelled,
    };
  } catch (err) {
    if (isAbortError(err) || signal.aborted) {
      translator.dispose();
      const cancelCounts = getCounts();
      onProgress({
        phase: "cancelled",
        durationSeconds: decoded.durationSeconds,
        completedChunks,
        currentChunk,
        totalChunks: chunks.length,
        classroomId,
        ...cancelCounts,
        preview: latestPreview,
      });
      return {
        classroomId,
        phase: "cancelled",
        ...cancelCounts,
        cancelled: true,
      };
    }
    if (segments.length > 0) {
      await saveChain.catch(() => {});
    }
    throw err;
  } finally {
    signal.removeEventListener("abort", onAbort);
    translator.dispose();
    pool.dispose?.();
    if (journalOps.size > 0) {
      await Promise.allSettled([...journalOps]);
    }
    if (ownsJournal) {
      activeJournal.close();
    }
  }
}
