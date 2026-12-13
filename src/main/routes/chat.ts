import { resolveModelMetadata } from "../ai/model-catalog.js";
import { replayOpenAIMessage, supersededMessageIds } from "../ai/replay.js";
import { recordModelAccessError } from "../ai/model-registry.js";
import fs from "fs";
import { Router, type Request } from "express";
import {
  streamText,
  generateText,
  convertToModelMessages,
  stepCountIs,
  generateId,
  type UIMessage,
  type FileUIPart,
  type ToolSet,
} from "ai";
import { eq, asc, sql, inArray, and } from "drizzle-orm";
import { getDb } from "../database.js";
import {
  conversations,
  messages,
  documents,
  images,
  projects,
} from "../db/schema.js";
import {
  anthropicWebSearch,
  resolveModel,
  resolveModelReference,
  getProviderOptions,
  supportsAnthropicCacheControl,
  modelLabel,
  isEffortLevel,
  DEFAULT_EFFORT,
  ModelReferenceError,
} from "../ai/providers.js";
import { loadInstructions } from "../ai/instructions.js";
import { createTools } from "../ai/tools/index.js";
import { showNotification } from "../native/notifications.js";
import { getApiKey } from "../settings.js";
import { responseAbortSignal } from "../response-abort.js";
import { safePathInside } from "../safe-paths.js";
import { type ResolvedModelReference } from "../ai/provider-config.js";

const router = Router({ mergeParams: true });

type ProjectRequest = Request<{ projectId: string }>;

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  try {
    return JSON.stringify(error);
  } catch {
    return "An unknown chat error occurred.";
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Older versions stored image markers as separate text parts after the
// prompt. Never interpret arbitrary typed text or attached document contents.
function storedImageIds(
  message: Pick<typeof messages.$inferSelect, "metadata" | "parts">,
): string[] {
  const ids = (message.metadata as { imageIds?: unknown } | null)?.imageIds;
  if (Array.isArray(ids))
    return ids.filter(
      (id): id is string => typeof id === "string" && UUID_RE.test(id),
    );
  const parts = message.parts as UIMessage["parts"];
  return parts.slice(1).flatMap((part) => {
    if (part.type !== "text") return [];
    const match =
      /^<attached_image id="([^"]+)" name="[^"]*">\[image attached\]<\/attached_image>$/.exec(
        part.text,
      );
    return match && UUID_RE.test(match[1]) ? [match[1]] : [];
  });
}

function escapedAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ─── Send message (streaming) ──────────────────────────────

