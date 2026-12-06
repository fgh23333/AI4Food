// LLM 调用封装。抽象出 LlmClient 接口，便于测试注入 mock；
// Worker 实现用 env.AI.run + AI Gateway（缓存与限流）。

// 主力模型：通义千问 Qwen3.8-27B（原 qwen3-30b-a3b-fp8 已于 2026-11-20 下线，5028）。
// 免费层可用（paid: false），262K 上下文，中文菜系理解准确；显式关闭 thinking 以降低首字延迟与成本。
export const MODEL = '@cf/qwen/qwen3.8-27b'
export const GATEWAY_ID = 'default'
export const MAX_COMPLETION_TOKENS = 1536
export const TEMPERATURE = 0.3

export interface LlmInput {
  system: string
  user: string
}

export interface LlmOutput {
  text: string
  model: string
  usage?: { promptTokens?: number; completionTokens?: number }
}

// LLM 客户端抽象。测试用 mock 实现，Worker 用 createWorkerLlm。
export interface LlmClient {
  run(input: LlmInput): Promise<LlmOutput>
  // 可选流式实现：返回 token 文本流（已剥离 SSE/JSON 包装）。本地 Node 模式无此能力。
  streamRun?(input: LlmInput): Promise<ReadableStream<string>>
}

export interface AiRunInput {
  messages: { role: string; content: string }[]
  stream?: boolean
  max_completion_tokens?: number
  temperature?: number
  chat_template_kwargs?: { enable_thinking?: boolean; clear_thinking?: boolean }
}

// Worker AI binding 的最小类型（避免直接依赖全局 Ai 类型，便于 Node 侧引用）。
// 兼容旧版 { response } 与 OpenAI chat-completion 风格 { choices:[{message:{content}}] }。
export interface AiBinding {
  run(
    model: string,
    input: AiRunInput,
    options?: { gateway?: { id: string; skipCache?: boolean; cacheTtl?: number } },
  ): Promise<{
    response?: unknown
    choices?: unknown[]
    result?: { response?: unknown; choices?: unknown[] }
    usage?: { prompt_tokens?: number; completion_tokens?: number }
  }>
}

// 剥离推理模型可能附带的 <think>...</think>（含未闭合尾部截断）。
export function stripThinkTags(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>\s*/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
}

// 把 AI binding 返回的 response 归一化为字符串。
// 兼容两种风格：旧版 { response } 与 chat-completion 的 { choices:[{message:{content}}] }。
function normalizeResponse(value: unknown): string {
  if (typeof value === 'string') return stripThinkTags(value)
  if (value !== null && typeof value === 'object') {
    const o = value as Record<string, unknown>
    if (typeof o.response === 'string') return stripThinkTags(o.response)
    if (Array.isArray(o.choices)) {
      const first = o.choices[0]
      if (first !== null && typeof first === 'object') {
        const msg = (first as Record<string, unknown>).message
        if (msg !== null && typeof msg === 'object') {
          const content = (msg as Record<string, unknown>).content
          if (typeof content === 'string') return stripThinkTags(content)
        }
      }
      // OpenAI 格式下 content 为 null（如推理耗尽 token）必须返回空串，避免把外层包装序列化为 JSON。
      return ''
    }
    return JSON.stringify(value)
  }
  return ''
}

