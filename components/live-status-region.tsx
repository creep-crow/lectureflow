import type { ReactNode } from "react";

export type LiveStatusRegionProps = {
  as?: "span" | "div" | "p";
  className?: string;
  children: ReactNode;
};

export function LiveStatusRegion({
  as = "span",
  className,
  children,
}: LiveStatusRegionProps) {
  const Component = as;
  return (
    <Component
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className={className}
    >
      {children}
    </Component>
  );
}
