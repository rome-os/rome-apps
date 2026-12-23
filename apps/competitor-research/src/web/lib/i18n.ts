// UI strings. English and Simplified Chinese; any other locale shows English.
export type Lang = "en" | "zh";

export function langOf(locale: string | undefined): Lang {
  const l = (locale ?? "").toLowerCase().replaceAll("_", "-");
  if (l === "zh" || l === "zh-cn" || l === "zh-sg" || l.startsWith("zh-hans")) return "zh";
  return "en";
}

export interface Strings {
  title: string;
  newResearch: string;
  placeholder: string;
  start: string;
  cancel: string;
  openChat: string;
  askOrEdit: string;
  exportPdf: string;
  back: string;
  picked: (n: number) => string;
  analyze: string;
  analyzePlaceholder: string;
  emptyTitle: string;
  examples: string[];
  stopped: string;
  more: string;
  delete: string;
  deleteTitle: (title: string) => string;
  deleteBody: string;
  loadFailed: string;
  startFailed: string;
  reportFailed: string;
  /** The message that opens a chat about an existing research. */
  editMessage: (title: string, id: string, folder: string) => string;
  /** The block appended to the first message when reports are analysed together. */
  analyzeBlock: (items: { title: string; id: string; folder: string }[]) => string;
}

export const STRINGS: Record<Lang, Strings> = {
  en: {
    title: "Competitor research",
    newResearch: "New research",
    placeholder: "Which products, and what do you want to learn?",
    start: "Start",
    cancel: "Cancel",
    openChat: "Open chat",
    askOrEdit: "Ask or edit",
    exportPdf: "Export PDF",
    back: "Research",
    picked: (n) => `${n} selected`,
    analyze: "Analyze together",
    analyzePlaceholder: "What do you want to learn from these reports?",
    emptyTitle: "What should we research first?",
    examples: [
      "Compare Excalidraw and tldraw: how fast can a new user draw and share a diagram?",
      "Try the sign-up of Linear and show where a new user gets stuck",
      "How do Notion and Craft handle offline editing on a Mac?",
    ],
    stopped: "Stopped without a report. Open the chat to continue.",
    more: "More",
    delete: "Delete",
    deleteTitle: (t) => `Delete “${t}”?`,
    deleteBody: "The report, notes and screenshots are removed.",
    loadFailed: "Could not load the research list.",
    startFailed: "Could not start the chat.",
    reportFailed: "Could not open this report.",
    editMessage: (t, id, f) => `I want to ask about or change the research “${t}” (id ${id}, folder ${f}). Read its report first, then wait for my question.`,
    analyzeBlock: (items) => `Reports to analyze together:\n${items.map((i) => `- “${i.title}” (id ${i.id}, folder ${i.folder})`).join("\n")}`,
  },
  zh: {
    title: "竞品调研",
    newResearch: "新调研",
    placeholder: "想调研哪些产品？想弄清楚什么？",
    start: "开始",
    cancel: "取消",
    openChat: "打开聊天",
    askOrEdit: "提问或修改",
    exportPdf: "导出 PDF",
    back: "调研",
    picked: (n) => `已选 ${n} 份`,
    analyze: "一起分析",
    analyzePlaceholder: "想从这些报告里弄清楚什么？",
    emptyTitle: "先调研什么？",
    examples: [
      "对比 Excalidraw 和 tldraw：新用户多快能画出并分享一张图？",
      "走一遍 Linear 的注册流程，看新用户卡在哪里",
      "Notion 和 Craft 在 Mac 上怎么处理离线编辑？",
    ],
    stopped: "没有出报告就停下了。打开聊天继续。",
    more: "更多",
    delete: "删除",
    deleteTitle: (t) => `删除“${t}”？`,
    deleteBody: "报告、笔记和截图都会被删除。",
    loadFailed: "无法加载调研列表。",
    startFailed: "无法开始聊天。",
    reportFailed: "无法打开这份报告。",
    editMessage: (t, id, f) => `我想就调研“${t}”（编号 ${id}，文件夹 ${f}）提问或修改。先读它的报告，再等我提问。`,
    analyzeBlock: (items) => `要一起分析的报告：\n${items.map((i) => `- “${i.title}”（编号 ${i.id}，文件夹 ${i.folder}）`).join("\n")}`,
  },
};

export function formatDate(iso: string, lang: Lang): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return new Intl.DateTimeFormat(lang === "zh" ? "zh-CN" : "en", { month: lang === "zh" ? "long" : "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) }).format(d);
}
