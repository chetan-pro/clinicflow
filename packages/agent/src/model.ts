import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { httpError } from "@clinicflow/tools/http";
import type { ToolResult } from "@clinicflow/tools/result";
import OpenAI from "openai";
import { zodResponsesFunction, zodTextFormat } from "openai/helpers/zod";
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
  tools?: Tool[];
};

/** Something the model can ask our code to do. It only writes the arguments; code checks them and does the work. */
export type Tool<Input = any> = {
  name: string;
  description: string;
  input: z.ZodType<Input>;
  run(input: Input): Promise<ToolResult<unknown>>;
};

type ToolCall = { id: string; name: string; input: unknown };

/** One earlier turn: what the model said, in its provider's own format, and what our tools answered. */
export type Exchange = { turn: unknown[]; results: { id: string; content: string; failed: boolean }[] };

export type Answer = {
  text: string;
  end: "complete" | "cut_off" | "refused";
  toolCalls: ToolCall[];
  turn: unknown[]; // must go back unchanged, because it can hold the model's encrypted thinking
  inputTokens: number;
  outputTokens: number;
};
export type Model = { answer(question: Question<unknown>, earlier?: Exchange[]): Promise<ToolResult<Answer>> };

const MAX_OUTPUT_TOKENS = 8_000; // includes the model's thinking, which is why it is far above the answer's size
const EFFORT = "low"; // these are short, simple tasks
const MAX_TOOL_CALLS = 8; // for one question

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
    async answer(question, earlier = []) {
      const started = performance.now();
      try {
        const answer = await send(question, earlier);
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

type Send = (question: Question<unknown>, earlier: Exchange[]) => Promise<Answer>;

function anthropic({ model, apiKey, baseUrl = "https://api.anthropic.com", timeoutMs = 30_000 }: ModelConfig): Send {
  const client = new Anthropic({ apiKey, baseURL: baseUrl, timeout: timeoutMs, maxRetries: 0 });
  return async ({ instructions, input, schema, tools }, earlier) => {
    const message = await client.messages.create({
      model,
      max_tokens: MAX_OUTPUT_TOKENS,
      system: instructions,
      messages: [
        { role: "user", content: input },
        ...earlier.flatMap(({ turn, results }): Anthropic.MessageParam[] => [
          { role: "assistant", content: turn as Anthropic.ContentBlockParam[] },
          {
            role: "user",
            content: results.map(({ id, content, failed }) => ({
              type: "tool_result",
              tool_use_id: id,
              content,
              is_error: failed,
            })),
          },
        ]),
      ],
      ...(tools && {
        tools: tools.map(({ name, description, input }) => ({
          name,
          description,
          input_schema: zodOutputFormat(input).schema as Anthropic.Tool.InputSchema,
          strict: true,
        })),
      }),
      output_config: { effort: EFFORT, format: zodOutputFormat(envelope(schema)) },
    });
    return {
      // The answer can come after "thinking" blocks, so pick blocks by type and not by position.
      text: message.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
      end:
        message.stop_reason === "refusal" ? "refused" : message.stop_reason === "max_tokens" ? "cut_off" : "complete",
      toolCalls: message.content.flatMap((b) => (b.type === "tool_use" ? [{ id: b.id, name: b.name, input: b.input }] : [])),
      turn: message.content,
      inputTokens: message.usage.input_tokens,
      outputTokens: message.usage.output_tokens,
    };
  };
}

function openai({ model, apiKey, baseUrl = "https://api.openai.com/v1", timeoutMs = 30_000 }: ModelConfig): Send {
  const client = new OpenAI({ apiKey, baseURL: baseUrl, timeout: timeoutMs, maxRetries: 0 });
  return async ({ instructions, input, schema, tools }, earlier) => {
    const response = await client.responses.create({
      model,
      max_output_tokens: MAX_OUTPUT_TOKENS,
      instructions,
      input: [
        { role: "user", content: input },
        ...earlier.flatMap(({ turn, results }): OpenAI.Responses.ResponseInputItem[] => [
          ...(turn as OpenAI.Responses.ResponseInputItem[]),
          ...results.map(({ id, content }) => ({
            type: "function_call_output" as const,
            call_id: id,
            output: content,
          })),
        ]),
      ],
      ...(tools && {
        tools: tools.map(({ name, description, input }) => zodResponsesFunction({ name, description, parameters: input })),
      }),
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
      toolCalls: response.output.flatMap((item) =>
        item.type === "function_call" ? [{ id: item.call_id, name: item.name, input: parse(item.arguments) }] : [],
      ),
      turn: response.output,
      inputTokens: response.usage?.input_tokens ?? 0,
      outputTokens: response.usage?.output_tokens ?? 0,
    };
  };
}

/**
 * Asks for an answer that fits the schema, and does the tool calls the model asks for on the way.
 * A bad answer gets one more try, from the start, that says what was wrong with it.
 */
export async function ask<T>(model: Model, question: Question<T>): Promise<ToolResult<T>> {
  let problems: string[] = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const instructions = problems.length
      ? `${question.instructions}\n\nYour last answer was rejected. Fix these problems:\n- ${problems.join("\n- ")}`
      : question.instructions;
    const answer = await answerWithTools(model, { ...question, instructions });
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

async function answerWithTools(model: Model, question: Question<unknown>): Promise<ToolResult<Answer>> {
  const earlier: Exchange[] = [];
  let calls = 0;
  while (true) {
    const answer = await model.answer(question, earlier);
    if (!answer.ok) return answer;
    const { end, toolCalls, turn } = answer.data;
    // A turn that was cut off or refused can hold half a tool call, so nothing from it is run.
    if (end !== "complete" || toolCalls.length === 0) return answer;

    calls += toolCalls.length;
    if (calls > MAX_TOOL_CALLS) {
      const message = `The model asked for more than ${MAX_TOOL_CALLS} tool calls`;
      return { ok: false, error: { code: "TOO_MANY_TOOL_CALLS", retryable: false, message } };
    }
    const results: Exchange["results"] = [];
    for (const call of toolCalls) {
      const result = await runTool(question.tools ?? [], call);
      // If a service is down the model can't help. The run waits and tries the whole step again.
      if (!result.ok && result.error.retryable) return result;
      const content = JSON.stringify(result.ok ? result.data : { error: result.error.message });
      results.push({ id: call.id, content, failed: !result.ok });
    }
    earlier.push({ turn, results });
  }
}

/** The model can only reach the tools on this list, with arguments that fit their schema. */
async function runTool(tools: Tool[], call: ToolCall): Promise<ToolResult<unknown>> {
  const refuse = (message: string): ToolResult<never> => ({
    ok: false,
    error: { code: "BAD_TOOL_CALL", retryable: false, message },
  });
  const tool = tools.find(({ name }) => name === call.name);
  if (!tool) return refuse("There is no such tool");
  const input = tool.input.safeParse(call.input);
  return input.success ? tool.run(input.data) : refuse(z.prettifyError(input.error));
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null; // fails the schema, like any other unusable answer
  }
}
