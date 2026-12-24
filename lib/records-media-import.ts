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
};

async function saveSegmentBatch(classroomId: string, segments: Segment[]) {
  if (!segments.length) return;
  for (let i = 0; i < segments.length; i += MAX_SEGMENTS_PER_SAVE) {
    const batch = segments
      .slice(i, i + MAX_SEGMENTS_PER_SAVE)
      .map((segment) => normalizeSegmentForSave(segment));
    await api(`/api/classrooms/${encodeURIComponent(classroomId)}/segments`, {
      method: "POST",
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
    const snapshot = toSave.slice();
    for (const seg of snapshot) {
      pendingSaveIds.add(seg.id);
      acknowledgedIds.delete(seg.id);
    }
    const step = saveChain
      .catch(() => {})
      .then(async () => {
        await saveSegmentBatch(classroomId, snapshot);
        for (const seg of snapshot) {
          pendingSaveIds.delete(seg.id);
          acknowledgedIds.add(seg.id);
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
      if (!snapshotMatches(segments, window.expected)) return false;
      await saveChain.catch(() => {});
      if (window.expected.some((row) => pendingSaveIds.has(row.id))) {
        throw new Error("初译尚未保存，保留现有译文，请先重试同步。");
      }
      if (!snapshotMatches(segments, window.expected)) return false;
      await api(`/api/classrooms/${encodeURIComponent(classroomId)}/refine`, {
        method: "POST",
        body: JSON.stringify({ expected: window.expected, groups }),
      });
      if (!snapshotMatches(segments, window.expected)) return false;
      segments = applyRefinement(segments, window.expected, groups);
      for (const row of window.expected) {
        failedTranslationIds.delete(row.id);
      }
      return true;
    },
    onPending: () => {},
    onError: (_message, ids) => {
      for (const id of ids) {
        failedTranslationIds.add(id);
      }
    },
  });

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

    if (segments.length > 0) {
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
      await translator.finish();
      await saveChain.catch(() => {});
    }

    const finalCounts = getCounts();
    const finalPhase: "completed" | "partial" | "cancelled" = summary.cancelled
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
      cancelled: summary.cancelled,
    };
  } catch (err) {
    if (isAbortError(err) || signal.aborted) {
      if (segments.length > 0) {
        await translator.finish().catch(() => {});
        await saveChain.catch(() => {});
      }
      return {
        classroomId,
        phase: "cancelled",
        ...getCounts(),
        cancelled: true,
      };
    }
    if (segments.length > 0) {
      await saveChain.catch(() => {});
    }
    throw err;
  } finally {
    translator.dispose();
    pool.dispose?.();
  }
}
