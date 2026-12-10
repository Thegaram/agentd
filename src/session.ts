import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chownSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";

import type { SessionState } from "./schema.js";
import { createPaths, type Paths } from "./paths.js";
import { resolvePersonaFile } from "./persona.js";
import { SessionStore } from "./store.js";
import { getBackend, credentialPreamble, type AgentBackend } from "./agents/index.js";
import {
  dockerImageExists,
  dockerCreate,
  dockerStart,
  dockerRemove,
  dockerInspectState,
  dockerInspectExit,
  dockerExec,
  dockerCp,
  dockerAttachSync,
  dockerLogs,
  dockerPort,
  type ContainerState,
} from "./docker.js";

const HARDENING_FLAGS = [
  "--security-opt", "no-new-privileges",
  "--cap-drop", "ALL",
  "--add-host", "host.docker.internal:host-gateway",
  "--add-host", "metadata.google.internal:127.0.0.1",
  "--add-host", "metadata.google:127.0.0.1",
  "--add-host", "169.254.169.254:127.0.0.1",
];

let hasWarnedNestedTmuxClipboard = false;
const FORWARDED_TERMINAL_ENV_VARS = [
  "COLORFGBG",
  "COLORTERM",
  "TERM_PROGRAM",
  "TERM_PROGRAM_VERSION",
  "TERM_SESSION_ID",
  "WEZTERM_VERSION",
  "ITERM_PROFILE",
  "ITERM_PROFILE_NAME",
  "KITTY_WINDOW_ID",
  "KONSOLE_VERSION",
  "GNOME_TERMINAL_SCREEN",
  "VTE_VERSION",
  "WT_SESSION",
  "LC_TERMINAL",
  "LC_TERMINAL_VERSION",
  "ZELLIJ",
  "ZELLIJ_SESSION_NAME",
  "ZELLIJ_VERSION",
] as const;

/**
 * Shared container arg prefix: name and hardening.
 */
function buildBaseContainerArgs(name: string): string[] {
  return [
    "--name", `agentd-${name}`,
    ...HARDENING_FLAGS,
  ];
}

/** Container-side mount point for secret env files. */
const SECRETS_MOUNT_DIR = "/run/secrets";

/**
 * Mount secret env files as read-only volumes inside the container.
 * Throws if a file is missing — unless credentials exist (the
 * credential file provides auth, so the missing env file is harmless).
 */
function mountSecretFilesStrict(
  args: string[],
  scopes: string[],
  secretFilePath: (scope: string) => string,
  hasCredentials: boolean,
  missingHint: (path: string) => string,
  noAuthWarning: string,
): void {
  for (const scope of scopes) {
    const p = secretFilePath(scope);
    if (!existsSync(p)) {
      if (hasCredentials) {
        console.warn(`Warning: secret file not found: ${p} (using credential file instead)`);
        continue;
      }
      throw new Error(
        `Secret file not found: ${p}\n` + missingHint(p),
      );
    }
    args.push("-v", `${p}:${SECRETS_MOUNT_DIR}/${scope}.env:ro`);
  }
  if (scopes.length === 0 && !hasCredentials && noAuthWarning) {
    console.warn(noAuthWarning);
  }
}

/**
 * Generate bash lines that source each secret env file with auto-export.
 */
function secretSourceLines(scopes: string[]): string[] {
  return scopes.map(
    (scope) => `set -a; . ${SECRETS_MOUNT_DIR}/${scope}.env; set +a`,
  );
}

/**
 * Preserve tmux nesting information without depending on host-specific TERM entries
 * that may not exist in the container terminfo database.
 */
export function resolveContainerTerm(env: NodeJS.ProcessEnv = process.env): string {
  const term = env["TERM"] ?? "";
  if (env["TMUX"] || term.startsWith("tmux")) return "tmux-256color";
  if (term.startsWith("screen")) return "screen-256color";
  return "xterm-256color";
}

export function forwardedTerminalEnv(env: NodeJS.ProcessEnv = process.env): Array<[string, string]> {
  return FORWARDED_TERMINAL_ENV_VARS.flatMap((key) => {
    const value = env[key];
    return value ? [[key, value] as [string, string]] : [];
  });
}

