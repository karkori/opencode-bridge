// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionStatusData } from "../../ui/types";

const mocks = vi.hoisted(() => ({
  callServerTool: vi.fn(),
}));

vi.mock("@modelcontextprotocol/ext-apps", () => {
  class FakeApp {
    callServerTool = mocks.callServerTool;
  }
  return {
    App: FakeApp,
    applyDocumentTheme: vi.fn(),
    applyHostFonts: vi.fn(),
    applyHostStyleVariables: vi.fn(),
  };
});

import { openSessionDetail } from "../../ui/api/sessions";
import { state } from "../../ui/state";

function detail(sessionId: string): SessionStatusData {
  return {
    session_id: sessionId,
    title: `Session ${sessionId}`,
    cwd: "/workspace/app",
    status: "idle",
    updated_at: "2026-12-05T10:00:00Z",
    pending_permissions: [],
    recent_messages: [],
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(() => {
  state.route = "list";
  state.selectedSessionId = null;
  state.sessionDetail = null;
  state.timeline = null;
  state.loading = false;
  state.error = null;
  mocks.callServerTool.mockReset();
});

describe("ui/api request generation tokens", () => {
  it("ignores a stale session detail response and its late finally block", async () => {
    const statusA = deferred<unknown>();
    const statusB = deferred<unknown>();

    mocks.callServerTool.mockImplementation(
      (request: { name: string; arguments?: Record<string, unknown> }) => {
        if (request.name === "opencode_session_status") {
          return request.arguments?.["session_id"] === "ses_A" ? statusA.promise : statusB.promise;
        }
        if (request.name === "opencode_session_timeline") {
          return Promise.resolve({
            structuredContent: {
              session_id: request.arguments?.["session_id"],
              items: [],
              has_more: false,
            },
          });
        }
        return Promise.resolve({});
      },
    );

    const requestA = openSessionDetail("ses_A");
    const requestB = openSessionDetail("ses_B");
    expect(state.selectedSessionId).toBe("ses_B");
    expect(state.loading).toBe(true);

    // A resolves after B became active: its result must be discarded and its
    // finally must not clear the loading state owned by B.
    statusA.resolve({ structuredContent: detail("ses_A") });
    await requestA;
    expect(state.sessionDetail).toBeNull();
    expect(state.loading).toBe(true);

    statusB.resolve({ structuredContent: detail("ses_B") });
    await requestB;
    expect(state.sessionDetail?.session_id).toBe("ses_B");
    expect(state.loading).toBe(false);
  });
});
