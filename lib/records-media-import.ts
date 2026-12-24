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
  });

  const decoded = await decodeAndResampleMedia(file, { signal });
  const chunks = slicePcmIntoChunks(decoded.pcm, {
    sampleRate: decoded.sampleRate,
  });

  if (signal.aborted) {
    return { classroomId: null, savedSegments: 0, cancelled: true };
  }

  const classroom = await api<Classroom>("/api/classrooms", {
    method: "POST",
    signal,
    body: JSON.stringify({ title: trimmedTitle }),
  });

  const classroomId = classroom.id;
  let segments: Segment[] = [];
  let lastOffset = 0;
  let savedSegments = 0;
  let latestPreview: ImportPreview | undefined;
  let currentChunk = 0;
  let completedChunks = 0;

  const keys = translationKeys(settings);
  const pool = new TranslationKeyPool(
    keys,
    settings.translationConcurrency,
  );

  let saveChain: Promise<void> = Promise.resolve();
  const queueSave = (toSave: Segment[]) => {
    const snapshot = toSave.slice();
    saveChain = saveChain.then(() => saveSegmentBatch(classroomId, snapshot));
    return saveChain;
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
          signal: AbortSignal.timeout(
            settings.translationStream || thinking ? 180000 : 55000,
          ),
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
            savedSegments,
            preview: latestPreview,
          });
        }
        void queueSave([updated]);
      }
    },
    onRefined: async (window, groups) => {
      if (!snapshotMatches(segments, window.expected)) return false;
      await saveChain;
      if (!snapshotMatches(segments, window.expected)) return false;
      await api(`/api/classrooms/${encodeURIComponent(classroomId)}/refine`, {
        method: "POST",
        body: JSON.stringify({ expected: window.expected, groups }),
      });
      if (!snapshotMatches(segments, window.expected)) return false;
      segments = applyRefinement(segments, window.expected, groups);
      return true;
    },
    onPending: () => {},
    onError: () => {
      // Non-fatal: English segments remain persisted and user can retry translation in workspace.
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
          savedSegments,
          preview: latestPreview,
        });
      },
      onChunkTranscript: async ({ text, offsetMs, chunkIndex, totalChunks }) => {
        const nextOffset = clampSegmentOffset(Math.max(lastOffset, offsetMs));
        const parts = splitFinalizedUtterance(text, nextOffset);
        if (!parts.length) return;
        lastOffset = parts[parts.length - 1].offset_ms;
        segments = [...segments, ...parts];
        savedSegments += parts.length;
        const lastPart = parts[parts.length - 1];
        latestPreview = {
          segmentId: lastPart.id,
          offsetMs: lastPart.offset_ms,
          english: lastPart.english,
          chinese: "",
        };
        onProgress({
          phase: "transcribing",
          durationSeconds: decoded.durationSeconds,
          completedChunks: chunkIndex,
          currentChunk: chunkIndex,
          totalChunks,
          classroomId,
          savedSegments,
          preview: latestPreview,
        });
        await queueSave(parts);
        for (const seg of parts) {
          translator.append({ id: seg.id, text: seg.english });
        }
      },
    });

    if (savedSegments > 0) {
      onProgress({
        phase: "translating",
        durationSeconds: decoded.durationSeconds,
        completedChunks: summary.completedChunks,
        currentChunk: summary.completedChunks,
        totalChunks: summary.totalChunks,
        classroomId,
        savedSegments,
        preview: latestPreview,
      });
      await translator.finish();
      await saveChain;
    }

    onProgress({
      phase: summary.cancelled ? "cancelled" : "completed",
      durationSeconds: decoded.durationSeconds,
      completedChunks: summary.completedChunks,
      currentChunk: summary.completedChunks,
      totalChunks: summary.totalChunks,
      classroomId,
      savedSegments,
      preview: latestPreview,
    });

    return {
      classroomId,
      savedSegments,
      cancelled: summary.cancelled,
    };
  } catch (err) {
    if (isAbortError(err) || signal.aborted) {
      if (savedSegments > 0) {
        await translator.finish().catch(() => {});
        await saveChain.catch(() => {});
      }
      return {
        classroomId,
        savedSegments,
        cancelled: true,
      };
    }
    if (savedSegments > 0) {
      await saveChain.catch(() => {});
    }
    throw err;
  } finally {
    translator.dispose();
    pool.dispose?.();
  }
}
