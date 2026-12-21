"use client";
import { memo, useEffect, useState, useSyncExternalStore } from "react";
import { formatTime } from "@/lib/classroom-types";
import { MicLevelMeter } from "@/components/mic-level-meter";

export const LevelMeter = memo(function LevelMeter({
  subscribe,
  getLevel,
}: {
  subscribe: (listener: () => void) => () => void;
  getLevel: () => number;
}) {
  const level = useSyncExternalStore(subscribe, getLevel, () => 0);
  return <MicLevelMeter level={level} />;
});

export const RecordingTimer = memo(function RecordingTimer({
  running,
  baseMs,
  startedAt,
}: {
  running: boolean;
  baseMs: number;
  startedAt: number;
}) {
  const [tick, setTick] = useState({ startedAt: 0, deltaMs: 0 });
  useEffect(() => {
    if (!running || !startedAt) return;
    const timer = setInterval(() => {
      setTick({ startedAt, deltaMs: Math.max(0, Date.now() - startedAt) });
    }, 500);
    return () => clearInterval(timer);
  }, [running, startedAt]);
  const deltaMs =
    running && startedAt && tick.startedAt === startedAt ? tick.deltaMs : 0;
  return <span className="timer">{formatTime(baseMs + deltaMs)}</span>;
});
