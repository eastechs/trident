import type { UIMessage } from "ai";

// A failed request can leave just a user turn or an empty assistant stub.
// Providers can merge consecutive user messages into a single instruction.
// Keep the latest prompt (including an explicit Retry) and any answered turns.
export function supersededMessageIds(history: UIMessage[]): Set<string> {
  const skipped = new Set<string>();
  let pending: string[] = [];
  for (const message of history) {
    if (message.role === "user") {
      for (const id of pending) skipped.add(id);
      pending = [message.id];
    } else if (pending.length && message.role === "assistant") {
      const answered = message.parts.some(
        (part) =>
          (part?.type === "text" &&
            typeof part.text === "string" &&
            part.text.trim() !== "") ||
          part?.type === "file" ||
          (part != null && typeof part === "object" && "toolCallId" in part),
      );
      if (answered) pending = [];
      else pending.push(message.id);
    }
  }
  return skipped;
}

// Responses can emit item IDs before the provider commits the response.
// Stop leaves those IDs in both the live UI and older saved conversations.
// Only change the outgoing copy. Completed responses keep their references.
export function replayOpenAIMessage(message: UIMessage): UIMessage {
  if (message.role !== "assistant") return message;
  const finished = (message.metadata as { usage?: unknown } | undefined)?.usage;
  if (
    finished &&
    !message.parts.some((part) => "state" in part && part.state === "streaming")
  )
    return message;

  return {
    ...message,
    parts: message.parts.map((part) => {
      if (part.type === "text" || part.type === "reasoning") {
        return { ...part, providerMetadata: undefined };
      }
      if ("toolCallId" in part) {
        return {
          ...part,
          callProviderMetadata: undefined,
          resultProviderMetadata: undefined,
        };
      }
      return part;
    }),
  };
}
