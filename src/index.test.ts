import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mock, test, type TestContext } from "node:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionEvent,
  RegisteredCommand,
} from "@earendil-works/pi-coding-agent";

class Watcher extends EventEmitter {
  closed = false;
  closeError?: string;
  async close() {
    this.closed = true;
    if (this.closeError) throw new Error(this.closeError);
  }
}

const watchers: Watcher[] = [];
let nextStartup: "ready" | "error" | "wait" = "ready";
mock.module("@earendil-works/pi-coding-agent", {
  namedExports: { CONFIG_DIR_NAME: ".pi" },
});
mock.module("chokidar", {
  defaultExport: {
    watch() {
      const watcher = new Watcher();
      watchers.push(watcher);
      const startup = nextStartup;
      nextStartup = "ready";
      queueMicrotask(() => {
        if (startup === "error")
          watcher.emit("error", new Error("test watcher ENOSPC"));
        else if (startup === "ready") watcher.emit("ready");
      });
      return watcher;
    },
  },
});
const { default: commentWatcher } = await import("./index.ts");

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const cwd = mkdtempSync(join(tmpdir(), "comment-watcher-"));
  const commands = new Map<
    string,
    Omit<RegisteredCommand, "name" | "sourceInfo">
  >();
  const handlers = new Map<
    string,
    (event: ExtensionEvent, ctx: ExtensionContext) => unknown
  >();
  const notifications: { message: string; type: string }[] = [];
  const deliveries: string[] = [];
  const state = {
    idle: true,
    pending: false,
    trusted: true,
    mode: "tui",
    hasUI: true,
    noStart: false,
    deliveryError: undefined as string | undefined,
  };
  const ctx = {
    cwd,
    get mode() {
      return state.mode;
    },
    get hasUI() {
      return state.hasUI;
    },
    isIdle: () => state.idle,
    hasPendingMessages: () => state.pending,
    isProjectTrusted: () => state.trusted,
    ui: {
      notify(message: string, type: string) {
        notifications.push({ message, type });
      },
    },
  } as unknown as ExtensionCommandContext;
  const pi = {
    registerCommand(
      name: string,
      command: Omit<RegisteredCommand, "name" | "sourceInfo">,
    ) {
      commands.set(name, command);
    },
    on(
      name: string,
      handler: (event: ExtensionEvent, ctx: ExtensionContext) => unknown,
    ) {
      handlers.set(name, handler);
    },
    sendUserMessage(content: string, options?: unknown) {
      assert.equal(
        options,
        undefined,
        "watch requests must not steer or queue pi messages",
      );
      if (state.deliveryError) throw new Error(state.deliveryError);
      deliveries.push(content);
      if (!state.noStart) {
        state.idle = false;
        handlers.get("before_agent_start")?.(
          {
            type: "before_agent_start",
            messageType: "user",
            prompt: content,
          } as ExtensionEvent,
          ctx,
        );
      }
    },
  } as unknown as ExtensionAPI;
  commentWatcher(pi);
  const emit = async (event: ExtensionEvent) =>
    handlers.get(event.type)?.(event, ctx);
  const toggle = async (args = "") => {
    const command = commands.get("watch");
    assert.ok(command, "/watch must be registered");
    await command.handler(args, ctx);
  };
  const changed = (path: string) => watchers.at(-1)?.emit("change", path);
  const save = (path: string, source: string | Buffer) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), source);
    changed(path);
  };
  t.after(async () => {
    await emit({ type: "session_shutdown", reason: "quit" });
    rmSync(cwd, { recursive: true, force: true });
  });
  return {
    cwd,
    ctx,
    commands,
    state,
    notifications,
    deliveries,
    emit,
    toggle,
    save,
    changed,
  };
}

test("watching starts off and toggles without dispatching existing comments", async (t) => {
  const app = setup(t);
  const count = watchers.length;
  writeFileSync(join(app.cwd, "existing.ts"), "// AI! already here");
  assert.equal(watchers.length, count);
  await app.toggle();
  assert.deepEqual(app.notifications, [
    { message: "watching on", type: "info" },
  ]);
  t.mock.timers.tick(1000);
  assert.deepEqual(app.deliveries, []);
  await app.toggle();
  assert.equal(watchers.at(-1)?.closed, true);
  assert.equal(app.notifications.at(-1)?.message, "watching off");
});