router.post("/", async (req: ProjectRequest, res) => {
  const db = getDb();
  const { projectId } = req.params;
  const {
    messages: requestMessages,
    model_id,
    conversation_id,
    side,
    document_ids,
    image_ids,
  } = req.body;

  if (!model_id || !conversation_id) {
    res
      .status(422)
      .json({ error: "model_id and conversation_id are required" });
    return;
  }

  const abortSignal = responseAbortSignal(res);

  // Load project + conversation (we need conversation.effort).
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId));
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const [conversation] = await db
    .select()
    .from(conversations)
    .where(
      and(
        eq(conversations.id, conversation_id),
        eq(conversations.projectId, projectId),
      ),
    );
  if (!conversation) {
    res.status(404).json({ error: "Conversation not found" });
    return;
  }
  // Validate at read time — column is plain text with no DB-level CHECK,
  // and downstream provider mappers rely on the value being a known level.
  const effort = isEffortLevel(conversation.effort)
    ? conversation.effort
    : DEFAULT_EFFORT;

  // Honor the conversation's saved model when it's been pinned. The renderer
  // disables the selector after the first message, so any divergence between
  // request.model_id and conversation.model on a non-first request is a
  // renderer-state bug — defending here keeps stray requests from silently
  // routing to a different model than what the conversation history shows.
  // First message in a new conversation has model=null, so we trust the
  // request id then.
  const effectiveModelId: unknown = conversation.model || model_id;
  if (typeof effectiveModelId !== "string") {
    res.status(422).json({ error: "The selected model is invalid." });
    return;
  }

  let resolvedModelReference;
  let model;
  try {
    resolvedModelReference = resolveModelReference(effectiveModelId);
    model = resolveModel(resolvedModelReference);
  } catch (error) {
    if (error instanceof ModelReferenceError) {
      res.status(422).json({ error: error.message });
      return;
    }
    throw error;
  }

  // The client (useChat) sends the full UIMessage[] including the new user message.
  // Use that directly; the DB history would miss the new message.
  const history: UIMessage[] = Array.isArray(requestMessages)
    ? requestMessages
    : [];

  if (history.length === 0) {
    res.status(422).json({ error: "messages must not be empty" });
    return;
  }

  const roles = new Map(history.map((msg) => [msg?.id, msg?.role]));
  if (
    roles.size !== history.length ||
    history.some(
      (msg) =>
        !msg?.id || typeof msg.id !== "string" || !Array.isArray(msg.parts),
    )
  ) {
    res.status(422).json({ error: "Invalid or duplicate message IDs." });
    return;
  }
  const saved = await db
    .select({
      id: messages.id,
      conversationId: messages.conversationId,
      role: messages.role,
      metadata: messages.metadata,
      parts: messages.parts,
    })
    .from(messages)
    .where(inArray(messages.id, [...roles.keys()]));
  if (
    saved.some(
      (msg) =>
        msg.conversationId !== conversation.id ||
        msg.role !== roles.get(msg.id),
    )
  ) {
    res
      .status(409)
      .json({ error: "Message history does not match this conversation." });
    return;
  }
  const stored = new Map(saved.map((msg) => [msg.id, msg]));
  // The live renderer only knows the typed prompt. Restore the complete
  // server-side user turn before redacting earlier attachments for the model.
  for (const msg of history) {
    const original = stored.get(msg.id);
    if (original && msg.role === "user")
      msg.parts = original.parts as UIMessage["parts"];
  }

  // Attached documents are prepended to the last user message as text parts
  // wrapped in <attached_document> delimiters. This persists naturally in
  // message history (so future turns still see what the user attached) and
  // works on every provider since text parts are universal — no file-part
  // media-type juggling.
  if (document_ids?.length) {
    const attachedDocs = await db
      .select({
        id: documents.id,
        name: documents.name,
        content: documents.content,
      })
      .from(documents)
      .where(
        and(
          eq(documents.projectId, projectId),
          inArray(documents.id, document_ids),
        ),
      );

    if (attachedDocs.length > 0) {
      let lastUserIndex = -1;
      for (let i = history.length - 1; i >= 0; i--) {
        if (history[i].role === "user") {
          lastUserIndex = i;
          break;
        }
      }
      if (lastUserIndex >= 0 && !stored.has(history[lastUserIndex].id)) {
        const lastUser = history[lastUserIndex];
        const docParts = attachedDocs.map((d) => {
          // Escape XML-special characters in attributes so a doc titled
          // e.g. `Bob's "Notes" <draft>` doesn't break the delimiter.
          const safeName = (d.name ?? "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;");
          // Disarm any literal closing tag inside the content so it doesn't
          // visually terminate the block early to the model. We zero-width-
          // space the `</` so the model still sees the text but the pattern
          // doesn't match the delimiter.
          const safeContent = (d.content ?? "").replace(
            /<\/attached_document>/g,
            "<​/attached_document>",
          );
          // Include the doc id so the agent can call EditDocument directly.
          // Without this it would have to call SearchDocuments first, which
          // is scoped to the calling agent's own directory and won't find
          // docs created by a different model.
          return {
            type: "text" as const,
            text: `<attached_document id="${d.id}" name="${safeName}">\n${safeContent}\n</attached_document>`,
          };
        });
        history[lastUserIndex] = {
          ...lastUser,
          parts: [...docParts, ...lastUser.parts],
        };
      }
    }
  }

  // Persist only lightweight image references. On every request we resolve
  // references from the complete history and add file parts to model-only
  // messages. That keeps base64 out of the DB without losing images on a
  // follow-up, retry, or app reload.
  const requestedImageIds = Array.isArray(image_ids)
    ? [
        ...new Set(
          image_ids.filter((id): id is string => typeof id === "string"),
        ),
      ]
    : [];
  if (requestedImageIds.some((id) => !UUID_RE.test(id))) {
    res.status(422).json({ error: "One or more selected images are invalid." });
    return;
  }

  let lastUserIndex = -1;
  const skipped = supersededMessageIds(history);
  const imageIdsByMessage = new Map<number, string[]>();
  for (let i = 0; i < history.length; i++) {
    if (history[i].role !== "user" || skipped.has(history[i].id)) continue;
    lastUserIndex = i;
    const original = stored.get(history[i].id);
    const ids = original ? storedImageIds(original) : [];
    if (ids.length > 0) imageIdsByMessage.set(i, ids);
  }

  const allReferencedImageIds = new Set([...imageIdsByMessage.values()].flat());
  for (const id of requestedImageIds) allReferencedImageIds.add(id);

  const filePartByImageId = new Map<string, FileUIPart>();
  if (allReferencedImageIds.size > 0) {
    // Use the same catalog decision as the picker; unknown gateway models
    // keep the permissive image fallback rather than guessing from an alias.
    if (
      !resolveModelMetadata(
        resolvedModelReference.providerId,
        resolvedModelReference.modelId,
        resolvedModelReference.baseModelId,
      ).supportsImages
    ) {
      res.status(422).json({
        error: `The selected model (${modelLabel(effectiveModelId)}) does not support image input.`,
      });
      return;
    }

    const attachedImages = await db
      .select({
        id: images.id,
        name: images.name,
        path: images.path,
        mimeType: images.mimeType,
      })
      .from(images)
      .where(
        and(
          eq(images.projectId, projectId),
          inArray(images.id, [...allReferencedImageIds]),
        ),
      );

    const imageById = new Map(attachedImages.map((image) => [image.id, image]));
    if (requestedImageIds.some((id) => !imageById.has(id))) {
      res.status(422).json({
        error: "One or more selected images are no longer available.",
      });
      return;
    }

    const requestedIdSet = new Set(requestedImageIds);
    for (const image of attachedImages) {
      try {
        const fullPath = safePathInside(`${project.path}/images`, image.path);
        const mediaType = /^image\/[a-z0-9.+-]+$/i.test(image.mimeType)
          ? image.mimeType
          : "image/png";
        filePartByImageId.set(image.id, {
          type: "file",
          mediaType,
          filename: image.name,
          url: `data:${mediaType};base64,${fs.readFileSync(fullPath).toString("base64")}`,
        });
      } catch {
        if (requestedIdSet.has(image.id)) {
          res.status(422).json({
            error: `The selected image "${image.name}" could not be read.`,
          });
          return;
        }
        // A missing historical image must not permanently brick the chat.
        // Its lightweight reference remains visible to the model as context.
        continue;
      }
    }

    if (requestedImageIds.length > 0 && lastUserIndex >= 0) {
      const existingIds = new Set(imageIdsByMessage.get(lastUserIndex) ?? []);
      const newIds = requestedImageIds.filter((id) => !existingIds.has(id));
      const imageReferences = newIds.map((id) => {
        const image = imageById.get(id)!;
        return {
          type: "text" as const,
          text: `<attached_image id="${image.id}" name="${escapedAttribute(image.name)}">[image attached]</attached_image>`,
        };
      });
      if (imageReferences.length > 0) {
        history[lastUserIndex] = {
          ...history[lastUserIndex],
          // Keep the user's own text first so title generation is based on
          // their prompt rather than the synthetic attachment marker.
          parts: [...history[lastUserIndex].parts, ...imageReferences],
        };
      }
      imageIdsByMessage.set(lastUserIndex, [
        ...new Set([...existingIds, ...requestedImageIds]),
      ]);
    }
  }

  // Resolve model and create tools
  const baseTools = createTools(
    projectId,
    project.path,
    {
      bucket: resolvedModelReference.agentBucket,
      author: resolvedModelReference.author,
    },
    project.filesystemRoot,
  );

  // Add a provider-native web search tool so the agent can look up current info.
  const provider = resolvedModelReference.providerId;

  let WebSearch: ToolSet[string] | undefined = undefined;
  if (provider === "anthropic") {
    if (getApiKey("anthropic")) {
      WebSearch = anthropicWebSearch(resolvedModelReference.capabilityModelId);
    }
  } else if (provider === "openai") {
    const openaiKey = getApiKey("openai");
    if (openaiKey) {
      const { createOpenAI } = await import("@ai-sdk/openai");
      WebSearch = createOpenAI({ apiKey: openaiKey }).tools.webSearch();
    }
  }

  const allTools = WebSearch ? { ...baseTools, WebSearch } : baseTools;

  // The workspace pointer goes in the system prompt: it tells the agent the
  // project has a local working directory and points it at the workspace
  // tools. Without this, the agent doesn't know the tools exist or what root
  // they're scoped to.
  let systemPrompt = loadInstructions();
  if (project.filesystemRoot) {
    systemPrompt += `\n\n## Local Workspace\n\nThis project has a local working directory at:\n\`${project.filesystemRoot}\`\n\nUse ListDirectory, ReadFile, and SearchFiles to explore it. Paths passed to those tools are relative to the workspace root above. Use them whenever the user references their project code or asks you to investigate the codebase.`;
  }

  // Anthropic caches up to four breakpoints; mark the system prompt and the
  // last tool definition so the entire stable prefix (system + tools) becomes
  // a cache hit on every subsequent turn within the 1h TTL window. This
  // follows the model family rather than the connection, so Claude reached
  // through Vertex caches the same way it does on the direct route.
  const cacheBreakpointsSupported = supportsAnthropicCacheControl(
    resolvedModelReference,
  );
  const tools: ToolSet = (() => {
    if (!cacheBreakpointsSupported) return allTools;
    const entries = Object.entries(allTools);
    if (entries.length === 0) return allTools;
    const [lastKey, lastTool] = entries[entries.length - 1];
    const existingAnthropic =
      (lastTool.providerOptions?.anthropic as
        | Record<string, unknown>
        | undefined) ?? {};
    return {
      ...allTools,
      [lastKey]: {
        ...lastTool,
        providerOptions: {
          ...lastTool.providerOptions,
          anthropic: {
            ...existingAnthropic,
            cacheControl: { type: "ephemeral", ttl: "1h" },
          },
        },
      },
    };
  })();

  try {
    // Redact <attached_document> content from prior turns before sending to
    // the model — only the most recent user message keeps the full content.
    // The DB still holds the unredacted history (we pass `history` as
    // originalMessages below), so reloads and the Edit tool's id targeting
    // both still work. The agent can call ReadDocument(id) if it actually
    // needs an older turn's content.
    const ATTACHED_DOC_TAG_RE =
      /<attached_document\b([^>]*)>[\s\S]*?<\/attached_document>/g;
    const redactedHistory = history.map((msg, i) => {
      if (i === lastUserIndex) return msg;
      return {
        ...msg,
        parts: msg.parts.map((part) => {
          if (part.type !== "text") return part;
          const replaced = part.text.replace(
            ATTACHED_DOC_TAG_RE,
            "<attached_document$1>[content omitted from earlier turn — call ReadDocument with the id above if you need it]</attached_document>",
          );
          return replaced === part.text ? part : { ...part, text: replaced };
        }),
      };
    });

    for (const [messageIndex, imageIds] of imageIdsByMessage) {
      const imageParts = imageIds
        .map((id) => filePartByImageId.get(id))
        .filter((part): part is FileUIPart => part != null);
      if (imageParts.length === 0) continue;
      redactedHistory[messageIndex] = {
        ...redactedHistory[messageIndex],
        parts: [...imageParts, ...redactedHistory[messageIndex].parts],
      };
    }

    const responses =
      resolvedModelReference.providerId === "openai" ||
      resolvedModelReference.providerId === "azure";
    const modelHistory = redactedHistory.filter((msg) => !skipped.has(msg.id));
    const convertedMessages = await convertToModelMessages(
      responses ? modelHistory.map(replayOpenAIMessage) : modelHistory,
      { tools, ignoreIncompleteToolCalls: responses },
    );

    // Pass the system prompt as a message rather than the top-level `system`
    // string so we can attach providerOptions to it. For Anthropic this marks
    // the first cache breakpoint (the second is on the last tool above). The
    // 1h TTL is the max Anthropic offers and survives short user breaks.
    const modelMessages = [
      {
        role: "system" as const,
        content: systemPrompt,
        ...(cacheBreakpointsSupported && {
          providerOptions: {
            anthropic: {
              cacheControl: { type: "ephemeral" as const, ttl: "1h" as const },
            },
          },
        }),
      },
      ...convertedMessages,
    ];

    const result = streamText({
      model,
      messages: modelMessages,
      tools,
      stopWhen: stepCountIs(25),
      providerOptions: getProviderOptions(resolvedModelReference, {
        projectId,
        effort,
      }),
      abortSignal,
    });

    // Per-request accumulator for Anthropic's per-step cache_creation count
    // (see messageMetadata below).
    let anthropicCacheWrites = 0;
    let contextTokens: number | undefined;

    // Pipe the UI message stream directly to the Express response.
    // This hands lifecycle to the AI SDK so onFinish reliably runs before
    // the response closes, avoiding a race where the last assistant message
    // wouldn't get persisted.
    let streamFailed = false;
    result.pipeUIMessageStreamToResponse(res, {
      sendReasoning: true,
      originalMessages: history,
      generateMessageId: generateId,
      onError: (error) => {
        streamFailed = true;
        const message = formatErrorMessage(error);
        recordModelAccessError(effectiveModelId, message);
        console.error(`Chat stream error for ${effectiveModelId}:`, error);
        return message;
      },
      // Attach token usage to assistant messages on finish so the client can
      // render the usage widget. Without this the AI SDK doesn't ship usage
      // data through the UI stream and `metadata.usage` stays undefined.
      //
      // Anthropic doesn't populate the standard inputTokenDetails.cacheWriteTokens;
      // they expose cacheCreationInputTokens via providerMetadata on each
      // finish-step. Accumulate it across steps so the widget shows accurate
      // cache-write counts for Claude conversations too.
      messageMetadata: ({ part }) => {
        if (part.type === "finish-step") {
          contextTokens =
            part.usage.totalTokens ??
            (part.usage.inputTokens ?? 0) + (part.usage.outputTokens ?? 0);
          const anthropicMeta = part.providerMetadata?.anthropic as
            | { cacheCreationInputTokens?: number }
            | undefined;
          const writes = anthropicMeta?.cacheCreationInputTokens;
          if (typeof writes === "number") anthropicCacheWrites += writes;
          return undefined;
        }
        if (part.type === "finish") {
          const u = part.totalUsage;
          return {
            model: effectiveModelId,
            contextTokens,
            usage: {
              prompt_tokens: u.inputTokens,
              completion_tokens: u.outputTokens,
              cache_read_input_tokens: u.inputTokenDetails?.cacheReadTokens,
              cache_write_input_tokens:
                u.inputTokenDetails?.cacheWriteTokens ??
                (anthropicCacheWrites > 0 ? anthropicCacheWrites : undefined),
              reasoning_tokens: u.outputTokenDetails?.reasoningTokens,
            },
          };
        }
        return undefined;
      },
      onFinish: async ({
        messages: allMessages,
        responseMessage,
        isAborted,
      }) => {
        try {
          const [maxOrder] = await db
            .select({ max: sql<number>`COALESCE(MAX(order_index), -1)` })
            .from(messages)
            .where(eq(messages.conversationId, conversation_id));

          let nextIndex = (maxOrder?.max ?? -1) + 1;

          for (const msg of allMessages) {
            if (!stored.has(msg.id)) {
              await db.insert(messages).values({
                id: msg.id,
                conversationId: conversation_id,
                role: msg.role,
                parts: msg.parts as unknown as Record<string, unknown>,
                metadata:
                  msg.role === "user"
                    ? {
                        model: effectiveModelId,
                        imageIds:
                          history[lastUserIndex]?.id === msg.id
                            ? (imageIdsByMessage.get(lastUserIndex) ?? [])
                            : [],
                      }
                    : (msg.metadata ?? { model: effectiveModelId }),
                orderIndex: nextIndex++,
              });
            } else if (msg.role === "assistant") {
              // Only continuations and completed client tools can change a
              // saved assistant message. Never replace a stored user turn.
              const continuation = msg.id === responseMessage.id;
              if (
                !continuation &&
                JSON.stringify(stored.get(msg.id)?.parts) ===
                  JSON.stringify(msg.parts)
              )
                continue;
              await db
                .update(messages)
                .set({
                  parts: msg.parts,
                  ...(continuation
                    ? { metadata: msg.metadata ?? { model: effectiveModelId } }
                    : {}),
                })
                .where(
                  and(
                    eq(messages.id, msg.id),
                    eq(messages.conversationId, conversation.id),
                    eq(messages.role, "assistant"),
                  ),
                );
            }
          }

          // Update conversation title on first message
          const [conv] = await db
            .select()
            .from(conversations)
            .where(
              and(
                eq(conversations.id, conversation_id),
                eq(conversations.projectId, projectId),
              ),
            );
          if (
            conv?.title === "New Chat" &&
            !streamFailed &&
            !isAborted &&
            !abortSignal.aborted
          ) {
            const firstUserMsg = allMessages.find(
              (m) => m.role === "user" && !skipped.has(m.id),
            );
            const title = await generateConversationTitle(
              firstUserMsg,
              resolvedModelReference,
              abortSignal,
            );
            await db
              .update(conversations)
              .set({
                title,
                model: effectiveModelId,
                side: side ?? conv.side,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(conversations.id, conversation_id),
                  eq(conversations.projectId, projectId),
                ),
              );
          } else if (conv && !conv.model) {
            // Model identity is independent of title generation. An empty
            // conversation may have been renamed before its first message.
            await db
              .update(conversations)
              .set({
                model: effectiveModelId,
                side: side ?? conv.side,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(conversations.id, conversation_id),
                  eq(conversations.projectId, projectId),
                ),
              );
          } else {
            await db
              .update(conversations)
              .set({ updatedAt: new Date() })
              .where(
                and(
                  eq(conversations.id, conversation_id),
                  eq(conversations.projectId, projectId),
                ),
              );
          }

          // Skip the "response complete" desktop notification when the user
          // clicked stop — the run didn't finish, it was cancelled.
          if (!streamFailed && !isAborted && !abortSignal.aborted) {
            const assistantText =
              responseMessage.parts
                ?.filter(
                  (p): p is { type: "text"; text: string } => p.type === "text",
                )
                .map((p) => p.text)
                .join("\n") ?? "";
            const preview = assistantText.split("\n").slice(0, 3).join("\n");
            showNotification(
              modelLabel(effectiveModelId),
              preview || "Agent response complete",
              {
                projectId,
                conversationId: conversation_id,
              },
            );
          }
        } catch (err) {
          console.error("Error persisting messages:", err);
        }
      },
    });
  } catch (err) {
    console.error("Chat error:", err);
    res.status(500).json({ error: (err as Error).message });
  }
});

