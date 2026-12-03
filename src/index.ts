import {
  CONFIG_DIR_NAME,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import chokidar, { type FSWatcher } from "chokidar";
import { parseComments } from "./comments.ts";
import { ProjectFiles } from "./files.ts";
import { buildBatch, type SavedRequest } from "./prompt.ts";

function notify(
  ctx: ExtensionContext,
  message: string,
  type: "info" | "error",
) {
  if (ctx.hasUI) ctx.ui.notify(message, type);
  else process.stderr.write(`comment-watcher: ${message}\n`);
}

export default function commentWatcher(pi: ExtensionAPI): void {
  let watcher: FSWatcher | undefined;
  let generation = 0;
  let cancelStartup: (() => void) | undefined;
  let context: ExtensionContext | undefined;
  let files: ProjectFiles | undefined;
  let ready = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: { started: boolean; terminalError: boolean } | undefined;
  let handoffTimer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Set<string>();
  const attempted = new Set<string>();

  function key(request: SavedRequest) {
    const instruction = request.instruction
      .replace(/^AI[!?](?=\s|$)|(?<=\s)AI[!?]$/gim, (marker) =>
        marker.toUpperCase(),
      )
      .replace(/\s+/g, " ")
      .trim();
    return JSON.stringify([request.path, request.action, instruction]);
  }

  function monitorHandoff() {
    const flight = inFlight;
    if (!flight || flight.started || !watcher || !ready) return;
    const id = generation;
    // Pi reports async submission errors itself but provides no delivery-result callback.
    const checkHandoff = () => {
      handoffTimer = undefined;
      if (
        generation !== id ||
        inFlight !== flight ||
        flight.started ||
        !context
      )
        return;
      if (!context.isIdle()) {
        handoffTimer = setTimeout(checkHandoff, 30_000);
        return;
      }
      notify(
        context,
        "Comment delivery did not start; watching off. Check pi's model, authentication and input extensions; edit the instruction and save to retry.",
        "error",
      );
      inFlight = undefined;
      void stop();
    };
    handoffTimer = setTimeout(checkHandoff, 30_000);
  }

  function flush() {
    if (
      !watcher ||
      !ready ||
      timer ||
      inFlight ||
      !context ||
      !files ||
      !context.isIdle() ||
      context.hasPendingMessages()
    )
      return;
    if (
      context.mode !== "tui" ||
      !context.hasUI ||
      !context.isProjectTrusted?.()
    ) {
      notify(
        context,
        "Watching off: project must remain trusted and interactive.",
        "error",
      );
      void stop();
      return;
    }
    const paths = [...pending];
    const requests = new Map<string, SavedRequest>();
    try {
      for (const path of paths) {
        const file = files.read(path);
        if (file)
          for (const request of parseComments(file.source, file.path)) {
            const saved: SavedRequest = { ...file, ...request };
            const identity = key(saved);
            if (!attempted.has(identity) && !requests.has(identity))
              requests.set(identity, saved);
          }
      }
    } catch (error) {
      notify(context, `Could not dispatch comments: ${String(error)}`, "error");
      return;
    }
    pending.clear();
    const batch = buildBatch([...requests.values()]);
    for (const request of batch.remaining) pending.add(request.path);
    for (const request of batch.omitted)
      notify(
        context,
        `${request.path}:${request.line}: instruction exceeds the 60,000-byte prompt limit; shorten it and save again.`,
        "error",
      );
    if (!batch.included.length) return;
    const flight = { started: false, terminalError: false };
    inFlight = flight;
    for (const request of batch.included) attempted.add(key(request));
    try {
      pi.sendUserMessage(batch.text);
      monitorHandoff();
    } catch (error) {
      inFlight = undefined;
      notify(
        context,
        `Could not deliver comments: ${String(error)}; edit the instruction and save to retry.`,
        "error",
      );
      if (pending.size) schedule();
    }
  }

  function schedule() {
    if (timer) clearTimeout(timer);
    const id = generation;
    timer = setTimeout(() => {
      timer = undefined;
      if (generation === id) flush();
    }, 300);
  }

  async function stop() {
    const id = ++generation;
    const closingContext = context;
    ready = false;
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (handoffTimer) clearTimeout(handoffTimer);
    handoffTimer = undefined;
    pending.clear();
    cancelStartup?.();
    cancelStartup = undefined;
    const previous = watcher;
    watcher = undefined;
    try {
      await previous?.close();
    } catch (error) {
      const message = `Could not close filesystem watcher: ${String(error)}; watching is off. Restart pi if filesystem watching continues.`;
      if (closingContext && generation === id)
        notify(closingContext, message, "error");
      else process.stderr.write(`comment-watcher: ${message}\n`);
    }
  }

  function reset() {
    attempted.clear();
    inFlight = undefined;
    context = undefined;
    files = undefined;
    return stop();
  }

  pi.on("session_start", reset);
  pi.on("session_shutdown", reset);
  pi.on("before_agent_start", (event) => {
    // Input handlers may transform the submitted prompt before startup.
    if (inFlight && !inFlight.started && event.messageType === "user") {
      inFlight.started = true;
      if (handoffTimer) clearTimeout(handoffTimer);
      handoffTimer = undefined;
    }
  });
  pi.on("agent_before_settle", (event) => {
    if (inFlight?.started) inFlight.terminalError = event.outcome === "error";
  });
  pi.on("agent_settled", (event, ctx) => {
    context = ctx;
    if (inFlight && !inFlight.started) return;
    if (inFlight && (event.aborted || inFlight.terminalError))
      notify(
        ctx,
        `Comment request ${event.aborted ? "canceled" : "failed"}; edit the instruction and save to retry.`,
        "error",
      );
    inFlight = undefined;
    flush();
  });
  pi.registerCommand("watch", {
    description: "Toggle saved AI! and AI? comment requests",
    handler: async (args, ctx) => {
      if (args.trim()) {
        notify(ctx, "Usage: /watch", "error");
        return;
      }
      if (watcher) {
        await stop();
        notify(ctx, "watching off", "info");
        return;
      }
      if (ctx.mode !== "tui" || !ctx.hasUI || !ctx.isProjectTrusted?.()) {
        notify(ctx, "/watch requires a trusted interactive project.", "error");
        return;
      }
      const id = ++generation;
      try {
        files = new ProjectFiles(ctx.cwd, CONFIG_DIR_NAME);
        context = ctx;
        const selection = files;
        const current = chokidar.watch(files.root, {
          cwd: files.root,
          ignored: (path) => generation !== id || !selection.watchable(path),
          ignoreInitial: true,
          followSymlinks: false,
          atomic: true,
          awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 50 },
          ignorePermissionErrors: true,
        });
        watcher = current;
        const saved = (path: string) => {
          if (generation !== id || !ready) return;
          pending.add(path);
          try {
            if (path !== ".gitignore" && !selection.read(path)) {
              pending.delete(path);
              return;
            }
          } catch {
            // Retain saves blocked by unsafe ignore rules for dispatch to report and revalidate.
          }
          schedule();
        };
        current.on("add", saved).on("change", saved);
        current.on("unlink", (path) => {
          if (generation !== id || !ready) return;
          pending.delete(path);
          if (path === ".gitignore" && pending.size) schedule();
        });
        const started = await new Promise<boolean>((resolve) => {
          cancelStartup = () => resolve(false);
          current.once("ready", () => resolve(true));
          current.on("error", (error) => {
            if (generation !== id) return;
            notify(ctx, `Could not watch project: ${String(error)}`, "error");
            void stop();
            resolve(false);
          });
        });
        if (started && generation === id) {
          ready = true;
          cancelStartup = undefined;
          monitorHandoff();
          notify(ctx, "watching on", "info");
        }
      } catch (error) {
        if (generation !== id) return;
        await stop();
        notify(ctx, `Could not watch project: ${String(error)}`, "error");
      }
    },
  });
}