test("save events are debounced into one focused batch of eligible files", async (t) => {
  const app = setup(t);
  await app.toggle();
  app.save("one.ts", "const label = value.trim(); // AI! handle null values\n");
  app.save("two.py", "# AI! Preserve HTTP Names\nvalue = 1\n");
  t.mock.timers.tick(299);
  assert.deepEqual(app.deliveries, []);
  t.mock.timers.tick(1);
  assert.equal(app.deliveries.length, 1);
  const prompt = app.deliveries[0];
  assert.match(prompt, /one\.ts.*1/);
  assert.match(prompt, /two\.py.*1/);
  assert.match(prompt, /AI! handle null values/);
  assert.match(prompt, /const label = value\.trim\(\)/);
  assert.match(prompt, /smallest focused change/i);
  assert.match(prompt, /project instructions/i);
});

test("unchanged instructions stay suppressed when code, line numbers, marker case or whitespace change", async (t) => {
  const app = setup(t);
  await app.toggle();
  app.save("one.ts", "// aI! Preserve HTTP Names");
  t.mock.timers.tick(300);
  app.save("one.ts", "\nconst value = 1;\n// AI!   Preserve  HTTP Names  ");
  t.mock.timers.tick(300);
  app.state.idle = true;
  await app.emit({ type: "agent_settled", aborted: false });
  assert.equal(app.deliveries.length, 1);
  app.save("one.ts", "// AI! Preserve URL Names");
  t.mock.timers.tick(300);
  assert.equal(app.deliveries.length, 2);
  assert.match(app.deliveries[1], /Preserve URL Names/);
});

test("a canceled watcher run reports failure and never retries an unchanged request", async (t) => {
  const app = setup(t);
  await app.toggle();
  app.save("one.ts", "// AI! handle null values");
  t.mock.timers.tick(300);
  app.state.idle = true;
  await app.emit({ type: "agent_settled", aborted: true });
  assert.match(app.notifications.at(-1)?.message ?? "", /cancel.*edit.*save/i);
  app.save("one.ts", "// AI! handle null values");
  t.mock.timers.tick(300);
  assert.equal(app.deliveries.length, 1);
});

test("terminal agent errors are reported only after final settlement", async (t) => {
  const app = setup(t);
  await app.toggle();
  app.save("one.ts", "// AI! handle null values");
  t.mock.timers.tick(300);
  await app.emit({
    type: "agent_before_settle",
    outcome: "error",
    entries: [],
    continue: false,
    context: {
      contextEntries: [],
      contextMessages: [],
      llmMessages: [],
      pendingMessages: [],
      canContinue: false,
    },
  });
  assert.equal(app.notifications.at(-1)?.message, "watching on");
  app.state.idle = true;
  await app.emit({ type: "agent_settled", aborted: false });
  assert.match(app.notifications.at(-1)?.message ?? "", /failed.*edit.*save/i);
});

test("AI? questions and AI! edits have distinct instructions in a mixed batch", async (t) => {
  const app = setup(t);
  await app.toggle();
  app.save(
    "question.ts",
    "// why does this run twice aI?\nconst value = run();",
  );
  app.save("edit.ts", "// AI! handle null values");
  t.mock.timers.tick(300);
  assert.equal(app.deliveries.length, 1);
  assert.match(app.deliveries[0], /QUESTION \(AI\?\) "question\.ts":1/);
  assert.match(app.deliveries[0], /EDIT \(AI!\) "edit\.ts":1/);
  assert.doesNotMatch(app.deliveries[0], /EDIT \(AI!\) "question\.ts"/);
  assert.match(app.deliveries[0], /without editing for those requests/);
});

test("a submission that never starts fails closed without an automatic retry", async (t) => {
  const app = setup(t);
  app.state.noStart = true;
  await app.toggle();
  app.save("one.ts", "// AI! handle null values");
  t.mock.timers.tick(300);
  t.mock.timers.tick(30_000);
  assert.equal(watchers.at(-1)?.closed, true);
  assert.match(
    app.notifications.at(-1)?.message ?? "",
    /delivery.*did not start.*watching off/i,
  );
  assert.equal(app.deliveries.length, 1);
  await app.toggle();
  app.save("one.ts", "// AI! handle null values");
  t.mock.timers.tick(300);
  assert.equal(app.deliveries.length, 1);
});

