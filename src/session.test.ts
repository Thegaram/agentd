import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  SessionManager,
  forwardedTerminalEnv,
  parseDockerPortOutput,
  bindPortToLoopback,
  seedTranscriptDir,
  shortenMountPath,
  resolveContainerTerm,
  transcriptsMountArg,
  terminalTitle,
  setTitleSequence,
  RESTORE_TITLE_SEQUENCE,
} from "./session.js";
import { createPaths } from "./paths.js";
import { claude } from "./agents/claude.js";
import { codex } from "./agents/codex.js";
import { aider } from "./agents/aider.js";
import { pi } from "./agents/pi.js";

describe("SessionManager", () => {
  let agentdHome: string;
  let mgr: SessionManager;

  beforeEach(() => {
    agentdHome = mkdtempSync(join(tmpdir(), "agentd-session-test-"));
    mgr = new SessionManager({ agentdHome });
  });

  afterEach(() => {
    rmSync(agentdHome, { recursive: true, force: true });
  });

  it("loads and saves state file", () => {
    mgr.saveSession({
      label: "my-project",
      agent: "claude",
      containerId: "abc123",
      startedAt: new Date().toISOString(),
      autoRemove: false,
      secrets: [],
      mounts: [],
      ports: [],
      resolvedPorts: [],
    });
    const loaded = mgr.getSession("my-project");
    expect(loaded?.containerId).toBe("abc123");
    expect(loaded?.agent).toBe("claude");
  });

  it("removes session from state", () => {
    mgr.saveSession({
      label: "my-project",
      agent: "claude",
      containerId: "abc123",
      startedAt: new Date().toISOString(),
      autoRemove: false,
      secrets: [],
      mounts: [],
      ports: [],
      resolvedPorts: [],
    });
    mgr.removeSession("my-project");
    expect(mgr.getSession("my-project")).toBeUndefined();
  });

  it("defaults agent to claude for old state entries", () => {
    // Simulate a state.json from before the agent field was added
    writeFileSync(
      join(agentdHome, "state.json"),
      JSON.stringify({
        sessions: [{
          label: "legacy",
          containerId: "old123",
          startedAt: new Date().toISOString(),
        }],
      }),
    );
    const mgr2 = new SessionManager({ agentdHome });
    const session = mgr2.getSession("legacy");
    expect(session?.agent).toBe("claude");
  });
});

describe("hasCredentials", () => {
  let agentdHome: string;

  afterEach(() => {
    rmSync(agentdHome, { recursive: true, force: true });
  });

  it("returns true when claude-oauth.json exists", () => {
    agentdHome = mkdtempSync(join(tmpdir(), "agentd-oauth-test-"));
    mkdirSync(join(agentdHome, "secrets"), { recursive: true });
    writeFileSync(join(agentdHome, "secrets", "claude-oauth.json"), "{}");
    const mgr = new SessionManager({ agentdHome });
    expect(mgr.hasCredentials(claude)).toBe(true);
  });

  it("returns false when claude-oauth.json is missing", () => {
    agentdHome = mkdtempSync(join(tmpdir(), "agentd-oauth-test-"));
    mkdirSync(join(agentdHome, "secrets"), { recursive: true });
    const mgr = new SessionManager({ agentdHome });
    expect(mgr.hasCredentials(claude)).toBe(false);
  });

  it("returns true when codex-auth.json exists", () => {
    agentdHome = mkdtempSync(join(tmpdir(), "agentd-codex-test-"));
    mkdirSync(join(agentdHome, "secrets"), { recursive: true });
    writeFileSync(join(agentdHome, "secrets", "codex-auth.json"), "{}");
    const mgr = new SessionManager({ agentdHome });
    expect(mgr.hasCredentials(codex)).toBe(true);
  });

  it("returns false when codex-auth.json is missing", () => {
    agentdHome = mkdtempSync(join(tmpdir(), "agentd-codex-test-"));
    mkdirSync(join(agentdHome, "secrets"), { recursive: true });
    const mgr = new SessionManager({ agentdHome });
    expect(mgr.hasCredentials(codex)).toBe(false);
  });

  it("returns false for aider (no credential file expected)", () => {
    agentdHome = mkdtempSync(join(tmpdir(), "agentd-aider-test-"));
    mkdirSync(join(agentdHome, "secrets"), { recursive: true });
    const mgr = new SessionManager({ agentdHome });
    expect(mgr.hasCredentials(aider)).toBe(false);
  });
});

