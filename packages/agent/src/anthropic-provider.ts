import Anthropic from '@anthropic-ai/sdk';
import {
  ProviderError,
  type ChatTurn,
  type GenerateOptions,
  type LLMChat,
  type LLMProvider,
  type Tool,
  type ToolCallResult,
} from '@warden/core';

/**
 * The Anthropic-shaped LLM provider (WS-11, V1 default). Every AI call in Warden goes
 * through {@link LLMProvider}; this implementation talks to Claude via the Anthropic SDK.
 *
 * The SDK client is injected so unit tests can drive a fake — the real network is never
 * touched in tests. See {@link AnthropicLike}.
 */

/**
 * The minimal slice of the Anthropic SDK that {@link AnthropicProvider} depends on.
 * Tests provide a stub implementing this interface so no real API call is made.
 */
export interface AnthropicLike {
  messages: {
    create(args: Record<string, unknown>): Promise<unknown>;
  };
}

/** The Anthropic tool wire format: `{ name, description, input_schema }`. */
export interface AnthropicTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/** Maps a Warden {@link Tool} to the Anthropic tool wire format. */
export function mapToAnthropicTool(tool: Tool): AnthropicTool {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  };
}

interface ContentBlockLike {
  type?: string;
  id?: string;
  text?: string;
  name?: string;
  input?: unknown;
}

function contentBlocks(response: unknown): ContentBlockLike[] {
  const content = (response as { content?: unknown } | null | undefined)?.content;
  return Array.isArray(content) ? (content as ContentBlockLike[]) : [];
}

function extractText(response: unknown): string {
  return contentBlocks(response)
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('');
}

function extractToolCalls(response: unknown): { name: string; input: unknown }[] {
  return contentBlocks(response)
    .filter((block) => block.type === 'tool_use' && typeof block.name === 'string')
    .map((block) => ({ name: block.name as string, input: block.input }));
}

/** A cut-off or refused answer must not be read as a short one: "no findings" would be a lie. */
function assertComplete(response: unknown): void {
  const stop = (response as { stop_reason?: string } | null | undefined)?.stop_reason;
  if (stop === 'refusal') throw new ProviderError('Claude refused the request.');
  if (stop === 'max_tokens') throw new ProviderError('Claude ran out of output tokens.');
}

export interface AnthropicProviderDefaults {
  model: string;
}

export class AnthropicProvider implements LLMProvider {
  readonly name = 'anthropic';

  constructor(
    private readonly client: AnthropicLike,
    private readonly defaults: AnthropicProviderDefaults,
  ) {}

  async generateText(prompt: string, options?: GenerateOptions): Promise<string> {
    const response = await this.call(this.baseArgs(prompt, options));
    assertComplete(response);
    return extractText(response);
  }

  async generateWithTools(
    prompt: string,
    tools: Tool[],
    options?: GenerateOptions,
  ): Promise<ToolCallResult> {
    const response = await this.call({
      ...this.baseArgs(prompt, options),
      tools: tools.map(mapToAnthropicTool),
    });
    assertComplete(response);
    const text = extractText(response);
    return {
      text: text.length > 0 ? text : undefined,
      toolCalls: extractToolCalls(response),
      raw: response,
    };
  }

  startChat(tools: Tool[], options?: GenerateOptions): LLMChat {
    const messages: Record<string, unknown>[] = [];
    const { messages: _first, ...base } = this.baseArgs('', options);
    return {
      send: async (input) => {
        messages.push({
          role: 'user',
          content:
            typeof input === 'string'
              ? input
              : input.map((r) => ({
                  type: 'tool_result',
                  tool_use_id: r.id,
                  content: r.content,
                  ...(r.isError && { is_error: true }),
                })),
        });
        const response = (await this.call({
          ...base,
          tools: tools.map(mapToAnthropicTool),
          cache_control: { type: 'ephemeral' },
          messages,
        })) as { content?: unknown; stop_reason?: string; usage?: Record<string, number> };
        // Back exactly as received: thinking blocks are rejected if they are dropped or edited.
        messages.push({ role: 'assistant', content: response.content });

        const stops: Record<string, ChatTurn['stop']> = {
          tool_use: 'tools',
          max_tokens: 'truncated',
          refusal: 'refused',
        };
        return {
          text: extractText(response),
          toolCalls: contentBlocks(response)
            .filter((b) => b.type === 'tool_use' && typeof b.name === 'string')
            .map((b) => ({ id: b.id ?? '', name: b.name as string, input: b.input })),
          stop: stops[response.stop_reason ?? ''] ?? 'done',
          usage: {
            inputTokens:
              (response.usage?.input_tokens ?? 0) +
              (response.usage?.cache_creation_input_tokens ?? 0),
            outputTokens: response.usage?.output_tokens ?? 0,
          },
        };
      },
    };
  }

  private baseArgs(prompt: string, options?: GenerateOptions): Record<string, unknown> {
    const args: Record<string, unknown> = {
      model: options?.model ?? this.defaults.model,
      max_tokens: options?.maxTokens ?? 16000,
      messages: [{ role: 'user', content: prompt }],
    };
    // No `temperature`: current Claude models answer a request that sets one with a 400.
    if (options?.systemPrompt !== undefined) args.system = options.systemPrompt;
    return args;
  }

  private async call(args: Record<string, unknown>): Promise<unknown> {
    try {
      return await this.client.messages.create(args);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new ProviderError(`Anthropic request failed: ${message}`);
    }
  }
}

/**
 * A lazily-constructed real Anthropic client. Construction (which reads
 * `ANTHROPIC_API_KEY`) is deferred to the first request so building a provider never
 * throws and unit tests — which always inject a client — never hit this path.
 */
export function defaultAnthropicClient(): AnthropicLike {
  let client: Anthropic | undefined;
  return {
    messages: {
      async create(args: Record<string, unknown>): Promise<unknown> {
        client ??= new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
        return client.messages.create(args as never);
      },
    },
  };
}
