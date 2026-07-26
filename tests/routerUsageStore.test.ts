import { describe, expect, it } from "vitest";

import { ModelRouter, RetryableProviderError } from "../src/index.js";
import type {
  ChatRequest,
  ChatResponse,
  DiscoveredModel,
  ProviderAdapter,
  UsageEntry,
  UsageStore,
} from "../src/types.js";

// Captures every entry the router emits, without touching disk.
class MemoryUsageStore implements UsageStore {
  readonly entries: UsageEntry[] = [];
  record(entry: UsageEntry): void {
    this.entries.push(entry);
  }
  async query() {
    throw new Error("not needed for these tests");
  }
  reset(): void {
    this.entries.length = 0;
  }
}

class OkProvider implements ProviderAdapter {
  readonly kind = "fake";
  constructor(readonly name: string) {}
  async listModels(): Promise<DiscoveredModel[]> {
    return [
      {
        id: "m",
        provider: this.name,
        name: "m",
        free: true,
        source: "static",
        capabilities: { chat: true },
        contextWindow: 32_000,
        qualityScore: 0.8,
      },
    ];
  }
  async chat(request: ChatRequest & { model: string }): Promise<ChatResponse> {
    return {
      id: "id",
      model: request.model,
      provider: this.name,
      content: "ok",
      raw: {},
      usage: { promptTokens: 11, completionTokens: 22, totalTokens: 33 },
    };
  }
}

class FailProvider implements ProviderAdapter {
  readonly kind = "fake";
  constructor(readonly name: string) {}
  async listModels(): Promise<DiscoveredModel[]> {
    return [
      {
        id: "m",
        provider: this.name,
        name: "m",
        free: true,
        source: "static",
        capabilities: { chat: true },
        contextWindow: 32_000,
        qualityScore: 0.8,
      },
    ];
  }
  async chat(): Promise<ChatResponse> {
    throw new RetryableProviderError(this.name, "rate limited");
  }
}

describe("ModelRouter + UsageStore", () => {
  it("emits exactly one entry per successful chat, carrying token usage", async () => {
    const store = new MemoryUsageStore();
    const router = new ModelRouter({ providers: [new OkProvider("groq")], usageStore: store });

    await router.chat({ messages: [{ role: "user", content: "hi" }] });

    expect(store.entries).toHaveLength(1);
    expect(store.entries[0]).toMatchObject({
      provider: "groq",
      model: "m",
      ok: true,
      promptTokens: 11,
      completionTokens: 22,
      totalTokens: 33,
    });
    expect(store.entries[0]?.latencyMs).toBeGreaterThanOrEqual(0);
    expect(typeof store.entries[0]?.ts).toBe("number");
  });

  it("emits an error entry (ok:false) for a failed attempt", async () => {
    const store = new MemoryUsageStore();
    const router = new ModelRouter({
      providers: [new FailProvider("groq")],
      retry: { maxRetries: 0, baseDelayMs: 0 },
      usageStore: store,
    });

    await expect(
      router.chat({ messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toBeInstanceOf(Error);

    expect(store.entries).toHaveLength(1);
    expect(store.entries[0]).toMatchObject({ provider: "groq", ok: false, totalTokens: 0 });
  });

  it("works with no usageStore configured (library default: no persistence)", async () => {
    const router = new ModelRouter({ providers: [new OkProvider("groq")] });
    const res = await router.chat({ messages: [{ role: "user", content: "hi" }] });
    expect(res.content).toBe("ok");
    // In-memory stats still work — persistence is purely additive.
    expect(router.getUsage()).toHaveProperty("groq");
  });

  it("never lets a throwing store break a real chat call (best-effort)", async () => {
    const throwing: UsageStore = {
      record() {
        throw new Error("disk on fire");
      },
      async query() {
        throw new Error("nope");
      },
      reset() {},
    };
    const router = new ModelRouter({ providers: [new OkProvider("groq")], usageStore: throwing });
    const res = await router.chat({ messages: [{ role: "user", content: "hi" }] });
    expect(res.content).toBe("ok");
  });
});