// ─── Get messages for a conversation ───────────────────────

router.get("/messages", async (req: ProjectRequest, res) => {
  const db = getDb();
  const conversationId = req.query.conversation_id as string;
  if (!conversationId) {
    res.json([]);
    return;
  }

  const [conversation] = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(
      and(
        eq(conversations.id, conversationId),
        eq(conversations.projectId, req.params.projectId),
      ),
    );
  if (!conversation) {
    res.status(404).json({ error: "Conversation not found" });
    return;
  }

  const msgs = await db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(asc(messages.orderIndex));

  // Return as UIMessage[] — no transformation needed
  res.json(
    msgs.map((m) => ({
      id: m.id,
      role: m.role,
      parts: m.parts,
      ...(m.metadata ? { metadata: m.metadata } : {}),
    })),
  );
});

// ─── Clear messages in all project conversations ─────────
// Matches Laravel: deletes messages but keeps the conversation records.

router.delete("/", async (req: ProjectRequest, res) => {
  const db = getDb();
  const { projectId } = req.params;

  const convIds = db
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.projectId, projectId));

  await db.delete(messages).where(inArray(messages.conversationId, convIds));

  // Touch project updated_at (like Laravel's $project->touch())
  await db
    .update(projects)
    .set({ updatedAt: new Date() })
    .where(eq(projects.id, projectId));

  res.status(204).end();
});

