"use client";

import type { ReactNode } from "react";
import { usePathname } from "next/navigation";
import { AudioLines } from "lucide-react";
import Link from "@/components/classroom-link";

export function AppShell({
  className,
  headerContent,
  mainClassName,
  children,
  footer,
}: {
  className?: string;
  headerContent?: ReactNode;
  mainClassName: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const pathname = usePathname();
  return (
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
  );
}
