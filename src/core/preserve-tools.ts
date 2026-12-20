import type { ContextEvent } from "@earendil-works/pi-coding-agent";

type Message = ContextEvent["messages"][number];

/** Preserve the whole assistant message and all its results, including sibling calls. */
export function selectToolGroups(messages: Message[], ids: string[], names: string[]): string[][] | null {
  const groups: string[][] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    const calls = message.content.filter((part) => part.type === "toolCall");
    if (!calls.some((call) => names.includes(call.name))) continue;
    const remaining = new Set(calls.map((call) => call.id));
    const group = [ids[i]];
    for (let j = i + 1; j < messages.length && remaining.size; j++) {
      const result = messages[j];
      if (result.role === "assistant" || result.role === "user") break;
      if (result.role === "toolResult" && remaining.delete(result.toolCallId)) group.push(ids[j]);
    }
    if (remaining.size) return null;
    groups.push(group);
  }
  return groups;
}

type Entry = {
  id: string;
  type: string;
  message?: Message;
  targetId?: string;
  replacement?: { content: unknown } | null;
};

/** Resolve stored entry IDs against the active branch and its latest context edits. */
export function restoreToolGroups(entries: Entry[], groups: string[][]): Message[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const edits = new Map(entries.filter((entry) => entry.type === "context_edit").map((entry) => [entry.targetId, entry]));
  return groups.flatMap((group) => {
    const messages = group.flatMap((id) => {
      const message = byId.get(id)?.message;
      const edit = edits.get(id);
      if (!message || edit?.replacement === null) return [];
      if (!edit?.replacement) return [message];
      const content = edit.replacement.content;
      if ((message.role === "assistant" || message.role === "toolResult") && typeof content === "string") {
        return [{ ...message, content: [{ type: "text" as const, text: content }] }];
      }
      return [{ ...message, content } as Message];
    });
    // An edit may have removed a call or result. Never introduce an orphan.
    const assistant = messages[0];
    if (messages.length !== group.length || assistant?.role !== "assistant" || !Array.isArray(assistant.content)) return [];
    const calls = assistant.content.filter((part) => part.type === "toolCall");
    const results = messages.slice(1);
    if (calls.length !== results.length || calls.some((call) =>
      !results.some((result) => result.role === "toolResult" && result.toolCallId === call.id))) return [];
    return messages;
  });
}
