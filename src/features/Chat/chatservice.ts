const MAX_MESSAGE_LENGTH = 4000;
export type ChatApiMode = "responses" | "conversation";
const CHAT_FUNCTION_PATH = "/.netlify/functions/chat";
export const STREAM_END_MARKER = "__BLAZE_STREAM_END__";

const normalizeChatError = (error: unknown) => {
  if (
    error instanceof Error &&
    (error.name === "AbortError" ||
      error.message.toLowerCase().includes("abort") ||
      error.message.toLowerCase().includes("cancel"))
  ) {
    return "Request cancelled.";
  }
  if (error instanceof Error) return error.message;
  return "Unable to send message right now. Please try again.";
};

export const getOrCreateThreadId = async (
  existingThreadId?: string,
  mode: ChatApiMode = "responses",
) => {
  const candidateId = existingThreadId?.trim();
  if (mode === "responses") {
    if (candidateId?.startsWith("resp_")) return candidateId;
    return undefined;
  }

  if (candidateId?.startsWith("conv_")) return candidateId;
  return undefined;
};

const parseJsonSafely = async (response: Response) => {
  const rawBody = await response.text();
  try {
    return {
      rawBody,
      data: JSON.parse(rawBody) as Record<string, unknown>,
    };
  } catch {
    return {
      rawBody,
      data: {} as Record<string, unknown>,
    };
  }
};

const createBufferedChunkEmitter = (onStreamChunk?: (textSoFar: string) => void) => {
  if (!onStreamChunk) {
    return {
      emit: (_text: string) => {},
      flush: (_text: string) => {},
    };
  }

  let latestText = "";
  let rafId: number | null = null;

  const flush = (text: string) => {
    latestText = text;
    if (rafId !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    onStreamChunk(latestText);
  };

  const emit = (text: string) => {
    latestText = text;
    if (rafId !== null) return;
    if (typeof window === "undefined") {
      onStreamChunk(latestText);
      return;
    }

    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      onStreamChunk(latestText);
    });
  };

  return { emit, flush };
};

const readChatError = (
  response: Response,
  data: Record<string, unknown>,
  rawBody: string,
) => {
  const maybeError = typeof data.error === "string" ? data.error : "";
  const bodyLower = rawBody.toLowerCase();
  if (
    response.status === 504 ||
    bodyLower.includes("gateway timeout") ||
    bodyLower.includes("inactivity timeout")
  ) {
    return "The AI response took too long and timed out. Please retry.";
  }
  return maybeError || "Chat request failed.";
};

const readStreamedChatResponse = async ({
  response,
  onStreamChunk,
  abortSignal,
}: {
  response: Response;
  onStreamChunk?: (textSoFar: string) => void;
  abortSignal?: AbortSignal;
}) => {
  if (!response.body) {
    throw new Error("Chat request failed.");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const streamEmitter = createBufferedChunkEmitter(onStreamChunk);
  let buffer = "";
  let assistantText = "";
  let conversationId: string | undefined;
  let streamCompleted = false;

  const consumeEventBlock = (block: string) => {
    const dataLine = block
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.startsWith("data:"));
    if (!dataLine) return;

    const payload = JSON.parse(dataLine.slice(5).trim()) as {
      type?: string;
      text?: string;
      conversationId?: string;
      assistantText?: string;
      error?: string;
    };

    if (payload.type === "delta" && typeof payload.text === "string") {
      assistantText += payload.text;
      streamEmitter.emit(assistantText);
      return;
    }

    if (payload.type === "done") {
      streamCompleted = true;
      if (typeof payload.assistantText === "string" && payload.assistantText.trim()) {
        assistantText = payload.assistantText;
      }
      if (typeof payload.conversationId === "string") {
        conversationId = payload.conversationId;
      }
      streamEmitter.flush(assistantText);
      return;
    }

    if (payload.type === "error") {
      throw new Error(payload.error || "Chat request failed.");
    }
  };

  while (true) {
    if (abortSignal?.aborted) {
      await reader.cancel();
      throw new DOMException("Request aborted", "AbortError");
    }

    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() ?? "";
    for (const block of blocks) {
      consumeEventBlock(block);
    }
  }

  if (buffer.trim()) {
    consumeEventBlock(buffer);
  }

  const normalizedText = assistantText.trim();
  if (!normalizedText) {
    throw new Error("Response API returned an empty message.");
  }
  if (!streamCompleted) {
    throw new Error("Stream ended without completion marker. Please retry.");
  }

  streamEmitter.flush(normalizedText);
  return {
    conversationId,
    assistantText: normalizedText,
  };
};

export const sendMessageToAssistant = async ({
  conversationId,
  content,
  imageDataUrl,
  mealContext,
  mode = "conversation",
  stream = false,
  onStreamChunk,
  abortSignal,
}: {
  conversationId?: string;
  content: string;
  imageDataUrl?: string;
  mealContext?: string;
  mode?: ChatApiMode;
  stream?: boolean;
  endMarker?: string;
  onStreamChunk?: (textSoFar: string) => void;
  abortSignal?: AbortSignal;
}) => {
  const trimmedMessage = content.trim();
  const trimmedImageDataUrl = imageDataUrl?.trim();
  if (!trimmedMessage && !trimmedImageDataUrl) {
    throw new Error("Message or image is required.");
  }
  if (trimmedMessage.length > MAX_MESSAGE_LENGTH) {
    throw new Error(
      `Message is too long. Keep it under ${MAX_MESSAGE_LENGTH} characters.`,
    );
  }
  if (trimmedImageDataUrl && !trimmedImageDataUrl.startsWith("data:image/")) {
    throw new Error("Attached image format is invalid.");
  }

  try {
    const baseUrl = import.meta.env.VITE_CHAT_FUNCTION_URL?.trim() || CHAT_FUNCTION_PATH;
    const response = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      signal: abortSignal,
      body: JSON.stringify({
        conversationId,
        content: trimmedMessage,
        imageDataUrl: trimmedImageDataUrl,
        mealContext: mealContext?.trim() || undefined,
        mode,
        stream,
      }),
    });

    const contentType = response.headers.get("content-type") || "";
    if (stream && response.ok && contentType.includes("text/event-stream")) {
      return await readStreamedChatResponse({
        response,
        onStreamChunk,
        abortSignal,
      });
    }

    const { data, rawBody } = await parseJsonSafely(response);
    if (!response.ok) {
      throw new Error(readChatError(response, data, rawBody));
    }

    const assistantText =
      typeof data.assistantText === "string" ? data.assistantText.trim() : "";
    if (!assistantText) {
      throw new Error("Response API returned an empty message.");
    }

    onStreamChunk?.(assistantText);

    return {
      conversationId:
        typeof data.conversationId === "string" ? data.conversationId : undefined,
      assistantText,
    };
  } catch (error) {
    throw new Error(normalizeChatError(error));
  }
};
