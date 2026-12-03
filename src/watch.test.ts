import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionEvent,
  RegisteredCommand,
} from "@earendil-works/pi-coding-agent";

mock.module("@earendil-works/pi-coding-agent", {
  namedExports: { CONFIG_DIR_NAME: ".pi" },
});
const { default: commentWatcher } = await import("./index.ts");

async function waitFor(predicate: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(
      Date.now() < deadline,
      "timed out waiting for a live watcher delivery",
    );
    await delay(25);
  }
}

test("live watching handles atomic saves and current ignore rules without startup replay or source cleanup", {
  timeout: 15_000,
}, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "comment-watcher-live-"));
  const handlers = new Map<
    string,
    (event: ExtensionEvent, ctx: ExtensionContext) => unknown
  >();
  let command: Omit<RegisteredCommand, "name" | "sourceInfo"> | undefined;
  let idle = true;
  const deliveries: string[] = [];
  const notifications: string[] = [];
  const ctx = {
    cwd,
    mode: "tui",
    hasUI: true,
    isIdle: () => idle,
    hasPendingMessages: () => false,
    isProjectTrusted: () => true,
    ui: {
      notify(message: string) {
        notifications.push(message);
      },
    },
  } as unknown as ExtensionCommandContext;
  const pi = {
    on(
      name: string,
      handler: (event: ExtensionEvent, ctx: ExtensionContext) => unknown,
    ) {
      handlers.set(name, handler);
    },
    registerCommand(
      name: string,
      value: Omit<RegisteredCommand, "name" | "sourceInfo">,
    ) {
      assert.equal(name, "watch");
      command = value;
    },
    sendUserMessage(text: string, options?: unknown) {
      assert.equal(options, undefined);
      deliveries.push(text);
      idle = false;
      handlers.get("before_agent_start")?.(
        {
          type: "before_agent_start",
          messageType: "user",
          prompt: text,
        } as ExtensionEvent,
        ctx,
      );
    },
  } as unknown as ExtensionAPI;
  commentWatcher(pi);
  t.after(async () => {
    await handlers.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      ctx,
    );
    rmSync(cwd, { recursive: true, force: true });
  });
  writeFileSync(join(cwd, "existing.ts"), "// AI! EXISTING_INSTRUCTION");
  writeFileSync(join(cwd, "ignored.ts"), "// AI! ROOT_IGNORE_UNTIL_SAVED\n");
  writeFileSync(join(cwd, ".gitignore"), "ignored/\nignored.ts\n");
  assert.ok(command);
  await command.handler("", ctx);
  assert.equal(notifications.at(-1), "watching on");
  await delay(600);
  assert.deepEqual(deliveries, []);

  writeFileSync(
    join(cwd, "atomic~"),
    "// AI? explain this branch\nconst value = run();\n",
  );
  renameSync(join(cwd, "atomic~"), join(cwd, "question.ts"));
  await waitFor(() => deliveries.length === 1);
  assert.match(deliveries[0], /QUESTION \(AI\?\) "question\.ts":1/);
  assert.doesNotMatch(deliveries[0], /EXISTING_INSTRUCTION/);

  writeFileSync(
    join(cwd, "question.ts"),
    "\n// ai?  explain this branch\nconst value = runTwice();\n",
  );
  await delay(600);
  idle = true;
  await handlers.get("agent_settled")?.(
    { type: "agent_settled", aborted: false },
    ctx,
  );
  await delay(600);
  assert.equal(deliveries.length, 1);

  mkdirSync(join(cwd, "ignored"));
  writeFileSync(
    join(cwd, "ignored", "source.ts"),
    "// AI! IGNORE_UNTIL_SAVED\n",
  );
  await delay(700);
  assert.equal(deliveries.length, 1);
  writeFileSync(join(cwd, ".gitignore"), "");
  await delay(700);
  assert.equal(
    deliveries.length,
    1,
    "unignoring is not a save of the marked source file",
  );
  writeFileSync(
    join(cwd, "ignored", "source.ts"),
    "// AI! IGNORE_UNTIL_SAVED\nconst saved = true;\n",
  );
  await waitFor(() => deliveries.length === 2);
  assert.match(deliveries[1], /IGNORE_UNTIL_SAVED/);
  assert.doesNotMatch(deliveries[1], /ROOT_IGNORE_UNTIL_SAVED/);

  idle = true;
  await handlers.get("agent_settled")?.(
    { type: "agent_settled", aborted: false },
    ctx,
  );
  writeFileSync(
    join(cwd, "ignored.ts"),
    "// AI! ROOT_IGNORE_UNTIL_SAVED\nconst saved = true;\n",
  );
  await waitFor(() => deliveries.length === 3);
  assert.match(deliveries[2], /ROOT_IGNORE_UNTIL_SAVED/);

  await command.handler("", ctx);
  assert.equal(notifications.at(-1), "watching off");
  writeFileSync(join(cwd, "existing.ts"), "// AI! NOT_WATCHED\n");
  await delay(700);
  assert.equal(deliveries.length, 3);
});

test("live saves wait for write stabilization before the dispatch debounce", {
  timeout: 10_000,
}, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "comment-watcher-staged-"));
  const handlers = new Map<
    string,
    (event: ExtensionEvent, ctx: ExtensionContext) => unknown
  >();
  let command: RegisteredCommand["handler"] | undefined;
  const deliveries: { text: string; time: number }[] = [];
  const ctx = {
    cwd,
    mode: "tui",
    hasUI: true,
    isIdle: () => true,
    hasPendingMessages: () => false,
    isProjectTrusted: () => true,
    ui: { notify() {} },
  } as unknown as ExtensionCommandContext;
  commentWatcher({
    on(
      name: string,
      handler: (event: ExtensionEvent, ctx: ExtensionContext) => unknown,
    ) {
      handlers.set(name, handler);
    },
    registerCommand(_name: string, value: RegisteredCommand) {
      command = value.handler;
    },
    sendUserMessage(text: string) {
      deliveries.push({ text, time: performance.now() });
    },
  } as unknown as ExtensionAPI);
  t.after(async () => {
    await handlers.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      ctx,
    );
    rmSync(cwd, { recursive: true, force: true });
  });
  assert.ok(command);
  await command("", ctx);
  let source = "// AI! STAGED_INSTRUCTION\n";
  const path = join(cwd, "staged.ts");
  writeFileSync(path, source);
  for (let part = 0; part < 4; part++) {
    await delay(120);
    assert.deepEqual(
      deliveries,
      [],
      "ongoing writes must not dispatch partial source",
    );
    source += `const part${part} = ${part};\n`;
    writeFileSync(path, source);
  }
  const lastWrite = performance.now();
  await waitFor(() => deliveries.length === 1);
  assert.ok(
    deliveries[0].time - lastWrite >= 450,
    "delivery must wait for stabilization and then the 300 ms debounce",
  );
  assert.match(deliveries[0].text, /const part3 = 3;/);
});
