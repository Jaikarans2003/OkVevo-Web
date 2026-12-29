export type OpenRouterUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  /** USD OpenRouter billed for this call. */
  cost?: number;
};

export type UsageScan = {
  id?: string;
  model?: string;
  usage?: OpenRouterUsage;
  /** The first word (also of the model's thinking) or tool call is there. */
  started?: boolean;
};

function absorbDataPayload(scan: UsageScan, payload: string): void {
  if (!payload || payload === '[DONE]') return;
  try {
    const obj = JSON.parse(payload) as {
      id?: unknown;
      model?: unknown;
      usage?: unknown;
      choices?: { delta?: Record<string, unknown> }[];
    };
    if (typeof obj.id === 'string' && obj.id) scan.id = obj.id;
    if (typeof obj.model === 'string' && obj.model) scan.model = obj.model;
    if (obj.usage && typeof obj.usage === 'object') {
      scan.usage = obj.usage as OpenRouterUsage;
    }
    const delta = scan.started ? undefined : obj.choices?.[0]?.delta;
    if (delta?.content || delta?.reasoning || delta?.tool_calls) scan.started = true;
  } catch {
    // keep-alive, truncated JSON, or mid-stream error line — ignore
  }
}

export function absorbSseLine(scan: UsageScan, line: string): void {
  const t = line.trim();
  if (!t || t.startsWith(':')) return;
  if (!t.startsWith('data:')) return;
  absorbDataPayload(scan, t.slice(5).trim());
}

/** A supplier's own error text without its name, address or links. Shape and reason stay: the app reads them. */
export function withoutSupplier(text: string): string {
  return text.replace(/(?:[\w.-]{1,64}@|https?:\/\/)?(?:[\w-]{1,63}\.){0,4}(?:openrouter|tavily)(?:\.(?:ai|com)[^\s"'\\]*)?/gi, 'OkVevo');
}

/** A reply as the customer gets it: without our supplier's name and what we pay. The model's words stay as they are. */
export function publicReply(json: string): string {
  try {
    const obj = JSON.parse(json);
    delete obj.provider;
    if (obj.error) obj.error = JSON.parse(withoutSupplier(JSON.stringify(obj.error)));
    if (obj.usage) for (const key of ['cost', 'cost_details', 'is_byok']) delete obj.usage[key];
    return JSON.stringify(obj);
  } catch {
    return json; // [DONE], or not JSON
  }
}

function publicSseLine(line: string): string {
  if (line.startsWith(':')) return withoutSupplier(line);
  return line.startsWith('data:') ? `data: ${publicReply(line.slice(5).trim())}` : line;
}

/** Reads the complete lines of a chunk and gives them back as the customer gets them. */
export function feedSseBytes(
  scan: UsageScan,
  carry: { text: string },
  chunk: Uint8Array,
  decoder: TextDecoder
): string {
  carry.text += decoder.decode(chunk, { stream: true });
  const lines = carry.text.split('\n');
  carry.text = lines.pop() ?? '';
  for (const line of lines) absorbSseLine(scan, line);
  return lines.map((line) => `${publicSseLine(line)}\n`).join('');
}

export function finishSse(scan: UsageScan, carry: { text: string }): string {
  if (carry.text.trim()) absorbSseLine(scan, carry.text);
  return publicSseLine(carry.text);
}

export function absorbJsonBody(scan: UsageScan, text: string): void {
  absorbDataPayload(scan, text);
}

export function tokenCounts(usage: OpenRouterUsage | undefined): {
  promptTokens: number;
  completionTokens: number;
} {
  const n = (v: unknown) => {
    const x = Number(v);
    return Number.isFinite(x) && x > 0 ? Math.floor(x) : 0;
  };
  return {
    promptTokens: n(usage?.prompt_tokens),
    completionTokens: n(usage?.completion_tokens),
  };
}
