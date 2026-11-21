import { afterEach, describe, expect, it, vi } from "vitest";
import { buildStoredAgentPayload } from "./agent-projections.js";
import { parseStoredAgentRecord } from "./agent-storage.js";
import {
  lastCacheWriteAt,
  lastResponseAtIso,
  lastTurnEndedAtIso,
  noteResponse,
  noteTurnEnd,
  storedLastResponseAt,
  storedLastTurnEndedAt,
  storedLastUsage,
} from "./cache-state.js";

const ENDED_AT = "2026-11-20T12:00:00.000Z";
const RESPONDED_AT = "2026-11-20T11:00:00.000Z";

function storedRecord(fields: Record<string, unknown> = {}) {
  return parseStoredAgentRecord({
    id: "00000000-0000-4000-8000-000000000001",
    provider: "claude",
    cwd: "/tmp/project",
    createdAt: "2026-11-20T10:00:00.000Z",
    updatedAt: "2026-11-20T11:00:00.000Z",
    ...fields,
  });
}

describe("cache state", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stamps the end of a turn with the current time", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(ENDED_AT));
    const agent = {};
    expect(lastTurnEndedAtIso(agent)).toBeUndefined();

    noteTurnEnd(agent);

    expect(lastTurnEndedAtIso(agent)).toBe(ENDED_AT);
  });

  it("stamps a live response with the current time, and not one replayed from history", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(RESPONDED_AT));
    const agent = {};
    const usage = { inputTokens: 10, outputTokens: 5 };

    noteResponse(agent, usage, { fromHistory: true });
    expect(lastResponseAtIso(agent)).toBeUndefined();
    noteResponse(agent, usage, undefined);
    expect(lastResponseAtIso(agent)).toBe(RESPONDED_AT);
  });

  it("takes usage that counts no tokens for no response", () => {
    const agent = {};

    noteResponse(
      agent,
      { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, contextWindowMaxTokens: 200_000 },
      undefined,
    );

    expect(lastResponseAtIso(agent)).toBeUndefined();
  });

  it("dates the last cache write from the last response, else the last turn end", () => {
    const respondedAt = new Date(RESPONDED_AT);
    const endedAt = new Date(ENDED_AT);

    expect(lastCacheWriteAt({ lastResponseAt: respondedAt, lastTurnEndedAt: endedAt })).toBe(
      respondedAt,
    );
    expect(lastCacheWriteAt({ lastResponseAt: null, lastTurnEndedAt: endedAt })).toBe(endedAt);
    expect(lastCacheWriteAt({})).toBeNull();
  });

  it("reads a record written before the fields existed as unknown", () => {
    const record = storedRecord();

    expect(storedLastTurnEndedAt(record)).toBeNull();
    expect(storedLastResponseAt(record)).toBeNull();
    expect(storedLastUsage(record)).toBeUndefined();
    expect(
      buildStoredAgentPayload(record, ["claude"], (_provider, own) => own ?? {}),
    ).toMatchObject({
      lastTurnEndedAt: undefined,
      lastResponseAt: undefined,
      lastUsage: undefined,
    });
  });

  it("reads stored times", () => {
    const record = storedRecord({ lastTurnEndedAt: ENDED_AT, lastResponseAt: RESPONDED_AT });

    expect(storedLastTurnEndedAt(record)).toEqual(new Date(ENDED_AT));
    expect(storedLastResponseAt(record)).toEqual(new Date(RESPONDED_AT));
    expect(
      buildStoredAgentPayload(record, ["claude"], (_provider, own) => own ?? {}),
    ).toMatchObject({ lastTurnEndedAt: ENDED_AT, lastResponseAt: RESPONDED_AT });
  });

  it("reads stored usage", () => {
    const usage = { contextWindowUsedTokens: 412_000, contextWindowMaxTokens: 1_000_000 };
    const record = storedRecord({ lastUsage: usage });

    expect(storedLastUsage(record)).toEqual(usage);
    expect(
      buildStoredAgentPayload(record, ["claude"], (_provider, own) => own ?? {}).lastUsage,
    ).toEqual(usage);
  });
});