describe("bindPortToLoopback", () => {
  it("binds a bare container port to loopback with a random host port", () => {
    expect(bindPortToLoopback("3000")).toBe("127.0.0.1::3000");
    expect(bindPortToLoopback("3000/udp")).toBe("127.0.0.1::3000/udp");
  });

  it("binds host:container to loopback", () => {
    expect(bindPortToLoopback("8080:3000")).toBe("127.0.0.1:8080:3000");
    expect(bindPortToLoopback("8000-8010:8000-8010")).toBe("127.0.0.1:8000-8010:8000-8010");
  });

  it("keeps an explicit IPv4 bind address", () => {
    expect(bindPortToLoopback("0.0.0.0:8080:3000")).toBe("0.0.0.0:8080:3000");
    expect(bindPortToLoopback("0.0.0.0::3000")).toBe("0.0.0.0::3000");
    expect(bindPortToLoopback("192.168.1.5:8080:3000")).toBe("192.168.1.5:8080:3000");
  });

  it("keeps an explicit IPv6 bind address", () => {
    expect(bindPortToLoopback("[::1]:8080:3000")).toBe("[::1]:8080:3000");
    expect(bindPortToLoopback("[::]::3000")).toBe("[::]::3000");
  });
});

describe("parseDockerPortOutput", () => {
  it("parses single port mapping", () => {
    expect(parseDockerPortOutput("3000/tcp -> 0.0.0.0:49152"))
      .toBe("3000\u219249152");
  });

  it("deduplicates IPv4 and IPv6 entries", () => {
    const input = "3000/tcp -> 0.0.0.0:49152\n3000/tcp -> [::]:49152";
    expect(parseDockerPortOutput(input)).toBe("3000\u219249152");
  });

  it("handles multiple ports", () => {
    const input = "3000/tcp -> 0.0.0.0:49152\n8080/tcp -> 0.0.0.0:49153";
    expect(parseDockerPortOutput(input)).toBe("3000\u219249152, 8080\u219249153");
  });

  it("returns empty string for empty input", () => {
    expect(parseDockerPortOutput("")).toBe("");
  });

  it("skips malformed lines", () => {
    const input = "garbage\n3000/tcp -> 0.0.0.0:49152\nalso garbage";
    expect(parseDockerPortOutput(input)).toBe("3000\u219249152");
  });
});

describe("terminalTitle", () => {
  it("prefixes the label with agentd:", () => {
    expect(terminalTitle("my-project")).toBe("agentd: my-project");
  });
});

describe("setTitleSequence", () => {
  it("saves the current title then sets the new one via OSC 2", () => {
    expect(setTitleSequence("agentd: my-project"))
      .toBe("\x1b[22;2t\x1b]2;agentd: my-project\x07");
  });

  it("is paired with a restore sequence that pops the saved title", () => {
    expect(RESTORE_TITLE_SEQUENCE).toBe("\x1b[23;2t");
  });
});

describe("shortenMountPath", () => {
  it("extracts basename from absolute path", () => {
    expect(shortenMountPath("/home/user/code/my-project")).toBe("my-project");
  });

  it("extracts basename from home-relative path", () => {
    expect(shortenMountPath("/Users/alice/my-project")).toBe("my-project");
  });

  it("preserves root path as-is", () => {
    expect(shortenMountPath("/")).toBe("/");
  });
});

describe("resolveContainerTerm", () => {
  it("uses tmux-256color when launched from tmux", () => {
    expect(resolveContainerTerm({ TERM: "xterm-256color", TMUX: "/tmp/tmux-1000/default,1,0" }))
      .toBe("tmux-256color");
  });

  it("preserves screen-style nesting when TERM starts with screen", () => {
    expect(resolveContainerTerm({ TERM: "screen-256color" }))
      .toBe("screen-256color");
  });

  it("falls back to xterm-256color outside tmux", () => {
    expect(resolveContainerTerm({ TERM: "xterm-kitty" }))
      .toBe("xterm-256color");
  });
});

