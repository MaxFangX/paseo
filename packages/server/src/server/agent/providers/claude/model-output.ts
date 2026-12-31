// PATCH(model-output)
import type { SDKMessage, SDKPartialAssistantMessage } from "@anthropic-ai/claude-agent-sdk";
import { detachString } from "./detach-string.js";

/** One main-query turn. Transcript replay never enters the query pump. */
export class ClaudeModelOutput {
  private sessionId?: string;
  private messageId?: string;
  private readonly blocks = new Set<number>();
  private lastAt: number | null = null;
  private notify?: (at: number) => void;

  constructor(
    readonly turnId: string,
    private readonly seen: Set<string>,
    private readonly promptId: string | null = null,
  ) {}

  watch(turnId: string, notify: (at: number) => void): number | null | undefined {
    if (turnId !== this.turnId) return undefined;
    this.notify = notify;
    return this.lastAt;
  }

  observe(message: SDKMessage): void {
    if ("parent_tool_use_id" in message && message.parent_tool_use_id) return;
    if ("isReplay" in message && message.isReplay) return;
    if (message.type === "system" && message.subtype === "init") {
      this.sessionId = message.session_id;
      this.messageId = undefined;
      this.blocks.clear();
    } else if (message.type === "result") {
      this.sessionId = undefined;
    } else if (
      message.type === "stream_event" &&
      this.sessionId &&
      message.session_id === this.sessionId
    ) {
      this.stream(message, Date.now());
    }
  }

  private matchesPrompt(frame: SDKPartialAssistantMessage): boolean {
    if (frame.resume_reason) return false;
    if (!frame.user_message_uuid || frame.user_message_uuid === this.promptId) return true;
    return this.promptId !== null && frame.user_message_uuids?.includes(this.promptId) === true;
  }

  private stream(frame: SDKPartialAssistantMessage, at: number): void {
    const { event } = frame;
    if (!this.matchesPrompt(frame)) {
      if (event.type === "message_start") this.messageId = undefined;
      return;
    }
    // The SDK orders root frames. An unlabelled late frame in another open block is indistinguishable.
    if (event.type === "message_start") {
      this.blocks.clear();
      const id = event.message?.id;
      this.messageId = undefined;
      if (typeof id !== "string" || !id.trim() || this.seen.has(id) || !matchesMessage(frame, id))
        return;
      this.messageId = detachString(id);
      this.seen.add(this.messageId);
      return;
    }
    if (!this.messageId || !matchesMessage(frame, this.messageId)) return;
    if (event.type === "message_stop") {
      this.messageId = undefined;
      return;
    }
    if (!("index" in event) || !Number.isInteger(event.index) || event.index < 0) return;
    if (event.type === "content_block_stop") {
      this.blocks.delete(event.index);
      return;
    }
    if (event.type === "content_block_start") this.blocks.add(event.index);
    else if (event.type !== "content_block_delta" || !this.blocks.has(event.index)) return;
    this.lastAt = at;
    this.notify?.(at);
  }
}

function matchesMessage(frame: SDKPartialAssistantMessage, id: string): boolean {
  if ("message_id" in frame && frame.message_id !== id) return false;
  return !("message_id" in frame.event) || frame.event.message_id === id;
}
