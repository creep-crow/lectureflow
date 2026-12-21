"use client";

import type { ReactNode } from "react";
import { usePathname } from "next/navigation";
import { AudioLines } from "lucide-react";
import Link, { NavigationGuardProvider } from "@/components/classroom-link";
import type { BeforeNavigateHandler } from "@/lib/navigation-guard";

export function AppShell({
  className,
  headerContent,
  mainClassName,
  children,
  footer,
  onBeforeNavigate,
}: {
  className?: string;
  headerContent?: ReactNode;
  mainClassName: string;
  children: ReactNode;
  footer?: ReactNode;
  onBeforeNavigate?: BeforeNavigateHandler;
}) {
  const pathname = usePathname();
  return (
    <NavigationGuardProvider onBeforeNavigate={onBeforeNavigate}>
      <div className={className ? `app-shell ${className}` : "app-shell"}>
        <header className="topbar">
          <Link
            className="brand"
            href="/"
            aria-current={pathname === "/" ? "page" : undefined}
          >
            <span className="brand-mark">
              <AudioLines size={23} aria-hidden="true" />
            </span>
            Lecture<span className="brand-light">Flow</span>
          </Link>
          {headerContent}
        </header>
        <main id="main-content" tabIndex={-1} className={mainClassName}>
          {children}
        </main>
        {footer}
      </div>
    </NavigationGuardProvider>
  );
}