describe("transcriptsMountArg", () => {
  const paths = createPaths("/home/me/.agentd");

  it("returns the bind mount string for each backend's session-log dir", () => {
    expect(transcriptsMountArg(claude, paths, "abc-123")).toBe(
      "/home/me/.agentd/transcripts/abc-123:/home/agent/.claude/projects/-workspace",
    );
    expect(transcriptsMountArg(codex, paths, "abc-123")).toBe(
      "/home/me/.agentd/transcripts/abc-123:/home/agent/.codex/sessions",
    );
    expect(transcriptsMountArg(aider, paths, "abc-123")).toBe(
      "/home/me/.agentd/transcripts/abc-123:/home/agent/.aider/sessions",
    );
    expect(transcriptsMountArg(pi, paths, "abc-123")).toBe(
      "/home/me/.agentd/transcripts/abc-123:/home/agent/.pi/agent/sessions",
    );
  });

  it("returns undefined for a backend without a transcripts dir", () => {
    const { transcriptsDir: _omit, ...noTranscripts } = claude;
    expect(transcriptsMountArg(noTranscripts, paths, "abc-123")).toBeUndefined();
  });

  it("returns undefined when no key is supplied", () => {
    expect(transcriptsMountArg(claude, paths, undefined)).toBeUndefined();
  });
});

describe("supportsFork capability", () => {
  it("is set for backends whose resume reads the persisted transcript", () => {
    expect(claude.supportsFork).toBe(true);
    expect(codex.supportsFork).toBe(true);
    expect(pi.supportsFork).toBe(true);
  });

  it("is absent for backends with no resume (aider)", () => {
    expect(aider.supportsFork).toBeFalsy();
  });
});

describe("seedTranscriptDir", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "agentd-fork-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("copies the source bucket's files into a new dest dir", () => {
    const src = join(root, "src");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "a.jsonl"), "line1\n");
    writeFileSync(join(src, "b.jsonl"), "line2\n");

    const dest = join(root, "dest");
    seedTranscriptDir(src, dest);

    expect(readFileSync(join(dest, "a.jsonl"), "utf8")).toBe("line1\n");
    expect(readFileSync(join(dest, "b.jsonl"), "utf8")).toBe("line2\n");
  });

  it("produces an independent copy — source edits don't reach the fork", () => {
    const src = join(root, "src");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "a.jsonl"), "orig\n");

    const dest = join(root, "dest");
    seedTranscriptDir(src, dest);
    writeFileSync(join(src, "a.jsonl"), "changed\n");

    expect(readFileSync(join(dest, "a.jsonl"), "utf8")).toBe("orig\n");
  });

  // `claude --continue` resumes the newest transcript by mtime; after /clear the
  // bucket holds an older pre-clear file, which must not tie with the newer one.
  it("preserves mtimes so the fork resumes the newest transcript", () => {
    const src = join(root, "src");
    mkdirSync(src, { recursive: true });
    const preClear = join(src, "pre-clear.jsonl");
    writeFileSync(preClear, "old\n");
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(preClear, twoHoursAgo, twoHoursAgo);
    writeFileSync(join(src, "post-clear.jsonl"), "new\n");

    const dest = join(root, "dest");
    seedTranscriptDir(src, dest);

    const preMtime = statSync(join(dest, "pre-clear.jsonl")).mtimeMs;
    const postMtime = statSync(join(dest, "post-clear.jsonl")).mtimeMs;
    expect(postMtime).toBeGreaterThan(preMtime);
    expect(preMtime).toBeCloseTo(twoHoursAgo.getTime(), -1);
  });

  it("throws a clear error when the source dir is missing", () => {
    expect(() => seedTranscriptDir(join(root, "nope"), join(root, "dest")))
      .toThrow(/source transcript dir not found/);
  });
});

describe("forwardedTerminalEnv", () => {
  it("forwards supported host terminal identity variables", () => {
    expect(forwardedTerminalEnv({
      TERM_PROGRAM: "WezTerm",
      WEZTERM_VERSION: "20240203",
      COLORFGBG: "15;7",
    })).toEqual([
      ["COLORFGBG", "15;7"],
      ["TERM_PROGRAM", "WezTerm"],
      ["WEZTERM_VERSION", "20240203"],
    ]);
  });

  it("skips empty values", () => {
    expect(forwardedTerminalEnv({
      TERM_PROGRAM: "",
      COLORFGBG: undefined,
    })).toEqual([]);
  });
});
