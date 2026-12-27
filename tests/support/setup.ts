import { beforeEach, vi } from "vitest";

// Unit tests never reach the network. Tests inject their own fetch.
beforeEach(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("Network access is blocked in unit tests.");
  });
});
