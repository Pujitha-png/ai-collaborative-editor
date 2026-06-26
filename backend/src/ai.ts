import OpenAI from "openai";
import type { IncomingMessage } from "http";
import { z } from "zod";

export const aiRequestSchema = z.object({
  documentContent: z.string(),
  cursorPosition: z.number().int().nonnegative(),
  precedingText: z.string(),
  followingText: z.string(),
  intent: z.string(),
  selectedText: z.string().nullable().optional(),
});

export type AiRequest = z.infer<typeof aiRequestSchema>;

const providerName = (process.env.LLM_PROVIDER || "openai").toLowerCase();
const apiKey = process.env.LLM_API_KEY || "";
const model = process.env.LLM_MODEL || "gpt-4o-mini";

export function buildPrompt(payload: AiRequest): string {
  const base = [
    "You are a transparent AI collaborator inside a rich-text editor.",
    "Follow the user intent exactly and output only the requested text.",
  ];

  if (payload.intent === "rewrite_selection") {
    return [
      ...base,
      "You are a professional editor.",
      `Selected text:\n"""${payload.selectedText || ""}"""`,
      "Rewrite this text to be clearer, more concise, and professional.",
      "Return only the rewritten text.",
    ].join("\n");
  }

  if (payload.intent === "summarise") {
    return [
      ...base,
      "You are a concise summarizer.",
      `Text before the cursor:\n"""${payload.precedingText}"""`,
      "Summarize the document content above the cursor in 1-3 sentences.",
      "Return only the summary text.",
    ].join("\n");
  }

  if (payload.intent === "expand") {
    return [
      ...base,
      "You are a writing assistant.",
      `Text before the cursor:\n"""${payload.precedingText}"""`,
      `Text after the cursor:\n"""${payload.followingText}"""`,
      "Expand the current idea naturally and do not repeat existing text.",
      "Return only the continuation.",
    ].join("\n");
  }

  if (payload.intent === "todo") {
    return [
      ...base,
      "Turn the user content into a short actionable todo list item.",
      `Context:\n"""${payload.precedingText}"""`,
      "Return only the todo text.",
    ].join("\n");
  }

  if (payload.intent === "translate") {
    return [
      ...base,
      "Translate the selected or preceding text into clear English.",
      `Selected text:\n"""${payload.selectedText || payload.precedingText}"""`,
      "Return only the translated text.",
    ].join("\n");
  }

  return [
    ...base,
    "Continue the user's sentence or paragraph naturally.",
    `Text before the cursor:\n"""${payload.precedingText}"""`,
    `Text after the cursor:\n"""${payload.followingText}"""`,
    "Do not repeat any existing text.",
    "Return only the continuation.",
  ].join("\n");
}

function mockCompletion(payload: AiRequest): string {
  switch (payload.intent) {
    case "rewrite_selection":
      return "initial statement";
    case "summarise":
      return "This passage summarizes the main idea with a concise conclusion.";
    case "expand":
      return "The next sentence deepens the idea with a practical, readable continuation.";
    case "todo":
      return "Draft the next action item and assign an owner.";
    case "translate":
      return payload.selectedText || payload.precedingText || "Translated text.";
    default:
      return " And this is the next sentence.";
  }
}

async function streamText(response: string, onChunk: (chunk: string) => void): Promise<void> {
  const pieces = response.match(/\s+|[^\s]+/g) || [response];
  for (const piece of pieces) {
    onChunk(piece);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export async function streamAiCompletion(payload: AiRequest, onChunk: (chunk: string) => void): Promise<void> {
  if (!apiKey || apiKey === "your_key_here" || providerName !== "openai") {
    await streamText(mockCompletion(payload), onChunk);
    return;
  }

  const client = new OpenAI({ apiKey });
  const prompt = buildPrompt(payload);
  const result = await client.chat.completions.create({
    model,
    messages: [
      { role: "system", content: "You are an editor assistant." },
      { role: "user", content: prompt },
    ],
    stream: true,
    temperature: 0.2,
  });

  for await (const part of result) {
    const chunk = part.choices[0]?.delta?.content;
    if (chunk) {
      onChunk(chunk);
    }
  }
}

export function deriveIntent(payload: AiRequest): string {
  return payload.intent || (payload.selectedText ? "rewrite_selection" : "continue_paragraph");
}
