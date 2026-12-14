import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { httpError } from "@clinicflow/tools/http";
import type { ToolResult } from "@clinicflow/tools/result";
import OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import { z } from "zod";

export type Provider = "openai" | "anthropic";

export type ModelConfig = {
  provider: Provider;
  model: string;
  apiKey: string;
  timeoutMs?: number; // 30 seconds unless set
  baseUrl?: string; // only tests set this
  onCall?: (call: ModelCall) => void;
};

/** What one call used. A retry is a second call, so it is reported too. */
export type ModelCall = { model: string; inputTokens: number; outputTokens: number; ms: number };

export type Question<T> = {
  instructions: string;
  input: string; // text from outside, kept apart from our instructions
  schema: z.ZodType<T>;
};

type Answer = { text: string; end: "complete" | "cut_off" | "refused"; inputTokens: number; outputTokens: number };
export type Model = { answer(question: Question<unknown>): Promise<ToolResult<Answer>> };

const MAX_OUTPUT_TOKENS = 8_000; // includes the model's thinking, which is why it is far above the answer's size
const EFFORT = "low"; // these are short, simple tasks

// OpenAI does not accept "one of two shapes" at the top level, so every answer sits in an object.
// Both providers get the same shape, to keep the comparison between them fair.
const envelope = (schema: z.ZodType) => z.object({ answer: schema });

/**
 * Connects to one provider. Retries are switched off in both SDKs, because the run does its own:
 * two layers of retries would multiply, and each wait would be longer than the timeout says.
 * The address is always set here. Otherwise the SDKs read it from the shell, and notes could go somewhere else.
 */
export function createModel(config: ModelConfig): Model {
  const send = config.provider === "openai" ? openai(config) : anthropic(config);
  return {
    async answer(question) {
      const started = performance.now();
      try {
        const answer = await send(question);
        const { inputTokens, outputTokens } = answer;
        config.onCall?.({
          model: config.model,
          inputTokens,
          outputTokens,
          ms: Math.round(performance.now() - started),
        });
        return { ok: true, data: answer };
      } catch (error) {
        // Only the status is kept: the provider's message can repeat parts of the note.
        if (error instanceof Anthropic.APIError || error instanceof OpenAI.APIError) {
          return httpError("MODEL", error.status ?? null);
        }
        throw error;
      }
    },
  };
}

type Send = (question: Question<unknown>) => Promise<Answer>;

function anthropic({ model, apiKey, baseUrl = "https://api.anthropic.com", timeoutMs = 30_000 }: ModelConfig): Send {
  const client = new Anthropic({ apiKey, baseURL: baseUrl, timeout: timeoutMs, maxRetries: 0 });
  return async ({ instructions, input, schema }) => {
    const message = await client.messages.create({
      model,
      max_tokens: MAX_OUTPUT_TOKENS,
      system: instructions,
      messages: [{ role: "user", content: input }],
      output_config: { effort: EFFORT, format: zodOutputFormat(envelope(schema)) },
    });
    return {
      // The answer can come after "thinking" blocks, so pick blocks by type and not by position.
      text: message.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
      end:
        message.stop_reason === "refusal" ? "refused" : message.stop_reason === "max_tokens" ? "cut_off" : "complete",
      inputTokens: message.usage.input_tokens,
      outputTokens: message.usage.output_tokens,
    };
  };
}

function openai({ model, apiKey, baseUrl = "https://api.openai.com/v1", timeoutMs = 30_000 }: ModelConfig): Send {
  const client = new OpenAI({ apiKey, baseURL: baseUrl, timeout: timeoutMs, maxRetries: 0 });
  return async ({ instructions, input, schema }) => {
    const response = await client.responses.create({
      model,
      max_output_tokens: MAX_OUTPUT_TOKENS,
      instructions,
      input,
      reasoning: { effort: EFFORT },
      text: { format: zodTextFormat(envelope(schema), "answer") },
      store: false, // the default is to keep answers for at least 30 days
    });
    const refused =
      response.incomplete_details?.reason === "content_filter" ||
      response.output.some((item) => item.type === "message" && item.content.some((c) => c.type === "refusal"));
    return {
      text: response.output_text,
      end: refused ? "refused" : response.status === "incomplete" ? "cut_off" : "complete",
      inputTokens: response.usage?.input_tokens ?? 0,
      outputTokens: response.usage?.output_tokens ?? 0,
    };
  };
}

/** Asks for an answer that fits the schema. A bad answer gets one more try that says what was wrong with it. */
export async function ask<T>(model: Model, question: Question<T>): Promise<ToolResult<T>> {
  let problems: string[] = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const instructions = problems.length
      ? `${question.instructions}\n\nYour last answer was rejected. Fix these problems:\n- ${problems.join("\n- ")}`
      : question.instructions;
    const answer = await model.answer({ ...question, instructions });
    if (!answer.ok) return answer;
    if (answer.data.end === "refused") {
      return { ok: false, error: { code: "MODEL_REFUSED", retryable: false, message: "The model refused to answer" } };
    }
    const checked = envelope(question.schema).safeParse(answer.data.end === "complete" ? parse(answer.data.text) : null);
    if (checked.success) return { ok: true, data: checked.data.answer as T };
    problems = checked.error.issues.map((issue) => `${issue.path.join(".") || "answer"}: ${issue.message}`);
  }
  return {
    ok: false,
    error: { code: "SCHEMA_INVALID", retryable: false, message: "The model gave an unusable answer twice" },
  };
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null; // fails the schema, like any other unusable answer
  }
}
