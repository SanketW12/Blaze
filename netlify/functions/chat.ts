import OpenAI from "openai";

type ChatApiMode = "responses" | "conversation";

type ChatPayload = {
  conversationId?: string;
  content?: string;
  imageDataUrl?: string;
  mealContext?: string;
  mode?: ChatApiMode;
  stream?: boolean;
  endMarker?: string;
};

type AssistantResponse = {
  output_text?: string;
  output?: Array<{
    type?: string;
    role?: string;
    content?: Array<{ type?: string; text?: string }>;
  }>;
};

const MAX_MESSAGE_LENGTH = 4000;
const encoder = new TextEncoder();

const trimEnv = (value: string | undefined) => {
  if (!value) return undefined;
  const normalized = value.trim().replace(/^['"]|['"]$/g, "");
  return normalized || undefined;
};

const readEnv = (name: string) => {
  const netlifyEnv = (
    globalThis as {
      Netlify?: { env?: { get?: (key: string) => string | undefined } };
    }
  ).Netlify?.env;
  const fromNetlify =
    typeof netlifyEnv?.get === "function" ? netlifyEnv.get(name) : undefined;
  return trimEnv(fromNetlify) || trimEnv(process.env[name]);
};

const getModel = () =>
  readEnv("OPENAI_MODEL") || readEnv("VITE_OPENAI_MODEL") || "gpt-4.1-mini";

const getMaxOutputTokens = () => {
  const value = Number(
    readEnv("OPENAI_MAX_OUTPUT_TOKENS") || readEnv("VITE_OPENAI_MAX_OUTPUT_TOKENS"),
  );
  return Number.isFinite(value) && value > 0 ? value : 1000;
};

const getClient = () => {
  const apiKey = readEnv("OPENAI_API_KEY");
  if (!apiKey) {
    throw new Error("Missing OPENAI_API_KEY");
  }
  return new OpenAI({ apiKey });
};

const jsonResponse = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const extractAssistantText = (response: AssistantResponse) => {
  if (typeof response.output_text === "string" && response.output_text.trim()) {
    return response.output_text.trim();
  }

  const textParts =
    response.output
      ?.filter((item) => item.type === "message" && item.role === "assistant")
      .flatMap((item) => item.content ?? [])
      .filter((part) => part.type === "output_text" && typeof part.text === "string")
      .map((part) => part.text?.trim() ?? "")
      .filter(Boolean) ?? [];

  return textParts.join("\n").trim();
};

const getOrCreateContextId = async (
  client: OpenAI,
  id: string | undefined,
  mode: ChatApiMode,
) => {
  const candidateId = id?.trim();
  if (mode === "responses") {
    return candidateId?.startsWith("resp_") ? candidateId : undefined;
  }

  if (candidateId?.startsWith("conv_")) return candidateId;

  const conversationApi = (
    client as unknown as { conversations?: { create: () => Promise<{ id: string }> } }
  ).conversations;
  if (!conversationApi?.create) {
    throw new Error("Conversations API is unavailable in this SDK version.");
  }
  const created = await conversationApi.create();
  return created.id;
};

const buildRequestBody = (
  payload: ChatPayload,
  contextId: string | undefined,
  mode: ChatApiMode,
) => {
  const trimmedMessage = payload.content?.trim() ?? "";
  const trimmedImageDataUrl = payload.imageDataUrl?.trim();

  const requestBody: {
    model: string;
    max_output_tokens: number;
    store: boolean;
    input: Array<{
      role: "user";
      content: Array<
        | { type: "input_text"; text: string }
        | { type: "input_image"; image_url: string; detail: "auto" }
      >;
    }>;
    instructions?: string;
    previous_response_id?: string;
    conversation?: string;
  } = {
    model: getModel(),
    max_output_tokens: getMaxOutputTokens(),
    store: true,
    input: [
      {
        role: "user",
        content: [
          ...(trimmedMessage ? [{ type: "input_text" as const, text: trimmedMessage }] : []),
          ...(trimmedImageDataUrl
            ? [{ type: "input_image" as const, image_url: trimmedImageDataUrl, detail: "auto" as const }]
            : []),
        ],
      },
    ],
  };

  if (payload.mealContext?.trim()) {
    requestBody.instructions = payload.mealContext.trim();
  }

  if (mode === "conversation" && contextId) {
    requestBody.conversation = contextId;
  } else if (mode === "responses" && contextId) {
    requestBody.previous_response_id = contextId;
  }

  return requestBody;
};

const sseEvent = (payload: Record<string, unknown>) =>
  encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);

const createChatStream = ({
  client,
  requestBody,
  contextId,
  mode,
  abortSignal,
}: {
  client: OpenAI;
  requestBody: Record<string, unknown>;
  contextId: string | undefined;
  mode: ChatApiMode;
  abortSignal?: AbortSignal;
}) =>
  new ReadableStream<Uint8Array>({
    async start(controller) {
      let assistantText = "";
      let responseId: string | undefined;

      try {
        const responseStream = await (
          client.responses.stream as unknown as (
            body: Record<string, unknown>,
            options?: { signal?: AbortSignal },
          ) => Promise<{
            [Symbol.asyncIterator](): AsyncIterator<Record<string, unknown>>;
            finalResponse?: () => Promise<AssistantResponse & { id?: string }>;
          }>
        )(requestBody, { signal: abortSignal });

        for await (const eventChunk of responseStream) {
          if (abortSignal?.aborted) {
            throw new DOMException("Request aborted", "AbortError");
          }

          const eventType = eventChunk.type;
          if (eventType === "response.created") {
            const responseObject = eventChunk.response as { id?: string } | undefined;
            if (typeof responseObject?.id === "string") {
              responseId = responseObject.id;
            }
          }

          if (eventType === "response.output_text.delta") {
            const delta = eventChunk.delta;
            if (typeof delta === "string" && delta) {
              assistantText += delta;
              controller.enqueue(sseEvent({ type: "delta", text: delta }));
            }
          }

          if (eventType === "response.completed") {
            const responseObject = eventChunk.response as
              | (AssistantResponse & { id?: string })
              | undefined;
            if (!assistantText && responseObject) {
              assistantText = extractAssistantText(responseObject);
              if (assistantText) {
                controller.enqueue(sseEvent({ type: "delta", text: assistantText }));
              }
            }
            if (typeof responseObject?.id === "string") {
              responseId = responseObject.id;
            }
          }
        }

        if (typeof responseStream.finalResponse === "function") {
          const finalResponse = await responseStream.finalResponse();
          if (!assistantText) {
            assistantText = extractAssistantText(finalResponse);
            if (assistantText) {
              controller.enqueue(sseEvent({ type: "delta", text: assistantText }));
            }
          }
          if (typeof finalResponse.id === "string") {
            responseId = finalResponse.id;
          }
        }

        const trimmedText = assistantText.trim();
        if (!trimmedText) {
          throw new Error("Response API returned an empty message.");
        }

        const nextContextId =
          mode === "conversation" ? contextId ?? responseId : responseId ?? contextId;

        controller.enqueue(
          sseEvent({
            type: "done",
            conversationId: nextContextId,
            assistantText: trimmedText,
          }),
        );
        controller.close();
      } catch (error) {
        const message =
          error instanceof Error &&
          (error.name === "AbortError" || error.message.toLowerCase().includes("abort"))
            ? "Request cancelled."
            : error instanceof Error
              ? error.message
              : "Unable to send message right now.";
        controller.enqueue(sseEvent({ type: "error", error: message }));
        controller.close();
      }
    },
  });

export default async (req: Request) => {
  if (req.method !== "POST") {
    return jsonResponse(405, { error: "Method not allowed" });
  }

  try {
    const payload = (await req.json()) as ChatPayload;
    const mode: ChatApiMode = payload.mode === "responses" ? "responses" : "conversation";
    const trimmedMessage = payload.content?.trim() ?? "";
    const trimmedImageDataUrl = payload.imageDataUrl?.trim();

    if (!trimmedMessage && !trimmedImageDataUrl) {
      return jsonResponse(400, { error: "Message or image is required." });
    }

    if (trimmedMessage.length > MAX_MESSAGE_LENGTH) {
      return jsonResponse(400, {
        error: `Message is too long. Keep it under ${MAX_MESSAGE_LENGTH} characters.`,
      });
    }

    if (trimmedImageDataUrl && !trimmedImageDataUrl.startsWith("data:image/")) {
      return jsonResponse(400, { error: "Attached image format is invalid." });
    }

    const client = getClient();
    const contextId = await getOrCreateContextId(client, payload.conversationId, mode);
    const requestBody = buildRequestBody(payload, contextId, mode);

    if (payload.stream === true) {
      return new Response(
        createChatStream({
          client,
          requestBody,
          contextId,
          mode,
          abortSignal: req.signal,
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
          },
        },
      );
    }

    const response = await client.responses.create(requestBody);
    const assistantText = extractAssistantText(response as unknown as AssistantResponse);
    if (!assistantText) {
      throw new Error("Response API returned an empty message.");
    }

    const nextContextId =
      mode === "conversation" ? contextId ?? response.id : response.id ?? contextId;

    return jsonResponse(200, {
      conversationId: nextContextId,
      assistantText,
    });
  } catch (error) {
    return jsonResponse(500, {
      error: error instanceof Error ? error.message : "Unable to send message right now.",
    });
  }
};
