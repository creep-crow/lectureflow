export function buildWorkspaceSummaryPrompt(
  classroom: { id: string; title: string } | null | undefined,
  readOnly = false,
): string {
  const basePrompt = classroom
    ? `请使用 LectureFlow 工具读取课堂「${classroom.title}」（classroom_id: ${classroom.id}）的完整转写和已有笔记，按 nextCursor 读取所有分页。请使用标准 Markdown 格式（标题、列表、加粗、公式或代码块）用中文梳理核心概念、论证脉络、难点与复习问题，使用 [MM:SS] 或 [HH:MM:SS] 格式引用转写时间戳，区分课堂原文与补充解释，并调用 save_classroom_analysis 将总结保存到这堂课。不要修改转写或翻译。`
    : "请使用 LectureFlow 的 list_classrooms 找到最近一堂课，完整读取其转写与笔记，使用标准 Markdown 格式分析核心概念和难点，并用 [MM:SS] 或 [HH:MM:SS] 格式引用转写时间戳，并调用 save_classroom_analysis 保存总结。";

  return readOnly
    ? basePrompt.replace(
        /并调用 save_classroom_analysis[^。]*。/g,
        "只在聊天中展示总结，不要保存分析。",
      )
    : basePrompt;
}