// ─── Title generation helper ───────────────────────────────

async function generateConversationTitle(
  firstUserMessage: UIMessage | undefined,
  resolved: ResolvedModelReference,
  abortSignal: AbortSignal,
): Promise<string> {
  if (!firstUserMessage) return "New Chat";

  const userText = firstUserMessage.parts
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((part) => part.text)
    .join("\n")
    .replace(/<attached_document\b[^>]*>[\s\S]*?<\/attached_document>/g, "")
    .replace(/<attached_image\b[^>]*>[\s\S]*?<\/attached_image>/g, "")
    .trim();
  if (!userText) return "New Chat";

  try {
    // Title with the conversation's own model. Titling used to be limited to
    // direct OpenAI connections so that no prompt reached a provider the user
    // had not chosen for this conversation, which left every other connection
    // — including Azure, which is the same model family — with nothing but the
    // truncation fallback. Using the conversation's own model honors that rule
    // and works everywhere. It is one short request per new conversation, and
    // no reasoning options are sent.
    const { text } = await generateText({
      model: resolveModel(resolved),
      abortSignal,
      system:
        "Generate a short, descriptive title for a conversation based on the user's first message. Max 50 characters. No quotes. Just the title.",
      prompt: userText,
    });
    const title = text.trim();
    if (title) return title;
  } catch {
    // Any failure — unreachable provider, revoked credentials — falls through
    // to the local truncation below.
  }

  return userText.length > 50 ? userText.substring(0, 47) + "..." : userText;
}

export default router;
