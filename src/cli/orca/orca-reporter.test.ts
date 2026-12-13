import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect } from "vitest";
import {
  ORCA_HOOK_ROUTE,
  OrcaReporter,
  readOrcaEnv,
  type OrcaHookPost,
  type OrcaPoster,
} from "./orca-reporter.js";

const BASE_ENV: NodeJS.ProcessEnv = {
  REI_ORCA_STATUS: "1",
  ORCA_PANE_KEY: "tab-1:pane-1",
  ORCA_TAB_ID: "tab-1",
  ORCA_WORKTREE_ID: "wt-1",
  ORCA_AGENT_LAUNCH_TOKEN: "launch-1",
  ORCA_AGENT_HOOK_PORT: "4100",
  ORCA_AGENT_HOOK_TOKEN: "env-token",
  ORCA_AGENT_HOOK_ENV: "production",
  ORCA_AGENT_HOOK_VERSION: "1",
};

function recorder(): { posts: OrcaHookPost[]; poster: OrcaPoster } {
  const posts: OrcaHookPost[] = [];
  return { posts, poster: async (p) => void posts.push(p) };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("readOrcaEnv", () => {
  it("is disabled unless REI_ORCA_STATUS=1, because the probe borrows another agent's route", () => {
    expect(readOrcaEnv({ ...BASE_ENV, REI_ORCA_STATUS: undefined })).toBeNull();
  });

  it("is disabled outside an Orca pane", () => {
    expect(readOrcaEnv({ ...BASE_ENV, ORCA_PANE_KEY: undefined })).toBeNull();
    expect(readOrcaEnv({ ...BASE_ENV, ORCA_AGENT_HOOK_PORT: undefined })).toBeNull();
    expect(readOrcaEnv({ ...BASE_ENV, ORCA_AGENT_HOOK_TOKEN: "" })).toBeNull();
  });

  it("prefers the endpoint file over inherited env, which goes stale after Orca restarts", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rei-orca-"));
    const file = path.join(dir, "endpoint.env");
    fs.writeFileSync(file, "ORCA_AGENT_HOOK_PORT=5200\nORCA_AGENT_HOOK_TOKEN=file-token\n");
    const cfg = readOrcaEnv({ ...BASE_ENV, ORCA_AGENT_HOOK_ENDPOINT: file });
    expect(cfg?.port).toBe("5200");
    expect(cfg?.token).toBe("file-token");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("OrcaReporter", () => {
  it("maps working/idle/blocked to the hook events Orca normalizes as working/done/waiting", async () => {
    const { posts, poster } = recorder();
    const r = new OrcaReporter({ env: BASE_ENV, poster });
    r.reportState("working");
    await settle();
    r.reportState("blocked", { message: "Apply edit?" });
    await settle();
    r.reportState("idle");
    await settle();
    expect(posts.map((p) => p.body.payload.hook_event_name)).toEqual([
      "SessionBusy",
      "PermissionRequest",
      "SessionIdle",
    ]);
  });

  it("posts the pane envelope and token to the loopback hook route", async () => {
    const { posts, poster } = recorder();
    const r = new OrcaReporter({ env: BASE_ENV, poster });
    r.reportState("working", { session: { sessionId: "s-42" } });
    await settle();
    expect(posts[0]!.url).toBe(`http://127.0.0.1:4100/hook/${ORCA_HOOK_ROUTE}`);
    expect(posts[0]!.token).toBe("env-token");
    expect(posts[0]!.body).toMatchObject({
      paneKey: "tab-1:pane-1",
      tabId: "tab-1",
      worktreeId: "wt-1",
      launchToken: "launch-1",
      env: "production",
      version: "1",
      payload: { hook_event_name: "SessionBusy", sessionID: "s-42" },
    });
  });

  it("coalesces states queued during an in-flight post to the latest one", async () => {
    const posts: OrcaHookPost[] = [];
    let unblock!: () => void;
    const gate = new Promise<void>((resolve) => (unblock = resolve));
    const poster: OrcaPoster = async (p) => {
      posts.push(p);
      if (posts.length === 1) await gate;
    };
    const r = new OrcaReporter({ env: BASE_ENV, poster });
    r.reportState("working");
    r.reportState("blocked");
    r.reportState("idle");
    unblock();
    await settle();
    await settle();
    expect(posts.map((p) => p.body.payload.hook_event_name)).toEqual(["SessionBusy", "SessionIdle"]);
  });

  it("leaves the pane idle on release and ignores later reports", async () => {
    const { posts, poster } = recorder();
    const r = new OrcaReporter({ env: BASE_ENV, poster });
    r.reportState("working");
    await r.release();
    r.reportState("working");
    await settle();
    expect(posts.map((p) => p.body.payload.hook_event_name)).toEqual(["SessionBusy", "SessionIdle"]);
  });

  it("never throws into the agent when Orca is unreachable", async () => {
    const r = new OrcaReporter({
      env: BASE_ENV,
      poster: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    r.reportState("working");
    await settle();
    await expect(r.release()).resolves.toBeUndefined();
  });
});