test("transformed input starts and settles normally before the next batch", async (t) => {
  const app = setup(t);
  app.state.noStart = true;
  await app.toggle();
  app.save("one.ts", "// AI! first instruction");
  t.mock.timers.tick(300);
  app.state.idle = false;
  await app.emit({
    type: "before_agent_start",
    messageType: "user",
    prompt: `Respond briefly: ${app.deliveries[0]}`,
  } as ExtensionEvent);
  app.save("two.ts", "// AI! next instruction");
  t.mock.timers.tick(300);
  assert.equal(app.deliveries.length, 1);
  app.state.noStart = false;
  app.state.idle = true;
  await app.emit({ type: "agent_settled", aborted: false });
  assert.equal(app.deliveries.length, 2);
  assert.match(app.deliveries[1], /next instruction/);
  app.state.idle = true;
  await app.emit({ type: "agent_settled", aborted: false });
  t.mock.timers.tick(30_000);
  assert.equal(watchers.at(-1)?.closed, false);
  assert.deepEqual(app.notifications, [
    { message: "watching on", type: "info" },
  ]);
});

test("queued requests are not delivered after project trust is revoked", async (t) => {
  const app = setup(t);
  await app.toggle();
  app.state.idle = false;
  app.save("one.ts", "// AI! handle null values");
  t.mock.timers.tick(300);
  app.state.trusted = false;
  app.state.idle = true;
  await app.emit({ type: "agent_settled", aborted: false });
  assert.deepEqual(app.deliveries, []);
  assert.match(app.notifications.at(-1)?.message ?? "", /trust/i);
});

test("context includes up to twelve lines around the complete instruction block", async (t) => {
  const app = setup(t);
  await app.toggle();
  const before = Array.from({ length: 13 }, (_, i) => `before_${i}()`);
  const block = [
    "// AI! handle null values",
    ...Array.from({ length: 21 }, (_, i) => `// detail ${i}`),
  ];
  const after = Array.from({ length: 13 }, (_, i) => `after_${i}()`);
  app.save("one.ts", [...before, ...block, ...after].join("\n"));
  t.mock.timers.tick(300);
  assert.match(app.deliveries[0], /"one\.ts":14/);
  assert.match(app.deliveries[0], /47: after_11\(\)/);
  assert.doesNotMatch(app.deliveries[0], /\n1: before_0\(\)/);
  assert.doesNotMatch(app.deliveries[0], /48: after_12\(\)/);
});

test("file selection rejects excluded, ignored, binary, unreadable and oversized sources but allows dotfiles and negations", async (t) => {
  const app = setup(t);
  writeFileSync(
    join(app.cwd, ".gitignore"),
    "ignored/*.ts\n!ignored/keep.ts\nfolder/\n!node_modules/secret.ts\n",
  );
  await app.toggle();
  for (const directory of [
    ".git",
    ".jj",
    ".pi",
    ".agents",
    "node_modules",
    "dist",
    "build",
    ".cache",
    "coverage",
  ]) {
    app.save(`nested/${directory}/secret.ts`, "// AI! EXCLUDED_SOURCE");
  }
  for (const name of [
    ".DS_Store",
    "editor.swp",
    "editor.swo",
    "backup~",
    "ignored/drop.ts",
    "folder/drop.ts",
  ]) {
    app.save(name, "// AI! EXCLUDED_SOURCE");
  }
  app.save("binary.ts", "// AI! EXCLUDED_SOURCE\0");
  app.save(
    "invalid.ts",
    Buffer.concat([
      Buffer.from("// AI! EXCLUDED_SOURCE\n"),
      Buffer.from([0xff]),
    ]),
  );
  app.save("large.ts", `// AI! EXCLUDED_SOURCE\n${"x".repeat(1_048_576)}`);
  app.save("unreadable.ts", "// AI! EXCLUDED_SOURCE");
  chmodSync(join(app.cwd, "unreadable.ts"), 0);
  mkdirSync(join(app.cwd, "directory.ts"));
  app.changed("directory.ts");
  app.changed("missing.ts");
  app.save(".hidden/eligible.ts", "// AI! INCLUDE_DOTFILE");
  app.save("ignored/keep.ts", "// AI! INCLUDE_NEGATION");
  t.mock.timers.tick(300);
  assert.equal(app.deliveries.length, 1);
  assert.match(app.deliveries[0], /INCLUDE_DOTFILE/);
  assert.match(app.deliveries[0], /INCLUDE_NEGATION/);
  assert.doesNotMatch(app.deliveries[0], /EXCLUDED_SOURCE/);
});