function readHostTmuxOption(args: string[]): string {
  try {
    return execFileSync("tmux", args, { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

function warnIfHostTmuxMayBlockClipboard(): void {
  if (hasWarnedNestedTmuxClipboard || !process.env["TMUX"]) return;
  hasWarnedNestedTmuxClipboard = true;

  const setClipboard = readHostTmuxOption(["show", "-s", "-v", "set-clipboard"]);
  const allowPassthrough = readHostTmuxOption(["show", "-g", "-v", "allow-passthrough"]);
  const clipboardEnabled = setClipboard === "on";
  const passthroughEnabled = allowPassthrough === "on" || allowPassthrough === "all";
  if (clipboardEnabled || passthroughEnabled) return;

  console.warn(
    "Warning: host tmux is not forwarding clipboard escape sequences "
      + `(set-clipboard=${setClipboard || "unknown"}, allow-passthrough=${allowPassthrough || "unknown"}). `
      + "Nested agentd selections may stay inside tmux buffers only. "
      + "Add `set -s set-clipboard on` and/or `set -g allow-passthrough on` to your host ~/.tmux.conf.",
  );
}

/**
 * Bind a `docker run -p` spec to 127.0.0.1 unless it names a host IP.
 * Docker's default is 0.0.0.0, which exposes the agent's ports to the whole network.
 * "3000" → "127.0.0.1::3000", "8080:3000" → "127.0.0.1:8080:3000",
 * "0.0.0.0:8080:3000" and "[::1]:8080:3000" are unchanged.
 */
export function bindPortToLoopback(spec: string): string {
  if (spec.startsWith("[")) return spec;
  const colons = spec.split(":").length - 1;
  if (colons === 0) return `127.0.0.1::${spec}`;
  if (colons === 1) return `127.0.0.1:${spec}`;
  return spec;
}

/**
 * Parse `docker port` output into a display string, deduplicating IPv4/IPv6 entries.
 * Input:  "3000/tcp -> 0.0.0.0:49152\n3000/tcp -> [::]:49152"
 * Output: "3000→49152"
 */
/** Separator between container and host port in a resolvedPorts entry ("3000\u219249152"). */
export const PORT_MAPPING_ARROW = "\u2192";

export function parseDockerPortOutput(raw: string): string {
  const seen = new Set<string>();
  return raw.split("\n").map((line) => {
    const match = line.match(/^(\d+)\/\w+\s+->\s+.*:(\d+)$/);
    if (!match) return null;
    const entry = `${match[1]}${PORT_MAPPING_ARROW}${match[2]}`;
    if (seen.has(entry)) return null;
    seen.add(entry);
    return entry;
  }).filter(Boolean).join(", ");
}

/**
 * Shorten an absolute mount host path for statusbar display.
 * ~/code/my-project → my-project
 * /home/user/code/my-project → my-project
 * / → /
 */
export function shortenMountPath(hostPath: string): string {
  const name = basename(hostPath);
  return name || hostPath;  // basename("/") returns "", keep original
}

/**
 * Title shown by the host terminal (e.g. the Ghostty tab name) while attached.
 */
export function terminalTitle(label: string): string {
  return `agentd: ${label}`;
}

/**
 * Escape sequence to set the host terminal title, pushing the previous title
 * onto the terminal's title stack first so attach() can restore it on detach.
 * Uses OSC 2 (set window title) and XTWINOPS 22;2t (save title), both
 * supported by Ghostty and xterm-compatible terminals; unsupported terminals
 * ignore them harmlessly.
 */
export function setTitleSequence(title: string): string {
  return `\x1b[22;2t\x1b]2;${title}\x07`;
}

/** Restore the title saved by setTitleSequence (XTWINOPS 23;2t). */
export const RESTORE_TITLE_SEQUENCE = "\x1b[23;2t";

export function transcriptsMountArg(
  backend: AgentBackend,
  paths: Paths,
  key: string | undefined,
): string | undefined {
  if (!backend.transcriptsDir || !key) return undefined;
  return `${paths.transcriptsHostDir(key)}:${backend.transcriptsDir}`;
}

/** The container agent runs as uid 1000 (see container/Dockerfile.base). */
const CONTAINER_UID = 1000;

/**
 * Best-effort recursive chown of a freshly-copied transcript bucket to the
 * container uid so the agent can read and append to it. A no-op on the common
 * host-uid-1000 case; silently skipped where the host user can't chown to 1000
 * (macOS, non-root Linux), matching agentd's documented uid caveat.
 */
function chownToContainerUid(dir: string): void {
  try {
    chownSync(dir, CONTAINER_UID, CONTAINER_UID);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = join(dir, entry.name);
      chownSync(child, CONTAINER_UID, CONTAINER_UID);
      if (entry.isDirectory()) chownToContainerUid(child);
    }
  } catch {
    // Insufficient privilege to chown — leave ownership as-is.
  }
}

/**
 * Seed a fork's transcript bucket with an independent COPY of the source
 * session's transcript, so `resumeCommand` continues the conversation. The two
 * buckets diverge from here; they are never shared (concurrent appends to one
 * JSONL would corrupt both). Runs host-side before `docker create`.
 */
export function seedTranscriptDir(srcDir: string, destDir: string): void {
  if (!existsSync(srcDir)) {
    throw new Error(`--fork: source transcript dir not found: ${srcDir}`);
  }
  // Keep mtimes: `--continue` resumes the newest transcript, and a fresh copy
  // would give every file (e.g. a pre-/clear session) the same timestamp.
  cpSync(srcDir, destDir, { recursive: true, preserveTimestamps: true });
  chownToContainerUid(destDir);
}

/**
 * Build a diagnostic error message for a container that exited before tmux
 * came up. Includes exit code, Docker's own error if any, and the tail of
 * container logs (where entrypoint/startup failures surface).
 */
async function formatContainerExitError(containerId: string): Promise<string> {
  const [exit, logs] = await Promise.all([
    dockerInspectExit(containerId),
    dockerLogs(containerId),
  ]);
  const parts = ["Container exited before tmux started"];
  if (exit) {
    parts.push(`(exit ${exit.exitCode}${exit.error ? `: ${exit.error}` : ""})`);
  }
  let msg = parts.join(" ");
  if (logs) msg += `\n\nLast container output:\n${logs}`;
  msg += `\n\nRun 'docker logs ${containerId.slice(0, 12)}' for the full log.`;
  return msg;
}

export interface SessionManagerOptions {
  agentdHome: string;
}

export interface InteractiveOptions {
  name: string;
  backend: AgentBackend;
  mounts: string[];
  secrets: string[];
  ports: string[];
  model?: string | undefined;
  rm?: boolean | undefined;
  persona?: string | undefined;
  noPersona?: boolean | undefined;
  /**
   * Fork: transcriptsKey of a source session whose transcript is copied into
   * this new session's bucket before start, so the agent resumes it. When set,
   * the startup script uses `resumeCommand` instead of `startCommand`.
   */
  seedTranscriptsFromKey?: string | undefined;
}

export interface DryRunResult {
  dockerArgs: string[];
  script: string;
  theme?: string | undefined;
  transcriptsKey?: string | undefined;
  personaPath?: string | undefined;
}

export class SessionManager {
  private readonly paths: Paths;
  private readonly store: SessionStore;

  constructor(opts: SessionManagerOptions) {
    this.paths = createPaths(opts.agentdHome);
    this.store = new SessionStore(this.paths.stateFile);
  }

  /** A backend's credential-file host path (if any) and whether it exists. */
  private credentialState(backend: AgentBackend): { hostPath: string | undefined; exists: boolean } {
    const hostPath = backend.credentialHostPath?.(this.paths);
    return { hostPath, exists: hostPath ? existsSync(hostPath) : false };
  }

  /** Whether the given backend's credential file exists on the host. */
  hasCredentials(backend: AgentBackend): boolean {
    return this.credentialState(backend).exists;
  }

  /**
   * Build the docker create args and startup script for a session,
   * without executing anything. Generates a transcriptsKey when the backend
   * opts in so dry-run output matches what spawnInteractive would produce.
   */
  async buildSpawnCommand(opts: InteractiveOptions): Promise<DryRunResult> {
    const backend = opts.backend;
    const transcriptsKey =
      backend.transcriptsDir && process.env["AGENTD_NO_TRANSCRIPTS"] !== "1"
        ? randomUUID()
        : undefined;

    if (!await dockerImageExists(backend.dockerImage)) {
      throw new Error(
        `Docker image "${backend.dockerImage}" not found. Run "make build" first.`,
      );
    }

    const theme = await backend.hostTheme?.();
    const dockerArgs = [
      ...buildBaseContainerArgs(opts.name),
      "-e", `TERM=${resolveContainerTerm()}`,
    ];
    for (const [key, value] of forwardedTerminalEnv()) {
      dockerArgs.push("-e", `${key}=${value}`);
    }
    if (theme) dockerArgs.push("-e", `AGENTD_THEME=${theme}`);
    if (backend.containerEnv) {
      for (const [key, value] of Object.entries(backend.containerEnv)) {
        dockerArgs.push("-e", `${key}=${value}`);
      }
    }

    for (const mount of opts.mounts) {
      dockerArgs.push("-v", mount);
    }

    const transcriptsMount = transcriptsMountArg(backend, this.paths, transcriptsKey);
    if (transcriptsMount) dockerArgs.push("-v", transcriptsMount);

    for (const port of opts.ports) {
      dockerArgs.push("-p", bindPortToLoopback(port));
    }

    const { hostPath: credHostPath, exists: hasCreds } = this.credentialState(backend);
    mountSecretFilesStrict(
      dockerArgs, opts.secrets, this.paths.secretFile, hasCreds,
      (p) => backend.secretMissingHint(p), backend.noAuthWarning,
    );

    if (hasCreds && credHostPath && backend.credentialContainerPath) {
      dockerArgs.push("-v", `${credHostPath}:${backend.credentialContainerPath}:ro`);
    }

    // Global persona/instructions file (Claude global CLAUDE.md, Codex global
    // AGENTS.md). Mounted read-only like credentials; nothing is mounted unless
    // the user supplied a persona via --persona or ~/.agentd/persona/.
    const personaPath = backend.personaContainerPath
      ? resolvePersonaFile(
          { agent: backend.name, explicitPath: opts.persona, disabled: opts.noPersona },
          this.paths,
        )
      : undefined;
    if (personaPath && backend.personaContainerPath) {
      dockerArgs.push("-v", `${personaPath}:${backend.personaContainerPath}:ro`);
    }

    const mountInfo = opts.mounts
      .filter((m) => {
        const host = m.split(":")[0];
        return host != null && !host.startsWith("/tmp/") && !host.startsWith("/var/");
      })
      .map((m) => {
        const host = m.split(":")[0] as string;
        const display = shortenMountPath(host);
        return m.endsWith(":ro") ? `${display} (ro)` : display;
      })
      .join(", ");

    // Pass status bar context as env vars; set-statusbar.sh applies them inside the container.
    dockerArgs.push(
      "-e", `AGENTD_AGENT=${backend.name}`,
      "-e", `AGENTD_LABEL=${opts.name}`,
    );
    if (opts.rm) dockerArgs.push("-e", "AGENTD_RM=1");
    if (mountInfo) dockerArgs.push("-e", `AGENTD_MOUNTS=${mountInfo}`);

    const themeCmd = backend.applyThemeCommand?.();
    const entrypoint = [
      themeCmd ? `${themeCmd} &&` : null,
      "cd /workspace",
      "&& tmux new-session -d -s agent 'bash /tmp/agentd-cmd'",
      "&& bash /agentd/set-statusbar.sh",
      "&& while tmux has-session -t agent 2>/dev/null; do sleep 1; done",
    ].filter(Boolean).join(" ");

    dockerArgs.push(
      "--entrypoint", "bash",
      backend.dockerImage,
      "-c", entrypoint,
    );

    const preamble = credentialPreamble(backend);
    // A fork resumes the copied transcript; a fresh session starts clean.
    const agentCommand = opts.seedTranscriptsFromKey
      ? backend.resumeCommand(opts.model)
      : backend.startCommand(opts.model);
    const script = [
      `#!/bin/bash`,
      preamble,
      ...secretSourceLines(opts.secrets),
      agentCommand,
    ].join("\n");

    return { dockerArgs, script, theme, transcriptsKey, personaPath };
  }

  async spawnInteractive(
    opts: InteractiveOptions,
  ): Promise<{ containerId: string; transcriptsKey: string | undefined }> {
    const { dockerArgs, script, theme, transcriptsKey, personaPath } = await this.buildSpawnCommand(opts);

    if (transcriptsKey) {
      // The bucket must exist before dockerCreate: Docker auto-creates a missing
      // bind source as root, after which the agent UID can't write into it.
      const destDir = this.paths.transcriptsHostDir(transcriptsKey);
      if (opts.seedTranscriptsFromKey) {
        seedTranscriptDir(this.paths.transcriptsHostDir(opts.seedTranscriptsFromKey), destDir);
      } else {
        mkdirSync(destDir, { recursive: true });
      }
    }

    let containerId: string;
    try {
      containerId = await dockerCreate(dockerArgs);
    } catch (e) {
      if (transcriptsKey) {
        try {
          rmSync(this.paths.transcriptsHostDir(transcriptsKey), { recursive: true, force: true });
        } catch { /* best effort */ }
      }
      throw e;
    }

    await this.writeCmdFile(containerId, script);
    await dockerStart(containerId);

    const { hostPath: credPath, exists: hasCreds } = this.credentialState(opts.backend);

    // Save session immediately after start so the container is always
    // tracked in state.json — prevents ghost containers if later steps fail.
    this.saveSession({
      label: opts.name,
      agent: opts.backend.name,
      theme,
      containerId,
      transcriptsKey,
      startedAt: new Date().toISOString(),
      autoRemove: opts.rm ?? false,
      credential: hasCreds ? credPath : undefined,
      persona: personaPath,
      secrets: opts.secrets,
      model: opts.model ?? opts.backend.defaultModel,
      mounts: opts.mounts,
      ports: opts.ports,
      resolvedPorts: [],
    });

    await this.waitForTmux(containerId);
    if (opts.ports.length > 0) {
      const resolvedPorts = await this.writePortMappings(containerId);
      if (resolvedPorts) {
        const session = this.getSession(opts.name);
        if (session) {
          this.saveSession({ ...session, resolvedPorts });
        }
      }
    }

    return { containerId, transcriptsKey };
  }

  async cancel(label: string): Promise<void> {
    const session = this.getSession(label);
    if (session?.containerId) {
      try {
        await dockerRemove(session.containerId);
      } catch {
        // container may already be removed
      }
    }
    // The transcript bucket under ~/.agentd/transcripts/ is intentionally kept
    // on cancel (including --rm exits) so the session logs survive for later
    // tooling; remove it by hand if you don't want the data retained.
    this.removeSession(label);
  }

  async containerState(containerId: string): Promise<ContainerState> {
    return dockerInspectState(containerId);
  }

  async isContainerRunning(containerId: string): Promise<boolean> {
    return await this.containerState(containerId) === "running";
  }

  private async writeCmdFile(
    containerId: string,
    cmd: string,
  ): Promise<void> {
    // Try exec first (container running), fall back to docker cp (stopped)
    try {
      await dockerExec(containerId, [
        "bash", "-c",
        `echo '${cmd.replaceAll("'", "'\\''")}' > /tmp/agentd-cmd`,
      ]);
    } catch {
      const tmp = `/tmp/agentd-cmd-${containerId.slice(0, 12)}`;
      writeFileSync(tmp, cmd);
      await dockerCp(tmp, `${containerId}:/tmp/agentd-cmd`);
      unlinkSync(tmp);
    }
  }

  /**
   * Query actual host port mappings, write them into the container,
   * and refresh the statusbar so port info is visible.
   */
  private async writePortMappings(containerId: string): Promise<string[] | undefined> {
    const raw = await dockerPort(containerId);
    if (!raw) return undefined;
    const mapped = parseDockerPortOutput(raw);
    if (mapped) {
      try {
        await dockerExec(containerId, [
          "bash", "-c",
          `echo '${mapped}' > /tmp/agentd-ports && bash /agentd/set-statusbar.sh`,
        ]);
      } catch { /* best effort */ }
      return mapped.split(", ");
    }
    return undefined;
  }

  private async waitForTmux(containerId: string): Promise<void> {
    for (let i = 0; i < 30; i++) {
      try {
        await dockerExec(containerId, ["tmux", "has-session", "-t", "agent"]);
        return;
      } catch {
        // A transient inspect failure (e.g. daemon hiccup) shouldn't abort
        // startup — keep polling. Real exits surface on the next iteration.
        let state: ContainerState | undefined;
        try {
          state = await dockerInspectState(containerId);
        } catch { /* keep polling */ }
        if (state !== undefined && state !== "running") {
          throw new Error(await formatContainerExitError(containerId));
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    const logs = await dockerLogs(containerId);
    throw new Error(
      `tmux session did not start within 7.5s (could not confirm container state).${logs ? `\n\nLast container output:\n${logs}` : ""}`,
    );
  }

  async attach(label: string): Promise<void> {
    const session = this.getSession(label);
    if (!session?.containerId) {
      throw new Error(`No session found for: ${label}`);
    }

    const backend = getBackend(session.agent);

    // Auto-resume: if container is stopped, restart it
    const state = await this.containerState(session.containerId);
    if (state !== "running") {
      if (state === "missing") {
        throw new Error(
          `Container for "${label}" no longer exists. `
            + `Cancel and recreate: agentd cancel ${label}`,
        );
      }

      // Write resume command before restarting
      const preamble = credentialPreamble(backend);
      const lines = [
        `#!/bin/bash`,
        preamble,
        ...secretSourceLines(session.secrets ?? []),
        backend.resumeCommand(session.model),
      ];
      await this.writeCmdFile(session.containerId, lines.join("\n"));

      await dockerStart(session.containerId);
      await this.waitForTmux(session.containerId);

      // Docker reassigns ephemeral host ports on restart, so the value
      // baked into /tmp/agentd-ports (and resolvedPorts) at spawn time can
      // now be wrong. Re-query and refresh the statusbar on resume.
      if (session.ports.length > 0) {
        const resolvedPorts = await this.writePortMappings(session.containerId);
        if (resolvedPorts) {
          this.saveSession({ ...session, resolvedPorts });
        }
      }
    }

    // Name the host terminal tab after the session (e.g. Ghostty tab title).
    // tmux runs with set-titles off, so it won't clobber this for the session.
    process.stdout.write(setTitleSequence(terminalTitle(label)));

    try {
      warnIfHostTmuxMayBlockClipboard();
      dockerAttachSync(session.containerId);
    } finally {
      // Disable mouse modes, exit alternate screen, restore terminal title
      process.stdout.write(
        RESTORE_TITLE_SEQUENCE
        + "\x1b[?1049l"  // exit alternate screen buffer
        + "\x1b[?1000l"  // disable mouse click tracking
        + "\x1b[?1002l"  // disable mouse drag tracking
        + "\x1b[?1003l"  // disable all mouse motion tracking
        + "\x1b[?1006l"  // disable SGR mouse encoding
        + "\x1b[?25h",   // show cursor
      );
      try { execFileSync("stty", ["sane"], { stdio: "inherit" }); } catch {}
    }
  }

  saveSession(session: SessionState): void {
    this.store.save(session);
  }

  getSession(label: string): SessionState | undefined {
    return this.store.get(label);
  }

  removeSession(label: string): void {
    this.store.remove(label);
  }

  listSessions(): SessionState[] {
    return this.store.list();
  }

  /** Host directory holding a session's persisted transcripts (for the given key). */
  transcriptsHostDir(key: string): string {
    return this.paths.transcriptsHostDir(key);
  }
}
