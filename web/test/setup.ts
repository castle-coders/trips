// Runs before every test file (vitest.config.ts, setupFiles).
//
// Isolation model:
// - `fake-indexeddb/auto` defines the IndexedDB globals (IDBKeyRange, IDBRequest and so on).
// - Before each test, `indexedDB` is replaced with a new, empty IDBFactory and `localStorage`
//   with a new, empty in-memory Storage. Nothing a test stores reaches the next test.
// - After each test, every stubbed global (these two, and anything a test stubbed itself,
//   such as `fetch` or `navigator`) is restored, and fake timers are switched off.
//
// Node 25 has its own `localStorage` and `navigator.locks`; Node 22 has neither. The stubs
// replace whatever is or is not there, so a test behaves the same on both.
//
// A module that memoizes an open database connection keeps pointing at the previous test's
// factory. Reset it with `vi.resetModules()` and a dynamic import (see `freshApi` in helpers.ts
// for the pattern), or with the module's own close function if it has one.
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, vi } from "vitest";
import { MemoryStorage } from "./helpers";

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("localStorage", new MemoryStorage());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
