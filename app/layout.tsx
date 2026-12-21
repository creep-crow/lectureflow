import type { Metadata } from "next";
import "./globals.css";
export const metadata: Metadata = {
  title: {
    default: "LectureFlow · 全英课堂助手",
    template: "%s · LectureFlow",
  },
  description: "Gemini 实时转写，DeepSeek 中英翻译，ChatGPT 总结分析。",
  icons: { icon: "/favicon.svg" },
};
export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN">
      <body>
        <a className="skip-link" href="#main-content">
          跳至主要内容
        </a>
        {children}
      </body>
    </html>
  );
}
