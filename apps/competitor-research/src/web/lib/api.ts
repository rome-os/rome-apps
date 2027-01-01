import { fetchAppApi, startChat, navigateRome, type ChatWidget } from "@rome-os/app-web-sdk";

export interface Item {
  id: string;
  title: string;
  state: "running" | "waiting" | "stopped" | "done";
  statusLine: string;
  conclusion: string;
  cover: boolean;
  sessionId: string;
  folder: string;
  createdAt: string;
  updatedAt: string;
  doneAt: string;
}

export const AGENT = "competitor-research:research";
const APP_ID = "competitor-research";

async function failure(res: Response): Promise<Error> {
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  return new Error(body.error ?? `Request failed (${res.status})`);
}

export async function listItems(): Promise<Item[]> {
  const res = await fetchAppApi("research");
  if (!res.ok) throw await failure(res);
  return ((await res.json()) as { items: Item[] }).items;
}

export async function readReport(id: string): Promise<string> {
  const res = await fetchAppApi(`research/${encodeURIComponent(id)}/report`);
  if (!res.ok) throw await failure(res);
  return res.text();
}

export async function deleteItem(id: string): Promise<void> {
  const res = await fetchAppApi(`research/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok) throw await failure(res);
}

/** Exports the PDF and hands it to the browser as a download. */
export async function exportPdf(id: string, title: string): Promise<void> {
  const res = await fetchAppApi(`research/${encodeURIComponent(id)}/pdf`, { method: "POST" });
  if (!res.ok) throw await failure(res);
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = `${title.replace(/[\\/:*?"<>|]+/g, " ").trim() || "research"}.pdf`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const widgets = (route = ""): readonly ChatWidget[] => [{ type: "app", appId: APP_ID, ...(route ? { route } : {}) }];

/** Starts a chat with the Research agent. */
export async function startResearch(message: string): Promise<void> {
  await startChat({ message, agentName: AGENT, widgets: widgets() });
}

/** Opens the chat a research ran in, or, when that chat cannot be reopened, a new chat that names the research. */
export async function openChatOf(item: Item, newMessage: string): Promise<void> {
  if (item.sessionId) {
    try {
      const res = await fetch(`/api/chat/sessions/${encodeURIComponent(item.sessionId)}`);
      if (res.ok) {
        const session = (await res.json()) as { archivedAt?: string | null };
        if (!session.archivedAt) {
          navigateRome({ path: "chat", sessionId: item.sessionId, widgets: widgets(item.state === "done" ? item.id : "") });
          return;
        }
      }
    } catch {
      /* fall through to a new chat */
    }
  }
  await startChat({ message: newMessage, agentName: AGENT, widgets: widgets(item.state === "done" ? item.id : "") });
}
