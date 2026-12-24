import assert from "node:assert/strict";
import test from "node:test";
import {
  getTopicScrollSnapshot,
  persistActiveTopicId,
  persistTopicSelection,
  readInitialActiveTopicId,
  readInitialTopicSelection,
  resetScrollMemoryForTest,
  setTopicScrollSnapshot,
} from "../src/lib/scrollMemory.ts";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

interface MockLocationEnv {
  localStorage: MemoryStorage;
  sessionStorage: MemoryStorage;
  setUrl(url: string): void;
  getHref(): string;
  restore(): void;
}

function installMockLocation(initialUrl = "http://127.0.0.1:4096/"): MockLocationEnv {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const localStorage = new MemoryStorage();
  const sessionStorage = new MemoryStorage();
  let currentUrl = new URL(initialUrl);

  const location = {
    get href() {
      return currentUrl.href;
    },
    get search() {
      return currentUrl.search;
    },
    get pathname() {
      return currentUrl.pathname;
    },
    get hash() {
      return currentUrl.hash;
    },
  };

  const history = {
    replaceState(_state: unknown, _title: string, nextUrl?: string | URL | null) {
      if (typeof nextUrl === "string" || nextUrl instanceof URL) {
        currentUrl = new URL(String(nextUrl), currentUrl.origin);
      }
    },
  };

  (globalThis as Record<string, unknown>).window = {
    localStorage,
    sessionStorage,
    location,
    history,
  };

  resetScrollMemoryForTest();

  return {
    localStorage,
    sessionStorage,
    setUrl(url: string) {
      currentUrl = new URL(url);
    },
    getHref() {
      return currentUrl.href;
    },
    restore() {
      resetScrollMemoryForTest();
      if (prevWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = prevWindow;
      }
    },
  };
}

test("scrollMemory restores active topic from localStorage after full restart", () => {
  const env = installMockLocation("http://127.0.0.1:4096/");
  try {
    persistActiveTopicId("topic-42");
    assert.equal(env.getHref(), "http://127.0.0.1:4096/?topic=topic-42");

    // Simulate desktop/browser restart: URL resets to root and sessionStorage is wiped.
    env.sessionStorage.clear();
    env.setUrl("http://127.0.0.1:4096/");

    assert.deepEqual(readInitialTopicSelection(), {
      activeTopicId: "topic-42",
      creatingNewTopic: false,
    });
    assert.equal(readInitialActiveTopicId(), "topic-42");
  } finally {
    env.restore();
  }
});

test("scrollMemory prefers URL query, then sessionStorage, then localStorage", () => {
  const env = installMockLocation("http://127.0.0.1:4096/?topic=from-url");
  try {
    env.sessionStorage.setItem("clowder-active-topic-v1", "from-session");
    env.localStorage.setItem("clowder-active-topic-v1", "from-local");

    assert.equal(readInitialActiveTopicId(), "from-url");

    env.setUrl("http://127.0.0.1:4096/");
    assert.equal(readInitialActiveTopicId(), "from-session");

    env.sessionStorage.clear();
    assert.equal(readInitialActiveTopicId(), "from-local");
  } finally {
    env.restore();
  }
});

test("scrollMemory persists and restores new-topic draft canvas state across restart", () => {
  const env = installMockLocation("http://127.0.0.1:4096/?topic=topic-1");
  try {
    persistTopicSelection({ activeTopicId: "topic-1", creatingNewTopic: true });
    assert.equal(env.getHref(), "http://127.0.0.1:4096/");

    // Simulate restart with fresh sessionStorage.
    env.sessionStorage.clear();
    env.setUrl("http://127.0.0.1:4096/");

    assert.deepEqual(readInitialTopicSelection(), {
      activeTopicId: null,
      creatingNewTopic: true,
    });

    // Deep-linking a specific topic URL overrides the persisted new-topic state.
    env.setUrl("http://127.0.0.1:4096/?topic=topic-9");
    assert.deepEqual(readInitialTopicSelection(), {
      activeTopicId: "topic-9",
      creatingNewTopic: false,
    });
  } finally {
    env.restore();
  }
});

test("scrollMemory persists scroll snapshots in localStorage and migrates legacy sessionStorage", () => {
  const env = installMockLocation("http://127.0.0.1:4096/");
  try {
    env.sessionStorage.setItem(
      "clowder-topic-scroll-v1",
      JSON.stringify({
        "topic-legacy": { atBottom: false, scrollTop: 320, anchorId: "msg-5", updatedAt: 100 },
      }),
    );

    const migrated = getTopicScrollSnapshot("topic-legacy");
    assert.equal(migrated?.scrollTop, 320);
    assert.equal(migrated?.anchorId, "msg-5");
    assert.equal(env.sessionStorage.getItem("clowder-topic-scroll-v1"), null);

    setTopicScrollSnapshot("topic-7", { atBottom: false, scrollTop: 512, anchorId: "msg-9" }, true);

    // Simulate restart: wipe sessionStorage and reset in-memory cache.
    env.sessionStorage.clear();
    resetScrollMemoryForTest();

    const restored = getTopicScrollSnapshot("topic-7");
    assert.equal(restored?.scrollTop, 512);
    assert.equal(restored?.anchorId, "msg-9");
    assert.equal(getTopicScrollSnapshot("topic-legacy")?.scrollTop, 320);
  } finally {
    env.restore();
  }
});
