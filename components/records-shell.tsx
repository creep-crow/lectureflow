"use client";

import { usePathname } from "next/navigation";
import Link from "@/components/classroom-link";
import { Mic, History } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import type { BeforeNavigateHandler } from "@/lib/navigation-guard";

export function RecordsShell({
  children,
  onBeforeNavigate,
}: {
  children: React.ReactNode;
  onBeforeNavigate?: BeforeNavigateHandler;
}) {
  const pathname = usePathname();
  return (
    <AppShell
      mainClassName="records-workspace"
      onBeforeNavigate={onBeforeNavigate}
      headerContent={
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
      }
    >
      {children}
    </AppShell>
  );
}
