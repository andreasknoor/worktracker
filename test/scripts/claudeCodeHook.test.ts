import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// The Claude Code hook installer (mac-tracker/scripts/install-claude-code-hook.sh):
// it edits the user's real ~/.claude/settings.json, so it must be idempotent,
// keep everything else in the file, back it up, and refuse a file it can't parse.

const script = join(__dirname, "../../mac-tracker/scripts/install-claude-code-hook.sh");
const EVENTS = ["UserPromptSubmit", "PreToolUse", "Stop"];

let dir: string;
let settings: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wtk-hook-"));
  settings = join(dir, "settings.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(...args: string[]) {
  return spawnSync("sh", [script, "--settings", settings, ...args], { encoding: "utf8" });
}
const read = () => JSON.parse(readFileSync(settings, "utf8"));
const backups = () => readdirSync(dir).filter((f) => f.startsWith("settings.json.bak-"));
const commandsOf = (groups: { hooks: { command: string }[] }[]) => groups.flatMap((g) => g.hooks.map((h) => h.command));

describe("install-claude-code-hook.sh", () => {
  it("creates the settings file when there is none", () => {
    const result = run();
    expect(result.status).toBe(0);
    const hooks = read().hooks;
    expect(Object.keys(hooks).sort()).toEqual([...EVENTS].sort());
    for (const event of EVENTS) {
      expect(hooks[event]).toHaveLength(1);
      expect(hooks[event][0].hooks[0].type).toBe("command");
    }
    expect(backups()).toEqual([]); // nothing to back up
  });

  it("keeps every other setting and hook, and backs the old file up", () => {
    const original = {
      model: "opus",
      permissions: { allow: ["Bash(ls:*)"] },
      hooks: {
        Stop: [{ matcher: "", hooks: [{ type: "command", command: "afplay /System/Library/Sounds/Pop.aiff" }] }],
        PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "echo edited" }] }],
      },
    };
    writeFileSync(settings, JSON.stringify(original, null, 2));

    expect(run().status).toBe(0);

    const updated = read();
    expect(updated.model).toBe("opus");
    expect(updated.permissions).toEqual(original.permissions);
    expect(updated.hooks.PostToolUse).toEqual(original.hooks.PostToolUse);
    expect(updated.hooks.Stop[0]).toEqual(original.hooks.Stop[0]); // the sound hook stays first and untouched
    expect(commandsOf(updated.hooks.Stop)).toHaveLength(2);
    expect(backups()).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, backups()[0]!), "utf8"))).toEqual(original);
  });

  it("is idempotent: a second run changes and backs up nothing", () => {
    run();
    const first = readFileSync(settings, "utf8");
    const result = run();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Already installed");
    expect(readFileSync(settings, "utf8")).toBe(first);
    expect(backups()).toEqual([]);
  });

  it("adds only the events that are still missing", () => {
    run();
    const partial = read();
    delete partial.hooks.PreToolUse;
    writeFileSync(settings, JSON.stringify(partial));

    expect(run().status).toBe(0);
    for (const event of EVENTS) expect(commandsOf(read().hooks[event])).toHaveLength(1);
  });

  it("--dry-run reports the change and writes nothing", () => {
    const result = run("--dry-run");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Would add the heartbeat hook to UserPromptSubmit");
    expect(existsSync(settings)).toBe(false);

    writeFileSync(settings, "{}");
    run("--dry-run");
    expect(readFileSync(settings, "utf8")).toBe("{}");
    expect(backups()).toEqual([]);
  });

  it("--uninstall removes exactly its own hooks and nothing else", () => {
    const sound = { matcher: "", hooks: [{ type: "command", command: "afplay /System/Library/Sounds/Pop.aiff" }] };
    writeFileSync(settings, JSON.stringify({ model: "opus", hooks: { Stop: [sound] } }));
    run();

    expect(run("--uninstall").status).toBe(0);

    const after = read();
    expect(after.model).toBe("opus");
    expect(after.hooks).toEqual({ Stop: [sound] });
  });

  it("--uninstall drops the hooks key it emptied, and is a no-op when not installed", () => {
    run();
    run("--uninstall");
    expect(read()).toEqual({});
    const again = run("--uninstall");
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("Not installed");
  });

  it("refuses a settings file that isn't valid JSON, leaving it untouched", () => {
    writeFileSync(settings, "{ not json");
    const result = run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("not valid JSON");
    expect(readFileSync(settings, "utf8")).toBe("{ not json");
    expect(backups()).toEqual([]);
  });

  it("refuses hooks of an unexpected shape", () => {
    writeFileSync(settings, JSON.stringify({ hooks: { Stop: "afplay" } }));
    expect(run().status).not.toBe(0);
    expect(read()).toEqual({ hooks: { Stop: "afplay" } });
  });

  it("rejects unknown options", () => {
    expect(run("--bogus").status).toBe(2);
  });
});

describe("the heartbeat hook command", () => {
  const installedCommand = (): string => {
    run();
    return read().hooks.Stop[0].hooks[0].command;
  };

  // The tracker reads <config folder>/claude-code-heartbeat, see FileHeartbeatSource.
  const heartbeat = (home: string) => join(home, "Library/Application Support/WorkTracker/claude-code-heartbeat");

  it("creates the heartbeat file, folder included, and exits 0", () => {
    const home = mkdtempSync(join(tmpdir(), "wtk-home-"));
    try {
      const result = spawnSync("sh", ["-c", installedCommand()], { env: { ...process.env, HOME: home }, encoding: "utf8" });
      expect(result.status).toBe(0);
      expect(existsSync(heartbeat(home))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("bumps the modification time of an existing heartbeat, which is what the tracker reads", () => {
    const home = mkdtempSync(join(tmpdir(), "wtk-home-"));
    try {
      const command = installedCommand();
      const env = { ...process.env, HOME: home };
      execFileSync("sh", ["-c", command], { env });
      const old = new Date(Date.now() - 3_600_000);
      utimesSync(heartbeat(home), old, old);

      execFileSync("sh", ["-c", command], { env });

      expect(Date.now() - statSync(heartbeat(home)).mtimeMs).toBeLessThan(60_000);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("still exits 0 when the heartbeat can't be written, so it never disturbs Claude Code", () => {
    const command = installedCommand();
    const result = spawnSync("sh", ["-c", command], { env: { ...process.env, HOME: "/nonexistent-home" }, encoding: "utf8" });
    expect(result.status).toBe(0);
  });
});