test("symlinks, symlink directories and paths outside CWD never become requests", async (t) => {
  const app = setup(t);
  const outside = mkdtempSync(join(tmpdir(), "comment-watcher-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, "secret.ts"), "// AI! OUTSIDE_SOURCE");
  symlinkSync(join(outside, "secret.ts"), join(app.cwd, "link.ts"));
  symlinkSync(outside, join(app.cwd, "linked-directory"));
  await app.toggle();
  for (const path of [
    "link.ts",
    "linked-directory/secret.ts",
    join(outside, "secret.ts"),
    "../outside.ts",
  ])
    app.changed(path);
  app.save("eligible.ts", "// AI! ELIGIBLE_SOURCE");
  t.mock.timers.tick(300);
  assert.equal(app.deliveries.length, 1);
  assert.match(app.deliveries[0], /ELIGIBLE_SOURCE/);
  assert.doesNotMatch(app.deliveries[0], /OUTSIDE_SOURCE/);
});

test("busy saves are freshly read after final settlement, not intermediate agent end", async (t) => {
  const app = setup(t);
  await app.toggle();
  app.state.idle = false;
  app.save("one.ts", "// AI! OLD_INSTRUCTION");
  t.mock.timers.tick(300);
  writeFileSync(
    join(app.cwd, "one.ts"),
    "\n// AI! CURRENT_INSTRUCTION\nconst current = 2;",
  );
  await app.emit({ type: "agent_end", messages: [] });
  assert.deepEqual(app.deliveries, []);
  app.state.idle = true;
  await app.emit({ type: "agent_settled", aborted: false });
  assert.equal(app.deliveries.length, 1);
  assert.match(app.deliveries[0], /"one\.ts":2/);
  assert.match(app.deliveries[0], /CURRENT_INSTRUCTION/);
  assert.match(app.deliveries[0], /const current = 2/);
  assert.doesNotMatch(app.deliveries[0], /OLD_INSTRUCTION/);
});

test("removed, newly ignored and symlink-replaced queued requests are discarded", async (t) => {
  const app = setup(t);
  await app.toggle();
  app.state.idle = false;
  app.save("removed.ts", "// AI! STALE_SOURCE");
  app.save("ignored.ts", "// AI! STALE_SOURCE");
  app.save("replaced.ts", "// AI! STALE_SOURCE");
  app.save("unmarked.ts", "// AI! STALE_SOURCE");
  t.mock.timers.tick(300);
  unlinkSync(join(app.cwd, "removed.ts"));
  writeFileSync(join(app.cwd, ".gitignore"), "ignored.ts\n");
  unlinkSync(join(app.cwd, "replaced.ts"));
  symlinkSync(join(app.cwd, "ignored.ts"), join(app.cwd, "replaced.ts"));
  writeFileSync(join(app.cwd, "unmarked.ts"), "// ordinary comment");
  app.state.idle = true;
  await app.emit({ type: "agent_settled", aborted: false });
  assert.deepEqual(app.deliveries, []);
  app.save("unmarked.ts", "// AI! STALE_SOURCE");
  t.mock.timers.tick(300);
  assert.equal(
    app.deliveries.length,
    1,
    "discarded requests must not be suppressed as attempted",
  );
});

test("unsafe root ignore rules block dispatch visibly until repaired", async (t) => {
  const app = setup(t);
  await app.toggle();
  symlinkSync(join(app.cwd, "one.ts"), join(app.cwd, ".gitignore"));
  app.save("one.ts", "// AI! handle null values");
  t.mock.timers.tick(300);
  assert.deepEqual(app.deliveries, []);
  assert.match(
    app.notifications.at(-1)?.message ?? "",
    /\.gitignore.*unsafe.*repair/i,
  );
  unlinkSync(join(app.cwd, ".gitignore"));
  app.save(".gitignore", "");
  t.mock.timers.tick(300);
  assert.equal(app.deliveries.length, 1);
});

test("suppression survives toggles, while unsent work and late watcher events do not", async (t) => {
  const app = setup(t);
  await app.toggle();
  const previous = watchers.at(-1);
  app.save("one.ts", "// AI! first instruction");
  t.mock.timers.tick(300);
  app.save("two.ts", "// AI! unsent instruction");
  await app.toggle();
  previous?.emit("change", "two.ts");
  t.mock.timers.tick(1000);
  app.state.idle = true;
  await app.emit({ type: "agent_settled", aborted: false });
  await app.toggle();
  previous?.emit("change", "two.ts");
  app.save("one.ts", "// AI! first instruction");
  t.mock.timers.tick(300);
  assert.equal(app.deliveries.length, 1);
  app.save("two.ts", "// AI! unsent instruction");
  t.mock.timers.tick(300);
  assert.equal(app.deliveries.length, 2);
});

test("session replacement starts off and discards the previous suppression ledger", async (t) => {
  const app = setup(t);
  await app.toggle();
  app.save("one.ts", "// AI! handle null values");
  t.mock.timers.tick(300);
  await app.emit({ type: "session_start", reason: "new" });
  assert.equal(watchers.at(-1)?.closed, true);
  app.state.idle = true;
  app.save("one.ts", "// AI! handle null values");
  t.mock.timers.tick(300);
  assert.equal(app.deliveries.length, 1);
  await app.toggle();
  app.save("one.ts", "// AI! handle null values");
  t.mock.timers.tick(300);
  assert.equal(app.deliveries.length, 2);
});

test("prompt splitting bounds UTF-8 bytes and revalidates unsent instructions", async (t) => {
  const app = setup(t);
  await app.toggle();
  const first = `AI! FIRST_${"é".repeat(15_000)}`;
  const second = `AI! SECOND_${"é".repeat(15_000)}`;
  app.save("one.ts", `// ${first}`);
  app.save("two.ts", `// ${second}`);
  t.mock.timers.tick(300);
  assert.equal(app.deliveries.length, 1);
  assert.ok(Buffer.byteLength(app.deliveries[0]) <= 60_000);
  assert.ok(app.deliveries[0].includes(first));
  assert.ok(!app.deliveries[0].includes(second));
  writeFileSync(join(app.cwd, "two.ts"), "// AI? CURRENT_QUESTION");
  app.state.idle = true;
  await app.emit({ type: "agent_settled", aborted: false });
  assert.equal(app.deliveries.length, 2);
  assert.match(app.deliveries[1], /QUESTION \(AI\?\) "two\.ts":1/);
  assert.doesNotMatch(app.deliveries[1], /SECOND_/);
  assert.ok(Buffer.byteLength(app.deliveries[1]) <= 60_000);
});

test("oversized instructions report a path-specific omission without truncation or suppression", async (t) => {
  const app = setup(t);
  await app.toggle();
  const source = `// AI! ${"é".repeat(30_000)}`;
  app.save("one.ts", source);
  t.mock.timers.tick(300);
  assert.deepEqual(app.deliveries, []);
  assert.match(
    app.notifications.at(-1)?.message ?? "",
    /one\.ts:1.*60,000.*shorten/,
  );
  const count = app.notifications.length;
  app.save("one.ts", source);
  t.mock.timers.tick(300);
  assert.equal(app.notifications.length, count + 1);
  app.save("one.ts", "// AI! shortened instruction");
  t.mock.timers.tick(300);
  assert.equal(app.deliveries.length, 1);
});

test("overlapping snippet windows are merged and files are never rewritten", async (t) => {
  const app = setup(t);
  await app.toggle();
  const source =
    "// AI! first instruction\nconst unique_context = 1;\n// AI? second instruction\n";
  app.save("one.ts", source);
  t.mock.timers.tick(300);
  assert.equal(
    app.deliveries[0].split("2: const unique_context = 1;").length - 1,
    1,
  );
  assert.equal(readFileSync(join(app.cwd, "one.ts"), "utf8"), source);
});

test("arguments and unsupported or untrusted sessions never enable watching", async (t) => {
  const app = setup(t);
  const initial = watchers.length;
  await app.toggle("start");
  assert.match(app.notifications.at(-1)?.message ?? "", /Usage: \/watch/);
  for (const mode of ["rpc", "json", "print"]) {
    app.state.mode = mode;
    await app.toggle();
  }
  app.state.mode = "tui";
  app.state.trusted = false;
  await app.toggle();
  assert.equal(watchers.length, initial);
  app.state.trusted = true;
  await app.toggle();
  await app.toggle("stop");
  assert.equal(watchers.at(-1)?.closed, false);
});

test("pending pi messages prevent dispatch even when the agent appears idle", async (t) => {
  const app = setup(t);
  await app.toggle();
  app.state.pending = true;
  app.save("one.ts", "// AI! handle null values");
  t.mock.timers.tick(300);
  assert.deepEqual(app.deliveries, []);
  app.state.pending = false;
  await app.emit({ type: "agent_settled", aborted: false });
  assert.equal(app.deliveries.length, 1);
});

test("synchronous delivery failure reports an error and requires an instruction edit to retry", async (t) => {
  const app = setup(t);
  await app.toggle();
  app.state.deliveryError = "test delivery rejected";
  app.save("one.ts", "// AI! first instruction");
  t.mock.timers.tick(300);
  assert.match(
    app.notifications.at(-1)?.message ?? "",
    /delivery rejected.*edit.*save/i,
  );
  app.state.deliveryError = undefined;
  app.save("one.ts", "// AI! first instruction");
  t.mock.timers.tick(300);
  assert.deepEqual(app.deliveries, []);
  app.save("one.ts", "// AI! corrected instruction");
  t.mock.timers.tick(300);
  assert.equal(app.deliveries.length, 1);
});

test("successful retry and continuation settlement do not report intermediate errors", async (t) => {
  const app = setup(t);
  await app.toggle();
  app.save("one.ts", "// AI! first instruction");
  t.mock.timers.tick(300);
  app.save("two.ts", "// AI! next instruction");
  t.mock.timers.tick(300);
  for (const outcome of ["error", "completed"] as const) {
    await app.emit({
      type: "agent_before_settle",
      outcome,
      entries: [],
      continue: outcome === "error",
      context: {
        contextEntries: [],
        contextMessages: [],
        llmMessages: [],
        pendingMessages: [],
        canContinue: true,
      },
    });
    await app.emit({ type: "agent_end", messages: [] });
    assert.equal(app.deliveries.length, 1);
  }
  app.state.idle = true;
  await app.emit({ type: "agent_settled", aborted: false });
  assert.equal(app.deliveries.length, 2);
  assert.deepEqual(app.notifications, [
    { message: "watching on", type: "info" },
  ]);
});

test("ignored saves do not postpone an eligible request's debounce", async (t) => {
  const app = setup(t);
  writeFileSync(join(app.cwd, ".gitignore"), "ignored.ts\n");
  await app.toggle();
  app.save("one.ts", "// AI! eligible instruction");
  t.mock.timers.tick(150);
  app.save("ignored.ts", "// AI! ignored source");
  t.mock.timers.tick(150);
  assert.equal(app.deliveries.length, 1);
  assert.match(app.deliveries[0], /eligible instruction/);
  assert.doesNotMatch(app.deliveries[0], /ignored source/);
});

test("saves ignored at save time do not become queued requests when rules change", async (t) => {
  const app = setup(t);
  writeFileSync(join(app.cwd, ".gitignore"), "ignored.ts\n");
  await app.toggle();
  app.state.idle = false;
  app.save("ignored.ts", "// AI! ignored source");
  t.mock.timers.tick(300);
  app.save(".gitignore", "");
  t.mock.timers.tick(300);
  app.state.idle = true;
  await app.emit({ type: "agent_settled", aborted: false });
  assert.deepEqual(app.deliveries, []);
  app.save("ignored.ts", "// AI! ignored source\nconst saved = true;");
  t.mock.timers.tick(300);
  assert.equal(app.deliveries.length, 1);
  assert.match(app.deliveries[0], /ignored source/);
});

test("non-interactive errors stay visible when pi's UI methods are unavailable", async (t) => {
  const app = setup(t);
  app.state.mode = "print";
  app.state.hasUI = false;
  const errors: string[] = [];
  t.mock.method(process.stderr, "write", (text: string) => {
    errors.push(text);
    return true;
  });
  await app.toggle();
  assert.match(errors.join(""), /watch requires a trusted interactive project/);
});

test("toggling off and on cannot overlap a submission still waiting for pi to start", async (t) => {
  const app = setup(t);
  app.state.noStart = true;
  await app.toggle();
  app.save("one.ts", "// AI! first instruction");
  t.mock.timers.tick(300);
  await app.toggle();
  await app.toggle();
  app.save("one.ts", "// AI! next instruction");
  t.mock.timers.tick(300);
  assert.equal(app.deliveries.length, 1);
  t.mock.timers.tick(30_000);
  assert.equal(watchers.at(-1)?.closed, true);
});

test("startup failure stays off and never confirms watching on", async (t) => {
  const app = setup(t);
  nextStartup = "error";
  await app.toggle();
  assert.equal(watchers.at(-1)?.closed, true);
  assert.deepEqual(
    app.notifications.map((notice) => notice.type),
    ["error"],
  );
  assert.match(app.notifications[0].message, /ENOSPC/);
  await app.toggle();
  assert.equal(app.notifications.at(-1)?.message, "watching on");
});

test("disabling during startup cancels readiness and ignores late callbacks", async (t) => {
  const app = setup(t);
  nextStartup = "wait";
  const enabling = app.toggle();
  const previous = watchers.at(-1);
  assert.deepEqual(app.notifications, []);
  await app.toggle();
  await enabling;
  previous?.emit("ready");
  app.save("one.ts", "// AI! late instruction");
  previous?.emit("change", "one.ts");
  t.mock.timers.tick(1000);
  assert.deepEqual(app.notifications, [
    { message: "watching off", type: "info" },
  ]);
  assert.deepEqual(app.deliveries, []);
});

test("runtime watcher errors close resources and discard queued saves", async (t) => {
  const app = setup(t);
  await app.toggle();
  app.state.idle = false;
  app.save("one.ts", "// AI! pending instruction");
  watchers.at(-1)?.emit("error", new Error("test watcher failure"));
  assert.equal(watchers.at(-1)?.closed, true);
  assert.match(app.notifications.at(-1)?.message ?? "", /watcher failure/);
  app.state.idle = true;
  await app.emit({ type: "agent_settled", aborted: false });
  t.mock.timers.tick(1000);
  assert.deepEqual(app.deliveries, []);
});

test("a file exactly at the byte limit remains eligible", async (t) => {
  const app = setup(t);
  await app.toggle();
  const prefix = "// AI! exact size\n";
  app.save(
    "one.ts",
    prefix + "x".repeat(1_048_576 - Buffer.byteLength(prefix)),
  );
  t.mock.timers.tick(300);
  assert.equal(app.deliveries.length, 1);
  assert.match(app.deliveries[0], /AI! exact size/);
  assert.ok(Buffer.byteLength(app.deliveries[0]) <= 60_000);
});

test("unsafe ignore rules are reported before startup can confirm watching on", async (t) => {
  const app = setup(t);
  app.save("one.ts", "// AI! handle null values");
  symlinkSync(join(app.cwd, "one.ts"), join(app.cwd, ".gitignore"));
  const initial = watchers.length;
  await app.toggle();
  assert.equal(watchers.length, initial);
  assert.match(app.notifications.at(-1)?.message ?? "", /\.gitignore.*unsafe/);
  assert.equal(app.notifications.at(-1)?.type, "error");
});

test("unsafe ignore rules block saves visibly without escaping filesystem callbacks", async (t) => {
  const app = setup(t);
  await app.toggle();
  writeFileSync(join(app.cwd, ".gitignore"), Buffer.from([0xff]));
  const count = app.notifications.length;
  app.save("one.ts", "// AI! handle null values");
  app.changed("one.ts");
  app.changed("one.ts");
  t.mock.timers.tick(300);
  assert.deepEqual(app.deliveries, []);
  assert.match(
    app.notifications.at(-1)?.message ?? "",
    /\.gitignore.*unsafe.*repair/,
  );
  assert.equal(app.notifications.length, count + 1);
  app.save(".gitignore", "");
  t.mock.timers.tick(300);
  assert.equal(app.deliveries.length, 1);
});

test("close failure is visible but still cancels queued work and late events", async (t) => {
  const app = setup(t);
  await app.toggle();
  const previous = watchers.at(-1);
  assert.ok(previous);
  previous.closeError = "test close failure";
  app.save("one.ts", "// AI! pending instruction");
  await app.toggle();
  previous.emit("change", "one.ts");
  t.mock.timers.tick(1000);
  assert.deepEqual(app.deliveries, []);
  assert.ok(
    app.notifications.some(
      (notice) =>
        /close failure/.test(notice.message) && notice.type === "error",
    ),
  );
});
