import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_PROVIDER_RESPONSE_BYTES } from '@/agent-harness/provider';
import { testRegisteredAgentProviderConnection } from '@/agent-harness/provider-registry';
import { createOpenAICompatibleProvider } from '@/agent-harness/providers/openai-compatible';
import type { ModelStreamEvent } from '@/agent-harness/provider-stream';

const encoder = new TextEncoder();

afterEach(() => {
  vi.useRealTimers();
});

describe('OpenAI-compatible streaming adapter', () => {
  it('streams text and the final usage-only chunk through normalized events', async () => {
    const observed: ModelStreamEvent[] = [];
    let requestBody: Record<string, unknown> | undefined;
    const provider = createOpenAICompatibleProvider({
      provider: 'openai',
      model: 'gpt-5-mini',
      apiKey: 'sk-test',
      fetchImpl: vi.fn(async (_url, init) => {
        requestBody = JSON.parse(String(init?.body));
        return sseResponse([
          chunk({ role: 'assistant' }),
          chunk({ content: '你' }),
          chunk({ content: '好' }),
          chunk({}, 'stop'),
          {
            id: 'chat-1',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'gpt-5-mini',
            choices: [],
            usage: {
              prompt_tokens: 8,
              completion_tokens: 2,
              total_tokens: 10,
              prompt_tokens_details: { cached_tokens: 3, cache_write_tokens: 1 },
              completion_tokens_details: { reasoning_tokens: 1 },
            },
          },
          '[DONE]',
        ], [1, 2, 5, 3, 8]);
      }) as typeof fetch,
    });

    const result = await provider.generate({
      messages: [{ role: 'user', content: 'Say hello' }],
      tools: [],
      maxOutputTokens: 16,
      onStreamEvent: (event) => observed.push(event),
    });

    expect(result).toEqual({
      content: '你好',
      finishReason: 'stop',
      usage: {
        inputTokens: 8,
        outputTokens: 2,
        totalTokens: 10,
        cachedInputTokens: 3,
        cacheCreationInputTokens: 1,
        reasoningOutputTokens: 1,
      },
    });
    expect(observed.map((event) => event.type)).toEqual([
      'response_start',
      'text_delta',
      'text_delta',
      'usage',
      'response_end',
    ]);
    expect(requestBody).toMatchObject({
      stream: true,
      stream_options: { include_usage: true },
    });
  });

  it.each([
    ['non-object details', {
      prompt_tokens: 8, completion_tokens: 2, total_tokens: 10,
      prompt_tokens_details: 'invalid',
    }],
    ['fractional cached tokens', {
      prompt_tokens: 8, completion_tokens: 2, total_tokens: 10,
      prompt_tokens_details: { cached_tokens: 1.5 },
    }],
    ['cache subsets larger than prompt tokens', {
      prompt_tokens: 8, completion_tokens: 2, total_tokens: 10,
      prompt_tokens_details: { cached_tokens: 6, cache_write_tokens: 3 },
    }],
    ['reasoning larger than completion tokens', {
      prompt_tokens: 8, completion_tokens: 2, total_tokens: 10,
      completion_tokens_details: { reasoning_tokens: 3 },
    }],
  ])('rejects malformed %s usage', async (_name, usage) => {
    const provider = createOpenAICompatibleProvider({
      provider: 'openai',
      model: 'gpt-5-mini',
      apiKey: 'sk-test',
      fetchImpl: vi.fn(async () => sseResponse([
        chunk({ content: 'done' }),
        chunk({}, 'stop'),
        { ...usageChunk(), usage },
        '[DONE]',
      ])) as typeof fetch,
    });

    await expect(provider.generate({ messages: [], tools: [], maxOutputTokens: 8 }))
      .rejects.toMatchObject({ code: 'protocol_error' });
  });

  it('ignores empty data frames from compatible streaming gateways', async () => {
    const provider = createOpenAICompatibleProvider({
      provider: 'custom-openai-compatible',
      baseUrl: 'https://relay.example/v1',
      model: 'custom-model',
      apiKey: 'sk-test',
      hostPermissionCheck: async () => true,
      fetchImpl: vi.fn(async () => new Response([
        'data:\n\n',
        `data: ${JSON.stringify(chunk({ content: 'OK' }))}\n\n`,
        `data: ${JSON.stringify(chunk({}, 'stop'))}\n\n`,
        'data: [DONE]\n\n',
      ].join(''), { headers: { 'Content-Type': 'text/event-stream' } })) as typeof fetch,
    });

    await expect(provider.generate({
      messages: [{ role: 'user', content: 'Hello' }],
      tools: [],
      maxOutputTokens: 8,
    })).resolves.toMatchObject({ content: 'OK', finishReason: 'stop' });
  });

  it('assembles interleaved indexed tool-call deltas only after complete JSON', async () => {
    const observed: ModelStreamEvent[] = [];
    const provider = createOpenAICompatibleProvider({
      provider: 'openai',
      model: 'gpt-5-mini',
      apiKey: 'sk-test',
      fetchImpl: vi.fn(async () => sseResponse([
        chunk({
          tool_calls: [
            {
              index: 0,
              id: 'call-search',
              type: 'function',
              function: { name: 'search_stars', arguments: '{"query":"' },
            },
            {
              index: 1,
              type: 'function',
              function: { arguments: '{"page":' },
            },
          ],
        }),
        chunk({ tool_calls: [{ index: 1, id: 'call-tags' }] }),
        chunk({
          tool_calls: [
            { index: 1, function: { name: 'list_tags', arguments: '2}' } },
            { index: 0, function: { arguments: 'typescript"}' } },
          ],
        }),
        chunk({}, 'tool_calls'),
        '[DONE]',
      ])) as typeof fetch,
    });

    const result = await provider.generate({
      messages: [{ role: 'user', content: 'Inspect repositories' }],
      tools: [
        { name: 'search_stars', description: 'Search stars', risk: 'read' },
        { name: 'list_tags', description: 'List tags', risk: 'read' },
      ],
      maxOutputTokens: 64,
      onStreamEvent: (event) => observed.push(event),
    });

    expect(result).toEqual({
      finishReason: 'tool_calls',
      toolCalls: [
        { id: 'call-search', name: 'search_stars', arguments: { query: 'typescript' } },
        { id: 'call-tags', name: 'list_tags', arguments: { page: 2 } },
      ],
    });
    expect(observed.filter((event) => event.type === 'tool_call_end')).toHaveLength(2);
    expect(observed.at(-1)).toEqual({ type: 'response_end', finishReason: 'tool_calls' });
  });

  it.each([
    ['deepseek', 'responses', 'https://relay.example/v2', '', 'deepseek-v4-pro', 'api.deepseek.com'],
    ['custom-openai-compatible', 'chat-completions', 'https://API.DEEPSEEK.COM:443/v1', 'test-model', 'test-model', 'api.deepseek.com'],
    ['minimax-cn', 'responses', 'https://relay.example/v2', '', 'MiniMax-M4', 'api.minimax.cn'],
    ['minimax', null, null, 'MiniMax-M4-Highspeed', 'MiniMax-M4-Highspeed', 'api.minimax.io'],
    ['minimax-cn', null, null, 'MiniMax-M3.1-Flash', 'MiniMax-M3.1-Flash', 'api.minimax.cn'],
    ['minimax', null, null, 'MiniMax-M3', 'MiniMax-M3', 'api.minimax.io'],
  ] as const)('lets %s choose the probe tool and continues thinking after its result', async (
    provider, protocol, baseUrl, model, expectedModel, host,
  ) => {
    const requests: Record<string, unknown>[] = [];
    const result = await testRegisteredAgentProviderConnection({
      provider, protocol, baseUrl, model,
      apiKey: 'sk-test',
      fetchImpl: async (url, init) => {
        expect(String(url)).toBe(`https://${host}/v1/chat/completions`);
        expect(init?.redirect).toBe('error');
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer sk-test');
        requests.push(JSON.parse(String(init?.body)));
        return sseResponse(requests.length === 1 ? [
          chunk({ reasoning_content: 'step-' }),
          chunk({ reasoning_content: 'one' }),
          chunk({ tool_calls: [{
            index: 0, id: 'probe', type: 'function',
            function: { name: 'bgsm_connection_probe', arguments: '{"nonce":' },
          }] }),
          chunk({ tool_calls: [{ index: 0, function: { arguments: '"bgsm"}' } }] }),
          { ...chunk({}, 'tool_calls'), usage: usageChunk().usage },
          '[DONE]',
        ] : [
          chunk({ reasoning_content: 'step-two' }),
          chunk({ content: 'Ready' }),
          { ...chunk({ content: '' }, 'stop'), usage: usageChunk().usage },
          '[DONE]',
        ]);
      },
    });

    expect(result.capabilities.namedToolRoundTrip).toBe(true);
    expect(result.preview).toBe('Ready');
    expect(result.profileIdentityVersion).toBe(`${provider}-chat-completions:v1`);
    for (const request of requests) {
      expect(request.model).toBe(expectedModel);
      if (provider === 'minimax-cn' || provider === 'minimax') {
        expect(request.stream_options).toEqual({ include_usage: true });
        expect(request.max_completion_tokens).toBeGreaterThan(64);
        expect(request).not.toHaveProperty('max_tokens');
        if (model === 'MiniMax-M3') expect(request.reasoning_split).toBe(true);
      } else {
        expect(request).not.toHaveProperty('stream_options');
        expect(request).not.toHaveProperty('reasoning_split');
        expect(request.max_tokens).toBeGreaterThan(64);
      }
      expect(request).not.toHaveProperty('thinking');
      expect(request).not.toHaveProperty('reasoning_effort');
      expect(request.tool_choice).toBe('auto');
    }
    expect(requests[1].messages).toMatchObject([
      { role: 'user' },
      { role: 'assistant', reasoning_content: 'step-one', tool_calls: [{ id: 'probe' }] },
      { role: 'tool', tool_call_id: 'probe' },
    ]);
  });

  it('keeps MiniMax tool calls usable when adaptive thinking omits reasoning', async () => {
    const requests: Array<{ messages: unknown[] }> = [];
    const result = await testRegisteredAgentProviderConnection({
      provider: 'minimax-cn', model: 'MiniMax-M4', apiKey: 'synthetic-key',
      fetchImpl: async (_url, init) => {
        requests.push(JSON.parse(String(init?.body)));
        return sseResponse(requests.length === 1 ? [
          chunk({ role: 'assistant', content: '', tool_calls: [{
            index: 0, id: 'probe', type: 'function',
            function: { name: 'bgsm_connection_probe', arguments: '{"nonce":"bgsm"}' },
          }] }, 'tool_calls'),
          usageChunk(), '[DONE]',
        ] : [
          { ...chunk({ role: 'assistant', content: 'Done' }, 'stop'), usage: usageChunk().usage },
          '[DONE]',
        ]);
      },
    });
    expect(result.preview).toBe('Done');
    expect(requests[1].messages[1]).toMatchObject({
      role: 'assistant', content: '', tool_calls: [{ id: 'probe' }],
    });
    expect(requests[1].messages[1]).not.toHaveProperty('reasoning_content');
  });

  it('rejects a MiniMax error status even when the event contains a complete answer', async () => {
    const provider = createOpenAICompatibleProvider({
      provider: 'minimax', model: 'MiniMax-M4', apiKey: 'synthetic-key',
      hostPermissionCheck: async () => true,
      fetchImpl: async () => sseResponse([
        { ...chunk({ content: 'partial' }, 'stop'), base_resp: { status_code: 1004 } },
        '[DONE]',
      ]),
    });
    await expect(provider.generate({ messages: [], tools: [], maxOutputTokens: 256 }))
      .rejects.toMatchObject({ code: 'protocol_error' });
  });

  it('keeps reasoning out of the tool result and reports progress without exposing text', async () => {
    const observed: ModelStreamEvent[] = [];
    const provider = createOpenAICompatibleProvider({
      provider: 'custom-openai-compatible',
      baseUrl: 'https://api.deepseek.com',
      model: 'test-model',
      apiKey: 'sk-test',
      hostPermissionCheck: async () => true,
      fetchImpl: async () => sseResponse([
        chunk({ reasoning_content: 'private' }),
        chunk({ tool_calls: [{
          index: 0, id: 'tags', type: 'function', function: { name: 'list_tags', arguments: '{}' },
        }] }),
        { ...chunk({ content: '' }, 'tool_calls'), usage: usageChunk().usage },
        '[DONE]',
      ]),
    });
    const request = provider.prepare({
      messages: [{ role: 'user', content: 'List tags' }],
      tools: [{ name: 'list_tags', description: 'List tags', risk: 'read' }],
      toolChoice: 'required',
      onStreamEvent: (event) => observed.push(event),
      maxOutputTokens: 256,
    });
    const requestBody = JSON.parse(request.serializedRequestBody);
    expect(requestBody).not.toHaveProperty('thinking');
    expect(requestBody).toMatchObject({ max_tokens: 256, tool_choice: 'auto' });
    await expect(request.execute()).resolves.toEqual({
      toolCalls: [{ id: 'tags', name: 'list_tags', arguments: {} }],
      finishReason: 'tool_calls',
      usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 },
    });
    expect(observed).toContainEqual({ type: 'reasoning_progress' });
    expect(JSON.stringify(observed)).not.toContain('private');
  });

  it('keeps restored DeepSeek tool results in context without replaying incomplete calls', () => {
    const provider = createOpenAICompatibleProvider({
      provider: 'custom-openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'test-model',
      apiKey: 'sk-test',
    });
    const request = provider.prepare({
      messages: [
        { role: 'system', content: 'Use available tools.' },
        { role: 'user', content: 'List tags' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'tags', name: 'list_tags', arguments: {} }] },
        { role: 'tool', toolName: 'list_tags', toolCallId: 'tags', content: '{"ok":true,"data":["sample"]}' },
        { role: 'assistant', content: 'One tag.' },
        { role: 'user', content: 'Which one?' },
      ],
      tools: [{ name: 'list_tags', description: 'List tags', risk: 'read' }],
      maxOutputTokens: 256,
    });
    const { messages } = JSON.parse(request.serializedRequestBody);
    expect(messages[0]).toEqual({ role: 'system', content: 'Use available tools.' });
    expect(messages.at(-1)).toEqual({ role: 'user', content: 'Which one?' });
    expect(messages.slice(1, -1).every((message: { role: string }) => message.role === 'user')).toBe(true);
    expect(request.serializedRequestBody).toContain('sample');
    expect(request.serializedRequestBody).toContain('One tag.');
    expect(request.serializedRequestBody).not.toContain('reasoning_content');
    expect(request.inspection.serializedHistoryBytes).toBe(encoder.encode(JSON.stringify(messages)).length);
  });

  it('keeps other custom-compatible requests free of vendor options', async () => {
    let requestBody: Record<string, unknown> | undefined;
    const provider = createOpenAICompatibleProvider({
      provider: 'custom-openai-compatible',
      baseUrl: 'https://relay.example.com/v1',
      model: 'custom-model',
      apiKey: 'sk-test',
      hostPermissionCheck: async () => true,
      fetchImpl: vi.fn(async (_url, init) => {
        requestBody = JSON.parse(String(init?.body));
        return sseResponse([chunk({ content: 'OK' }), chunk({}, 'stop'), '[DONE]']);
      }) as typeof fetch,
    });

    await expect(provider.generate({ messages: [], tools: [], maxOutputTokens: 8 }))
      .resolves.toMatchObject({ content: 'OK', finishReason: 'stop' });
    expect(requestBody?.stream).toBe(true);
    expect(requestBody).not.toHaveProperty('stream_options');
    expect(requestBody).not.toHaveProperty('thinking');
  });

  it.each([
    ['missing provider terminal', [chunk({ content: 'partial' }), chunk({}, 'stop')]],
    ['missing finish reason', [chunk({ content: 'partial' }), '[DONE]']],
    ['refusal', [chunk({ refusal: 'sensitive refusal detail' }), chunk({}, 'stop'), '[DONE]']],
    ['length', [chunk({ content: 'partial' }), chunk({}, 'length'), '[DONE]']],
    ['content filter', [chunk({ content: 'partial' }), chunk({}, 'content_filter'), '[DONE]']],
    ['unexpected role', [chunk({ role: 'user', content: 'wrong role' }), chunk({}, 'stop'), '[DONE]']],
    ['choice after finish', [
      chunk({ content: 'complete' }),
      chunk({}, 'stop'),
      chunk({ content: 'late data' }),
      '[DONE]',
    ]],
    ['usage before finish', [
      usageChunk(),
      chunk({ content: 'complete' }),
      chunk({}, 'stop'),
      '[DONE]',
    ]],
    ['usage mixed with choices', [
      { ...chunk({ content: 'complete' }), usage: usageChunk().usage },
      chunk({}, 'stop'),
      '[DONE]',
    ]],
    ['usage mixed with new terminal content', [
      { ...chunk({ content: 'complete' }, 'stop'), usage: usageChunk().usage },
      '[DONE]',
    ]],
    ['duplicate usage after terminal usage', [
      chunk({ content: 'complete' }),
      { ...chunk({}, 'stop'), usage: usageChunk().usage },
      usageChunk(),
      '[DONE]',
    ]],
    ['inconsistent terminal usage', [
      chunk({ content: 'complete' }),
      { ...chunk({}, 'stop'), usage: { ...usageChunk().usage, total_tokens: 99 } },
      '[DONE]',
    ]],
  ])('fails closed for %s', async (_name, events) => {
    const observed: ModelStreamEvent[] = [];
    const provider = createOpenAICompatibleProvider({
      provider: 'openai',
      model: 'gpt-5-mini',
      apiKey: 'sk-test',
      fetchImpl: vi.fn(async () => sseResponse(events)) as typeof fetch,
    });

    const error = await provider.generate({
      messages: [],
      tools: [],
      maxOutputTokens: 8,
      onStreamEvent: (event) => observed.push(event),
    }).then(() => null, (reason: unknown) => reason as Error & { code?: string });

    expect(error?.code).toBe('protocol_error');
    expect(error?.message).not.toContain('sensitive refusal detail');
    expect(observed.at(-1)?.type).toBe('error');
  });

  it('keeps the request deadline active while an SSE body is stalled', async () => {
    vi.useFakeTimers();
    let cancelled = false;
    const provider = createOpenAICompatibleProvider({
      provider: 'openai',
      model: 'gpt-5-mini',
      apiKey: 'sk-test',
      requestTimeoutMs: 10,
      fetchImpl: vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
        cancel() { cancelled = true; },
      }), { headers: { 'Content-Type': 'text/event-stream' } })) as typeof fetch,
    });
    const pending = provider.generate({ messages: [], tools: [], maxOutputTokens: 8 });
    const assertion = expect(pending).rejects.toMatchObject({ code: 'timeout' });
    await vi.advanceTimersByTimeAsync(10);
    await assertion;
    expect(cancelled).toBe(true);
  });

  it('rejects an oversized declared SSE body before reading it', async () => {
    let cancelled = false;
    const provider = createOpenAICompatibleProvider({
      provider: 'openai',
      model: 'gpt-5-mini',
      apiKey: 'sk-test',
      fetchImpl: vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
        cancel() { cancelled = true; },
      }), {
        headers: {
          'Content-Type': 'text/event-stream',
          'Content-Length': String(MAX_PROVIDER_RESPONSE_BYTES + 1),
        },
      })) as typeof fetch,
    });

    await expect(provider.generate({ messages: [], tools: [], maxOutputTokens: 8 }))
      .rejects.toMatchObject({ code: 'provider_response_too_large' });
    expect(cancelled).toBe(true);
  });
});

function chunk(delta: Record<string, unknown>, finishReason: string | null = null) {
  return {
    id: 'chat-1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'gpt-5-mini',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    usage: null,
  };
}

function usageChunk() {
  return {
    id: 'chat-1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'gpt-5-mini',
    choices: [],
    usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
  };
}

function sseResponse(
  events: readonly unknown[],
  chunkPattern: readonly number[] = [],
): Response {
  const source = events.map((event) =>
    `data: ${event === '[DONE]' ? event : JSON.stringify(event)}\r\n\r\n`).join('');
  const bytes = encoder.encode(source);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let offset = 0;
      let patternIndex = 0;
      while (offset < bytes.byteLength) {
        const requested = chunkPattern[patternIndex % Math.max(chunkPattern.length, 1)] ?? bytes.byteLength;
        const size = Math.max(1, Math.min(requested, bytes.byteLength - offset));
        controller.enqueue(bytes.slice(offset, offset + size));
        offset += size;
        patternIndex += 1;
      }
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}
