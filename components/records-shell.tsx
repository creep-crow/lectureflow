"use client";

import { usePathname } from "next/navigation";
import Link from "@/components/classroom-link";
import { Mic, History, Settings2 } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import type { BeforeNavigateHandler } from "@/lib/navigation-guard";

export function RecordsShell({
  children,
  onBeforeNavigate,
  navigationLocked = false,
  navigationLockedReason,
  onLockedNavigate,
  onOpenSettings,
}: {
  children: React.ReactNode;
  onBeforeNavigate?: BeforeNavigateHandler;
  navigationLocked?: boolean;
  navigationLockedReason?: string;
  onLockedNavigate?: () => void;
  onOpenSettings?: () => void;
}) {
  const pathname = usePathname();
  return (
    <AppShell
      mainClassName="records-workspace"
      onBeforeNavigate={onBeforeNavigate}
      navigationLocked={navigationLocked}
      navigationLockedReason={navigationLockedReason}
      onLockedNavigate={onLockedNavigate}
      headerContent={
        <div className="records-header-content">
          <nav className="record-navigation" aria-label="课堂导航">
            <Link href="/" aria-current={pathname === "/" ? "page" : undefined}>
              <Mic size={16} aria-hidden="true" />
              实时课堂
            </Link>
            <Link
              href="/records"
              aria-current={pathname === "/records" ? "page" : undefined}
            >
              <History size={16} aria-hidden="true" />
              课堂记录
            </Link>
          </nav>
          {onOpenSettings && (
            <button
              type="button"
              className="outline-btn records-settings-btn"
              onClick={onOpenSettings}
            >
              <Settings2 size={16} aria-hidden="true" />
              连接设置
            </button>
          )}
        </div>
      }
    >
      {children}
    </AppShell>
  );
}
