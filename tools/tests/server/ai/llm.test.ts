import { describe, it, expect } from 'vitest'
import {
  parseJsonResponse,
  LlmResponseError,
  createWorkerLlm,
  extractToken,
  MODEL,
  MAX_COMPLETION_TOKENS,
  TEMPERATURE,
  stripThinkTags,
  type AiBinding,
  type AiRunInput,
} from '../../../src/server/ai/llm'

describe('parseJsonResponse', () => {
  it('解析纯 JSON 对象', () => {
    expect(parseJsonResponse('{"a":1}')).toEqual({ a: 1 })
  })

  it('解析纯 JSON 数组', () => {
    expect(parseJsonResponse('[1,2,3]')).toEqual([1, 2, 3])
  })

  it('解析 code fence 包裹的 JSON', () => {
    const text = '好的，结果是：\n```json\n{"answer":"hi","picks":[]}\n```'
    expect(parseJsonResponse(text)).toEqual({ answer: 'hi', picks: [] })
  })

  it('解析无语言标记的 code fence', () => {
    const text = '```\n{"x":1}\n```'
    expect(parseJsonResponse(text)).toEqual({ x: 1 })
  })

  it('解析前后有说明文字的 JSON', () => {
    const text = '这是推荐：{"a":1} 希望你喜欢'
    expect(parseJsonResponse(text)).toEqual({ a: 1 })
  })

  it('无法解析时抛 LlmResponseError', () => {
    expect(() => parseJsonResponse('这不是 JSON')).toThrow(LlmResponseError)
  })

  it('LlmResponseError 保留原始文本', () => {
    try {
      parseJsonResponse('乱七八糟')
    } catch (e) {
      expect(e).toBeInstanceOf(LlmResponseError)
      expect((e as LlmResponseError).raw).toBe('乱七八糟')
    }
  })
})

