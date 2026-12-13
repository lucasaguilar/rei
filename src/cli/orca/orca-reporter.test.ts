import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect } from "vitest";
import {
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

const events = (posts: OrcaHookPost[]) => posts.map((p) => p.body.payload.hook_event_name);
const routes = (posts: OrcaHookPost[]) => posts.map((p) => p.url.slice(p.url.indexOf("/hook/")));

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("readOrcaEnv", () => {
  it("is disabled unless REI_ORCA_STATUS=1, because Orca builds without /hook/custom label the pane OpenCode", () => {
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
  it("maps working/blocked/idle to the Claude-style events Orca reads as working/waiting/done", async () => {
    const { posts, poster } = recorder();
    const r = new OrcaReporter({ env: BASE_ENV, poster });
    r.reportState("working");
    await settle();
    r.reportState("blocked", { message: "Apply edit?" });
    await settle();
    r.reportState("idle");
    await settle();
    expect(events(posts)).toEqual(["UserPromptSubmit", "PermissionRequest", "Stop"]);
  });

  it("reports as itself on Orca's generic /hook/custom route", async () => {
    const { posts, poster } = recorder();
    const r = new OrcaReporter({ env: BASE_ENV, poster });
    r.reportState("working", { session: { sessionId: "s-42" } });
    await settle();
    expect(posts[0]!.url).toBe("http://127.0.0.1:4100/hook/custom");
    expect(posts[0]!.token).toBe("env-token");
    expect(posts[0]!.body).toMatchObject({
      paneKey: "tab-1:pane-1",
      tabId: "tab-1",
      worktreeId: "wt-1",
      launchToken: "launch-1",
      env: "production",
      version: "1",
      payload: { hook_event_name: "UserPromptSubmit", custom_agent_id: "rei", session_id: "s-42" },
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
    expect(events(posts)).toEqual(["UserPromptSubmit", "Stop"]);
  });

  it("leaves the pane idle on release and ignores later reports", async () => {
    const { posts, poster } = recorder();
    const r = new OrcaReporter({ env: BASE_ENV, poster });
    r.reportState("working");
    await r.release();
    r.reportState("working");
    await settle();
    expect(events(posts)).toEqual(["UserPromptSubmit", "Stop"]);
  });

  it("falls back to OpenCode's route when an older Orca 404s /hook/custom, and stays there", async () => {
    const posts: OrcaHookPost[] = [];
    const poster: OrcaPoster = async (p) => {
      posts.push(p);
      return p.url.endsWith("/hook/custom") ? 404 : 204;
    };
    const r = new OrcaReporter({ env: BASE_ENV, poster });
    r.reportState("working", { session: { sessionId: "s-42" } });
    await settle();
    r.reportState("idle");
    await settle();
    expect(routes(posts)).toEqual(["/hook/custom", "/hook/opencode", "/hook/opencode"]);
    expect(events(posts)).toEqual(["UserPromptSubmit", "SessionBusy", "SessionIdle"]);
    expect(posts[1]!.body.payload).toMatchObject({ sessionID: "s-42" });
  });

  it("keeps the custom route when Orca is merely unreachable", async () => {
    const posts: OrcaHookPost[] = [];
    const poster: OrcaPoster = async (p) => {
      posts.push(p);
      throw new Error("ECONNREFUSED");
    };
    const r = new OrcaReporter({ env: BASE_ENV, poster });
    r.reportState("working");
    await settle();
    r.reportState("idle");
    await settle();
    expect(routes(posts)).toEqual(["/hook/custom", "/hook/custom"]);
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
