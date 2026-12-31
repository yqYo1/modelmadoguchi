import type { IRMessage } from "../ir/types";

export interface StoredConversation {
  id: string;
  messages: IRMessage[];
  createdAt: number;
  lastAccessedAt: number;
}

export interface ResponseStoreOptions {
  ttlSeconds: number;
  maxEntries: number;
  now?: () => number;
}

/**
 * In-memory Responses conversation state keyed by response id.
 *
 * Entries expire after `ttlSeconds` of inactivity (checked lazily on access)
 * and the least recently accessed entries are evicted when `maxEntries` is
 * exceeded. `now` is injectable so tests can advance the clock.
 */
export class ResponseStore {
  private readonly entries = new Map<string, StoredConversation>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: ResponseStoreOptions) {
    this.ttlMs = Math.max(0, options.ttlSeconds * 1000);
    this.maxEntries = Math.max(0, Math.floor(options.maxEntries));
    this.now = options.now ?? (() => Date.now());
  }

  get(id: string): StoredConversation | undefined {
    const entry = this.entries.get(id);
    if (entry === undefined) return undefined;
    const now = this.now();
    if (this.isExpired(entry, now)) {
      this.entries.delete(id);
      return undefined;
    }
    entry.lastAccessedAt = now;
    return entry;
  }

  set(id: string, messages: IRMessage[]): void {
    const now = this.now();
    this.pruneExpired(now);
    this.entries.set(id, {
      id,
      messages: [...messages],
      createdAt: now,
      lastAccessedAt: now,
    });
    this.evictOverflow();
  }

  delete(id: string): void {
    this.entries.delete(id);
  }

  size(): number {
    this.pruneExpired(this.now());
    return this.entries.size;
  }

  private isExpired(entry: StoredConversation, now: number): boolean {
    return now - entry.lastAccessedAt >= this.ttlMs;
  }

  private pruneExpired(now: number): void {
    for (const [id, entry] of this.entries) {
      if (this.isExpired(entry, now)) this.entries.delete(id);
    }
  }

  private evictOverflow(): void {
    while (this.entries.size > this.maxEntries) {
      const oldestId = this.findLeastRecentlyUsed();
      if (oldestId === undefined) return;
      this.entries.delete(oldestId);
    }
  }

  private findLeastRecentlyUsed(): string | undefined {
    let oldestId: string | undefined;
    let oldestAccess = Number.POSITIVE_INFINITY;
    for (const [id, entry] of this.entries) {
      if (entry.lastAccessedAt < oldestAccess) {
        oldestAccess = entry.lastAccessedAt;
        oldestId = id;
      }
    }
    return oldestId;
  }
}