// Worker 实现：env.AI.run 经 AI Gateway。
export function createWorkerLlm(ai: AiBinding, gatewayId = GATEWAY_ID): LlmClient {
  return {
    async run(input) {
      const resp = await ai.run(
        MODEL,
        {
          messages: [
            { role: 'system', content: input.system },
            { role: 'user', content: input.user },
          ],
          max_completion_tokens: MAX_COMPLETION_TOKENS,
          temperature: TEMPERATURE,
          chat_template_kwargs: { enable_thinking: false },
        },
        { gateway: { id: gatewayId, skipCache: true } },
      )
      // Workers AI 文本生成返回 { response }、{ choices } 或 { result: { response | choices } }。
      const raw = resp.response ?? resp.result?.response ?? resp.result ?? resp
      const text = normalizeResponse(raw)
      const usage = resp.usage
        ? { promptTokens: resp.usage.prompt_tokens, completionTokens: resp.usage.completion_tokens }
        : undefined
      return { text, model: MODEL, usage }
    },

    // 流式：stream:true 时 ai.run 返回 ReadableStream<Uint8Array>（SSE/NDJSON 字节）。
    // 这里把它转成已剥离包装的 token 文本流（每个 enqueue 是一个 token 字符串）。
    async streamRun(input) {
      const resp = await ai.run(
        MODEL,
        {
          messages: [
            { role: 'system', content: input.system },
            { role: 'user', content: input.user },
          ],
          stream: true,
          max_completion_tokens: MAX_COMPLETION_TOKENS,
          temperature: TEMPERATURE,
          chat_template_kwargs: { enable_thinking: false },
        },
        { gateway: { id: gatewayId, skipCache: true } },
      )
      const rawStream = resp as unknown as ReadableStream<Uint8Array>
      const decoder = new TextDecoder()
      const reader = rawStream.getReader()
      return new ReadableStream<string>({
        async start(controller) {
          let buffer = ''
          try {
            while (true) {
              const { done, value } = await reader.read()
              if (done) break
              buffer += decoder.decode(value, { stream: true })
              // 按 SSE 行边界切；兼容 data: 前缀（SSE）与无前缀（NDJSON）两种风格
              const lines = buffer.split('\n')
              buffer = lines.pop() ?? ''
              for (const line of lines) {
                const token = tokenFromLine(line)
                if (token !== null) controller.enqueue(token)
              }
            }
            // flush decoder 尾字节及未带换行符的最后一行
            buffer += decoder.decode()
            for (const line of buffer.split('\n')) {
              const token = tokenFromLine(line)
              if (token !== null) controller.enqueue(token)
            }
            controller.close()
          } catch (err) {
            controller.error(err)
          } finally {
            reader.releaseLock()
          }
        },
        cancel() {
          return reader.cancel()
        },
      })
    },
  }
}

// 从单行（SSE data: 行 或 NDJSON 行）提取 token 文本。非数据行/解析失败返回 null。
function tokenFromLine(line: string): string | null {
  let data = line.trim()
  if (!data || data.startsWith('event:')) return null
  if (data.startsWith('data:')) data = data.slice(5).trim()
  if (!data || data === '[DONE]') return null
  try {
    return extractToken(JSON.parse(data))
  } catch {
    return null
  }
}

// 从单个 stream chunk（已 JSON.parse 的对象）提取 token 文本。
// 兼容 binding { response } 与 OpenAI/chat-completion { choices[].delta.content } 两种风格。
export function extractToken(obj: unknown): string | null {
  if (typeof obj !== 'object' || obj === null) return null
  const o = obj as Record<string, unknown>
  if (typeof o.response === 'string') return o.response
  const choices = o.choices
  if (Array.isArray(choices) && choices[0] !== null && typeof choices[0] === 'object') {
    const delta = (choices[0] as Record<string, unknown>).delta
    if (delta !== null && typeof delta === 'object') {
      const content = (delta as Record<string, unknown>).content
      if (typeof content === 'string') return content
    }
  }
  return null
}

// LLM 响应不是合法 JSON 时抛出。
export class LlmResponseError extends Error {
  constructor(message: string, readonly raw: string) {
    super(message)
    this.name = 'LlmResponseError'
  }
}

// 从 LLM 文本输出中提取 JSON。
// 兼容：纯 JSON、markdown code fence（```json ... ```）、前后有说明文字。
export function parseJsonResponse(text: string): unknown {
  const trimmed = text.trim()
  // 1. 直接尝试整体解析
  try {
    return JSON.parse(trimmed)
  } catch {
    // 继续
  }
  // 2. 提取 code fence 里的内容
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence && fence[1]) {
    try {
      return JSON.parse(fence[1].trim())
    } catch {
      // 继续
    }
  }
  // 3. 提取第一个 { 到最后一个 }（或 [ 到 ]）
  const objStart = trimmed.indexOf('{')
  const objEnd = trimmed.lastIndexOf('}')
  if (objStart !== -1 && objEnd !== -1 && objEnd > objStart) {
    try {
      return JSON.parse(trimmed.slice(objStart, objEnd + 1))
    } catch {
      // 继续
    }
  }
  const arrStart = trimmed.indexOf('[')
  const arrEnd = trimmed.lastIndexOf(']')
  if (arrStart !== -1 && arrEnd !== -1 && arrEnd > arrStart) {
    try {
      return JSON.parse(trimmed.slice(arrStart, arrEnd + 1))
    } catch {
      // 继续
    }
  }
  throw new LlmResponseError('LLM 响应无法解析为 JSON', text)
}
