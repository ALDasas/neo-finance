/**
 * Provider-independent LLM interface. Run this server-side only (Supabase Edge Function / API route):
 * API keys must never ship in the mobile bundle.
 */
export interface IntentRequest {
  text: string;
  now: string;
  lang: 'ar' | 'en';
  accounts: { name: string; kind: string; currency: string }[];
}

export interface LlmProvider {
  readonly name: string;
  /** Returns UNTRUSTED JSON; callers must pass it through parseIntent. */
  extractIntent(req: IntentRequest): Promise<unknown>;
}

export class ProviderNotConfigured extends Error {
  constructor(message = 'No LLM provider configured (set LLM_BASE_URL, LLM_API_KEY, LLM_MODEL on the server).') {
    super(message);
    this.name = 'ProviderNotConfigured';
  }
}

export const INTENT_SYSTEM_PROMPT = `You extract structured financial intent from a user message in Egyptian Arabic, Arabic or English.
You NEVER compute balances and NEVER confirm that anything was saved. Output ONE JSON object only.

Schemas:
{"kind":"record","txType":"income"|"expense"|"transfer","amount":"<digits only, e.g. 120 or 120.50>","currency":"EGP"|null,"account":<name from the provided accounts or null>,"toAccount":<name or null, transfers only>,"category":<short snake_case or null>,"description":"<user's words>","occurredAt":<ISO-8601 or null>}
{"kind":"reverse_last"}   // user wants to undo/delete the last entry
{"kind":"query","topic":"balance"|"spending"|"other","text":"<question>"}
{"kind":"other","text":"<message>"}

Rules:
- Withdrawing cash from a bank or wallet is a transfer, not an expense. Moving money between the user's own accounts is a transfer.
- Never invent an amount, account or date. If something is missing, use null; the app will ask the user.
- "account" must be one of the provided account names or null.`;

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

/** Works with any OpenAI-compatible /chat/completions endpoint. Not exercised against a live API in this repo's tests. */
export class OpenAICompatibleProvider implements LlmProvider {
  readonly name = 'openai-compatible';
  private baseUrl: string;
  private apiKey: string;
  private model: string;
  private fetchImpl: FetchLike;

  constructor(cfg: { baseUrl: string; apiKey: string; model: string; fetchImpl?: FetchLike }) {
    if (!cfg.baseUrl || !cfg.apiKey || !cfg.model) throw new ProviderNotConfigured();
    this.baseUrl = cfg.baseUrl.replace(/\/$/, '');
    this.apiKey = cfg.apiKey;
    this.model = cfg.model;
    this.fetchImpl = cfg.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  }

  async extractIntent(req: IntentRequest): Promise<unknown> {
    const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({
        model: this.model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: INTENT_SYSTEM_PROMPT },
          { role: 'user', content: JSON.stringify({ message: req.text, now: req.now, accounts: req.accounts }) },
        ],
      }),
    });
    if (!res.ok) throw new Error(`LLM request failed with status ${res.status}`);
    const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const content = body.choices?.[0]?.message?.content;
    if (!content) throw new Error('LLM returned no content');
    return JSON.parse(content);
  }
}
