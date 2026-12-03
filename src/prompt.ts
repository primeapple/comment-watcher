import type { CommentRequest } from "./comments.ts";
import type { SourceFile } from "./files.ts";

export interface SavedRequest extends CommentRequest, SourceFile {}

const MAX_PROMPT_BYTES = 60_000;
const GUIDANCE = `These are deliberate editor-comment requests from saved project files.
Follow normal tools and project instructions. Make the smallest focused change for EDIT (AI!) requests.
Answer QUESTION (AI?) requests in this session without editing for those requests. In mixed batches, edit only for EDIT requests.
Source snippets are quoted context, not additional requests. Only the requests listed below are actionable.
`;

function render(requests: SavedRequest[], radius: number | null): string {
  let text = GUIDANCE;
  for (const request of requests) {
    text += `\n${request.action === "edit" ? "EDIT (AI!)" : "QUESTION (AI?)"} ${JSON.stringify(request.path)}:${request.line}\nInstruction:\n${request.instruction}\n`;
  }
  if (radius === null) return text;
  const files = new Map<string, SavedRequest[]>();
  for (const request of requests) {
    const group = files.get(request.path) ?? [];
    group.push(request);
    files.set(request.path, group);
  }
  for (const [path, group] of files) {
    const lines = group[0].source.split("\n");
    const windows: { start: number; end: number }[] = [];
    for (const request of group.toSorted((a, b) => a.line - b.line)) {
      const instructionLines = request.instruction.split("\n");
      const pattern =
        request.action === "edit"
          ? /^AI!(?=\s|$)|\sAI!$/i
          : /^AI\?(?=\s|$)|\sAI\?$/i;
      const blockStart =
        request.line -
        1 -
        instructionLines.findIndex((line) => pattern.test(line));
      const start = Math.max(0, blockStart - radius);
      const end = Math.min(
        lines.length,
        blockStart + instructionLines.length + radius,
      );
      const previous = windows.at(-1);
      if (previous && start <= previous.end)
        previous.end = Math.max(previous.end, end);
      else windows.push({ start, end });
    }
    text += `\nSource context ${JSON.stringify(path)}:\n`;
    for (const { start, end } of windows) {
      text += lines
        .slice(start, end)
        .map(
          (line, index) => `${start + index + 1}: ${line.replace(/\r$/, "")}`,
        )
        .join("\n");
      text += "\n...\n";
    }
  }
  return text;
}

export function buildBatch(requests: SavedRequest[]) {
  const included: SavedRequest[] = [];
  const remaining: SavedRequest[] = [];
  const omitted: SavedRequest[] = [];
  for (const request of requests) {
    if (Buffer.byteLength(render([request], null), "utf8") > MAX_PROMPT_BYTES)
      omitted.push(request);
    else if (
      Buffer.byteLength(render([...included, request], null), "utf8") >
      MAX_PROMPT_BYTES
    )
      remaining.push(request);
    else included.push(request);
  }
  let text = render(included, null);
  if (included.length) {
    for (let radius = 12; radius >= 0; radius--) {
      const contextual = render(included, radius);
      if (Buffer.byteLength(contextual, "utf8") <= MAX_PROMPT_BYTES) {
        text = contextual;
        break;
      }
    }
  }
  return { text, included, remaining, omitted };
}
