import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "课堂记录",
};

export default function RecordsLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return children;
}
