"use client";

import {
  createContext,
  useContext,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  handleGuardedNavigation,
  type BeforeNavigateHandler,
} from "@/lib/navigation-guard";

const NavigationGuardContext = createContext<BeforeNavigateHandler | undefined>(
  undefined,
);

export function NavigationGuardProvider({
  onBeforeNavigate,
  children,
}: {
  onBeforeNavigate?: BeforeNavigateHandler;
  children: ReactNode;
}) {
  return (
    <NavigationGuardContext.Provider value={onBeforeNavigate}>
      {children}
    </NavigationGuardContext.Provider>
  );
}

// Use native navigation: the pinned framework's production Link shim can lose
// dynamic navigation exports during bundling. All classroom data is persisted.
export default function ClassroomLink({
  onClick,
  href,
  ...props
}: ComponentProps<"a">) {
  const beforeNavigate = useContext(NavigationGuardContext);
  return (
    <a
      {...props}
      href={href}
      onClick={(e) => {
        onClick?.(e);
        if (href && beforeNavigate) {
          void handleGuardedNavigation(e, href, beforeNavigate);
        }
      }}
    />
  );
}
