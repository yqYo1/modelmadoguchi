import { describe, expect, test } from "bun:test";
import type { IRMessage } from "../src/ir/types";
import { ResponseStore } from "../src/responses/store";

function message(text: string): IRMessage {
  return { role: "user", content: [{ type: "text", text }] };
}

function createStore(
  ttlSeconds = 10,
  maxEntries = 2,
): { store: ResponseStore; clock: { now: number } } {
  const clock = { now: 1_000_000 };
  const store = new ResponseStore({
    ttlSeconds,
    maxEntries,
    now: () => clock.now,
  });
  return { store, clock };
}

describe("ResponseStore set and get", () => {
  test("stores and returns conversations with timestamps", () => {
    const { store, clock } = createStore();
    store.set("resp_1", [message("hello")]);
    const stored = store.get("resp_1");
    expect(stored).toEqual({
      id: "resp_1",
      messages: [message("hello")],
      createdAt: clock.now,
      lastAccessedAt: clock.now,
    });
    expect(store.size()).toBe(1);
  });

  test("returns undefined for unknown ids", () => {
    const { store } = createStore();
    expect(store.get("missing")).toBeUndefined();
  });

  test("copies the messages array on set", () => {
    const { store } = createStore();
    const messages = [message("one")];
    store.set("resp_1", messages);
    messages.push(message("two"));
    expect(store.get("resp_1")?.messages).toHaveLength(1);
  });

  test("overwrites an existing entry without growing", () => {
    const { store, clock } = createStore();
    store.set("resp_1", [message("one")]);
    clock.now += 1000;
    store.set("resp_1", [message("two")]);
    expect(store.size()).toBe(1);
    expect(store.get("resp_1")).toEqual({
      id: "resp_1",
      messages: [message("two")],
      createdAt: clock.now,
      lastAccessedAt: clock.now,
    });
  });
});

describe("ResponseStore TTL expiry", () => {
  test("expires entries after ttlSeconds of inactivity", () => {
    const { store, clock } = createStore(10);
    store.set("resp_1", [message("hello")]);
    clock.now += 9_999;
    expect(store.get("resp_1")).toBeDefined();
    clock.now += 10_000;
    expect(store.get("resp_1")).toBeUndefined();
    expect(store.size()).toBe(0);
  });

  test("get refreshes the sliding expiry window", () => {
    const { store, clock } = createStore(10);
    store.set("resp_1", [message("hello")]);
    clock.now += 9_000;
    const accessed = store.get("resp_1");
    expect(accessed?.lastAccessedAt).toBe(clock.now);
    clock.now += 9_000;
    expect(store.get("resp_1")).toBeDefined();
    clock.now += 10_000;
    expect(store.get("resp_1")).toBeUndefined();
  });

  test("size prunes expired entries", () => {
    const { store, clock } = createStore(10, 10);
    store.set("a", [message("a")]);
    clock.now += 5_000;
    store.set("b", [message("b")]);
    clock.now += 5_000;
    expect(store.size()).toBe(1);
  });

  test("a zero TTL expires entries immediately", () => {
    const { store } = createStore(0, 10);
    store.set("resp_1", [message("hello")]);
    expect(store.get("resp_1")).toBeUndefined();
    expect(store.size()).toBe(0);
  });

  test("set prunes expired entries before inserting", () => {
    const { store, clock } = createStore(10, 2);
    store.set("a", [message("a")]);
    clock.now += 6_000;
    store.set("b", [message("b")]);
    clock.now += 5_000;
    store.set("c", [message("c")]);
    expect(store.get("a")).toBeUndefined();
    expect(store.get("b")).toBeDefined();
    expect(store.get("c")).toBeDefined();
    expect(store.size()).toBe(2);
  });
});

describe("ResponseStore LRU eviction", () => {
  test("evicts the least recently accessed entry when over capacity", () => {
    const { store, clock } = createStore(60, 2);
    store.set("a", [message("a")]);
    clock.now += 1_000;
    store.set("b", [message("b")]);
    clock.now += 1_000;
    expect(store.get("a")).toBeDefined();
    clock.now += 1_000;
    store.set("c", [message("c")]);
    expect(store.get("b")).toBeUndefined();
    expect(store.get("a")).toBeDefined();
    expect(store.get("c")).toBeDefined();
    expect(store.size()).toBe(2);
  });

  test("evicts the oldest entry when nothing was re-accessed", () => {
    const { store, clock } = createStore(60, 2);
    store.set("a", [message("a")]);
    clock.now += 1_000;
    store.set("b", [message("b")]);
    clock.now += 1_000;
    store.set("c", [message("c")]);
    expect(store.get("a")).toBeUndefined();
    expect(store.get("b")).toBeDefined();
    expect(store.get("c")).toBeDefined();
  });

  test("evicts multiple entries when maxEntries is exceeded by more than one", () => {
    const { store, clock } = createStore(60, 1);
    store.set("a", [message("a")]);
    clock.now += 1_000;
    store.set("b", [message("b")]);
    clock.now += 1_000;
    store.set("c", [message("c")]);
    expect(store.size()).toBe(1);
    expect(store.get("c")).toBeDefined();
    expect(store.get("a")).toBeUndefined();
    expect(store.get("b")).toBeUndefined();
  });
});

describe("ResponseStore delete", () => {
  test("removes an entry", () => {
    const { store } = createStore();
    store.set("resp_1", [message("hello")]);
    store.delete("resp_1");
    expect(store.get("resp_1")).toBeUndefined();
    expect(store.size()).toBe(0);
  });

  test("deleting an unknown id is a no-op", () => {
    const { store } = createStore();
    store.delete("missing");
    expect(store.size()).toBe(0);
  });
});