describe('createWorkerLlm', () => {
  // Workers AI binding 的最小 mock
  function mockAi(returns: unknown): AiBinding {
    return {
      async run() {
        return returns as { response?: string; result?: { response?: string } }
      },
    }
  }

  it('response 为字符串时直接返回', async () => {
    const llm = createWorkerLlm(mockAi({ response: '{"answer":"hi"}' }))
    const out = await llm.run({ system: 's', user: 'u' })
    expect(out.text).toBe('{"answer":"hi"}')
    expect(parseJsonResponse(out.text)).toEqual({ answer: 'hi' })
  })

  it('response 为对象（部分模型把合法 JSON 输出解析成对象）时序列化为字符串', async () => {
    // qwen3-30b 等模型当输出是合法 JSON 时，env.AI.run 返回的 response 字段是对象而非字符串。
    // 若不处理，parseJsonResponse(text) 会因 text.trim is not a function 抛 TypeError（生产 500 根因）。
    const llm = createWorkerLlm(mockAi({ response: { answer: 'hi', picks: [] } }))
    const out = await llm.run({ system: 's', user: 'u' })
    expect(typeof out.text).toBe('string')
    expect(parseJsonResponse(out.text)).toEqual({ answer: 'hi', picks: [] })
  })

  it('response 缺失但 result.response 为字符串时返回', async () => {
    const llm = createWorkerLlm(mockAi({ result: { response: '{"a":1}' } }))
    const out = await llm.run({ system: 's', user: 'u' })
    expect(out.text).toBe('{"a":1}')
  })

  it('response 为对象且无 choices 时仍可序列化', async () => {
    const llm = createWorkerLlm(mockAi({ response: { ok: true } }))
    const out = await llm.run({ system: 's', user: 'u' })
    expect(parseJsonResponse(out.text)).toEqual({ ok: true })
  })

  it('OpenAI choices 格式提取 message.content 并兼容 result.choices', async () => {
    const llm1 = createWorkerLlm(mockAi({ choices: [{ message: { content: '{"answer":"hi","picks":[]}' } }] }))
    const out1 = await llm1.run({ system: 's', user: 'u' })
    expect(out1.text).toBe('{"answer":"hi","picks":[]}')

    const llm2 = createWorkerLlm(mockAi({ result: { choices: [{ message: { content: '{"a":1}' } }] } }))
    const out2 = await llm2.run({ system: 's', user: 'u' })
    expect(out2.text).toBe('{"a":1}')
  })

  it('choices[].message.content 为 null 时返回空串而不序列化外层对象', async () => {
    const llm = createWorkerLlm(
      mockAi({ id: 'x', choices: [{ message: { content: null, reasoning_content: 'thinking' } }] }),
    )
    const out = await llm.run({ system: 's', user: 'u' })
    expect(out.text).toBe('')
  })

  it('run 与 streamRun 传入预期模型与关闭 thinking 的推理参数', async () => {
    const calls: Array<{ model: string; input: AiRunInput }> = []
    const ai: AiBinding = {
      async run(model, input) {
        calls.push({ model, input })
        if (input.stream) {
          const enc = new TextEncoder()
          return new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'))
              c.close()
            },
          }) as never
        }
        return { choices: [{ message: { content: '{}' } }] }
      },
    }
    const llm = createWorkerLlm(ai)
    await llm.run({ system: 's', user: 'u' })
    const stream = await llm.streamRun!({ system: 's', user: 'u' })
    const reader = stream.getReader()
    while (!(await reader.read()).done) {
      // drain
    }

    expect(MODEL).toBe('@cf/qwen/qwen3.8-27b')
    expect(calls).toHaveLength(2)
    for (const call of calls) {
      expect(call.model).toBe(MODEL)
      expect(call.input.max_completion_tokens).toBe(MAX_COMPLETION_TOKENS)
      expect(call.input.temperature).toBe(TEMPERATURE)
      expect(call.input.chat_template_kwargs).toEqual({ enable_thinking: false })
    }
  })

  it('streamRun 解析 OpenAI SSE（含 reasoning_content 与无尾换行末行）', async () => {
    const enc = new TextEncoder()
    const ai: AiBinding = {
      async run() {
        return new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode('data: {"choices":[{"delta":{"reasoning_content":"想一下"}}]}\n\n'))
            c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"推荐"}}]}\n\n'))
            // 最后一行故意不带末尾 \n
            c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"这家"}}]}'))
            c.close()
          },
        }) as never
      },
    }
    const stream = await createWorkerLlm(ai).streamRun!({ system: 's', user: 'u' })
    const reader = stream.getReader()
    const tokens: string[] = []
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      tokens.push(value)
    }
    expect(tokens.join('')).toBe('推荐这家')
  })

  it('streamRun 上游读流抛错时下游 reader.read() 拒绝', async () => {
    const ai: AiBinding = {
      async run() {
        return new ReadableStream<Uint8Array>({
          pull() {
            throw new Error('upstream boom')
          },
        }) as never
      },
    }
    const stream = await createWorkerLlm(ai).streamRun!({ system: 's', user: 'u' })
    const reader = stream.getReader()
    await expect(reader.read()).rejects.toThrow('upstream boom')
  })
})

describe('stripThinkTags', () => {
  it('剥离完整与未闭合的 <think> 标签', () => {
    expect(stripThinkTags('<think>推理</think>{"a":1}')).toBe('{"a":1}')
    expect(stripThinkTags('<think>截断')).toBe('')
  })
})

describe('createWorkerLlm trace', () => {
  it('ai.run 返回 usage 时 LlmOutput 携带 promptTokens', async () => {
    const ai: AiBinding = { async run() { return { response: '{"a":1}', usage: { prompt_tokens: 42 } } as never } }
    const out = await createWorkerLlm(ai).run({ system: 's', user: 'u' })
    expect(out.usage?.promptTokens).toBe(42)
  })
  it('无 usage 时 usage 为 undefined', async () => {
    const ai: AiBinding = { async run() { return { response: '{}' } } }
    const out = await createWorkerLlm(ai).run({ system: 's', user: 'u' })
    expect(out.usage).toBeUndefined()
  })
})

describe('extractToken', () => {
  it('binding 风格 { response } 提取 token', () => {
    expect(extractToken({ response: '你好' })).toBe('你好')
  })

  it('OpenAI/chat-completion 风格 choices[].delta.content 提取 token', () => {
    expect(extractToken({ choices: [{ delta: { content: '世界' } }] })).toBe('世界')
  })

  it('空 response 字符串返回空串（仍视为有效 token）', () => {
    expect(extractToken({ response: '' })).toBe('')
  })

  it('非对象 / 无已知字段返回 null', () => {
    expect(extractToken(null)).toBeNull()
    expect(extractToken('str')).toBeNull()
    expect(extractToken({ foo: 'bar' })).toBeNull()
    expect(extractToken({ choices: [] })).toBeNull()
  })
})
