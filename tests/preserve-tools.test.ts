import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AUTO_CONTINUE_CUSTOM_TYPE, registerBeforeCompactHook } from "../src/hooks/before-compact";
import { assistantText, assistantWithToolCall, toolResult, userMsg } from "./fixtures";

describe("preserveTools", () => {
  let dir: string;
  let previousConfig: string | undefined;
  let session: ReturnType<typeof SessionManager.inMemory>;
  let beforeCompact: (event: any, ctx: any) => any;
  let context: (event: any, ctx: any) => any;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pi-vcc-preserve-"));
    previousConfig = process.env.PI_VCC_CONFIG_PATH;
    process.env.PI_VCC_CONFIG_PATH = join(dir, "config.json");
    writeFileSync(process.env.PI_VCC_CONFIG_PATH, JSON.stringify({ preserveTools: ["read"] }));
    session = SessionManager.inMemory(dir);
    registerBeforeCompactHook({ on(name: string, handler: any) {
      if (name === "session_before_compact") beforeCompact = handler;
      if (name === "context") context = handler;
    } } as any);
  });

  afterEach(() => {
    if (previousConfig === undefined) delete process.env.PI_VCC_CONFIG_PATH;
    else process.env.PI_VCC_CONFIG_PATH = previousConfig;
    rmSync(dir, { recursive: true, force: true });
  });

  function compact(keep = 0) {
    const entries = session.getBranch();
    return beforeCompact({
      branchEntries: entries,
      customInstructions: `__pi_vcc__ keep:${keep}`,
      preparation: {
        previousSummary: [...entries].reverse().find((entry) => entry.type === "compaction")?.summary,
        fileOps: { read: [], written: [], edited: [] },
        tokensBefore: 1000,
      },
    }, { sessionManager: session, ui: { notify() {} } });
  }

  function persist(result: any) {
    const c = result.compaction;
    session.appendCompaction(c.summary, c.firstKeptEntryId, c.tokensBefore, c.details, true);
  }

  function visible() {
    const messages = session.buildSessionContext().messages;
    return context({ messages }, { sessionManager: session })?.messages ?? messages;
  }

  test("keeps configured calls and results through repeated compactions without duplicating the tail", () => {
    const call = assistantWithToolCall("read", { path: "protected.txt" });
    const result = toolResult("read", "FULL_PROTECTED_RESULT");
    const otherCall = assistantWithToolCall("write", { path: "other.txt" });
    const tailCall = assistantWithToolCall("read", { path: "tail.txt" });
    if (tailCall.role !== "assistant" || tailCall.content[0].type !== "toolCall") throw new Error("expected tool call");
    tailCall.content[0].id = "tc_tail";
    const tailResult = { ...toolResult("read", "tail result"), toolCallId: "tc_tail" } as typeof result;
    session.appendMessage(userMsg("First task"));
    session.appendMessage(call);
    session.appendMessage(result);
    session.appendMessage(otherCall);
    session.appendMessage(toolResult("write", "other result"));
    session.appendMessage(userMsg("Next task"));
    session.appendMessage(tailCall);
    session.appendMessage(tailResult);
    session.appendMessage(assistantText("Finished."));

    const first = compact(1);
    expect(first.compaction.summary).not.toContain("protected.txt");
    expect(first.compaction.summary).not.toContain("FULL_PROTECTED_RESULT");
    expect(first.compaction.summary).toContain("other.txt");
    persist(first);
    expect(visible().filter((m: any) => m.role === "assistant" && m.stopReason === "toolUse")).toEqual([call, tailCall]);
    expect(visible().filter((m: any) => m.role === "toolResult")).toEqual([result, tailResult]);

    session.appendMessage(userMsg("Another task"));
    session.appendMessage(assistantText("Done again."));
    const second = compact();
    persist(second);
    expect(visible().filter((m: any) => m.role === "assistant" && m.stopReason === "toolUse")).toEqual([call, tailCall]);
    expect(visible().filter((m: any) => m.role === "toolResult")).toEqual([result, tailResult]);
  });

  test("keeps sibling calls and results in a multi-call assistant message", () => {
    const call = assistantWithToolCall("read", { path: "protected" });
    if (call.role !== "assistant") throw new Error("expected assistant");
    call.content.push({ type: "toolCall", id: "tc_2", name: "write", arguments: { path: "sibling" } });
    const firstResult = toolResult("read", "read result");
    const siblingResult = { ...toolResult("write", "write result"), toolCallId: "tc_2" } as typeof firstResult;
    session.appendMessage(userMsg("Run both"));
    session.appendMessage(call);
    session.appendMessage(firstResult);
    session.appendMessage(siblingResult);
    session.appendMessage(assistantText("Finished."));
    const result = compact();
    expect(result.compaction.summary).not.toContain("sibling");
    persist(result);
    expect(visible().slice(1)).toEqual([call, firstResult, siblingResult]);
  });

  test("does not preserve partial calls and cancels instead of losing them", () => {
    session.appendMessage(userMsg("Read it"));
    session.appendMessage(assistantWithToolCall("read", { path: "protected" }));
    session.appendMessage(assistantText("Interrupted."));
    expect(compact()).toEqual({ cancel: true });
  });

  test("honors context edits without restoring an orphan result", () => {
    session.appendMessage(userMsg("Read it"));
    session.appendMessage(assistantWithToolCall("read", { path: "protected" }));
    const resultId = session.appendMessage(toolResult("read", "original"));
    session.appendMessage(assistantText("Finished."));
    persist(compact());
    session.appendContextEdit(resultId, null);
    expect(visible().some((m: any) => m.role === "toolResult")).toBe(false);
    expect(visible().some((m: any) => m.role === "assistant" && m.stopReason === "toolUse")).toBe(false);
  });

  test("restores preserved calls when filtering the same number of old markers", () => {
    const call = assistantWithToolCall("read", { path: "protected" });
    const result = toolResult("read", "result");
    session.appendMessage(userMsg("Read it"));
    session.appendMessage(call);
    session.appendMessage(result);
    session.appendMessage(assistantText("Finished."));
    persist(compact());
    const messages = session.buildSessionContext().messages;
    const marker = { role: "custom", customType: AUTO_CONTINUE_CUSTOM_TYPE, content: [] };
    const filtered = context({ messages: [...messages, marker, marker] }, { sessionManager: session });
    expect(filtered.messages.filter((m: any) => m.role === "custom")).toEqual([]);
    expect(filtered.messages.filter((m: any) => m.role === "toolResult")).toEqual([result]);
    expect(filtered.messages.filter((m: any) => m.role === "assistant" && m.stopReason === "toolUse")).toEqual([call]);
  });

  test("defaults and malformed configuration do not enable preservation", () => {
    writeFileSync(process.env.PI_VCC_CONFIG_PATH!, JSON.stringify({ preserveTools: "read" }));
    session.appendMessage(userMsg("Read it"));
    session.appendMessage(assistantWithToolCall("read", { path: "normal" }));
    session.appendMessage(toolResult("read", "result"));
    session.appendMessage(assistantText("Finished."));
    const result = compact();
    expect(result.compaction.details.preservedToolGroups).toBeUndefined();
    expect(result.compaction.summary).toContain("normal");
  });
});
