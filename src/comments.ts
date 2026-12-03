export interface CommentRequest {
  action: "edit" | "question";
  line: number;
  instruction: string;
}

export function parseComments(
  source: string,
  filePath: string,
): CommentRequest[] {
  const python = /\.py[iw]?$/i.test(filePath);
  const javascript = /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(filePath);
  let quote = "";
  const comments = source.split("\n").map((line) => {
    const semicolon = !quote && /^\s*(;+)/.exec(line);
    if (semicolon) {
      return {
        prefix: semicolon[1],
        text: line.slice(semicolon[0].length).trim(),
      };
    }

    for (let index = 0; index < line.length; index++) {
      const character = line[index];
      if (quote) {
        if (character === "\\") index++;
        else if (line.startsWith(quote, index)) {
          index += quote.length - 1;
          quote = "";
        }
        continue;
      }
      if (character === '"' || character === "'" || character === "`") {
        quote =
          python &&
          character !== "`" &&
          line.startsWith(character.repeat(3), index)
            ? character.repeat(3)
            : character;
        index += quote.length - 1;
        continue;
      }
      if (character === "#") {
        return { prefix: "#", text: line.slice(index + 1).trim() };
      }
      if (
        line.startsWith("//", index) ||
        (!javascript && line.startsWith("--", index))
      ) {
        return {
          prefix: line.slice(index, index + 2),
          text: line.slice(index + 2).trim(),
        };
      }
    }
    return undefined;
  });

  const requests: CommentRequest[] = [];
  for (let index = 0; index < comments.length; index++) {
    const comment = comments[index];
    if (!comment) continue;
    const start = index;
    const block = [comment.text];
    while (true) {
      const next = comments[index + 1];
      if (!next || next.prefix !== comment.prefix) break;
      block.push(next.text);
      index++;
    }
    for (const [action, pattern] of [
      ["edit", /^AI!(?=\s|$)|\sAI!$/i],
      ["question", /^AI\?(?=\s|$)|\sAI\?$/i],
    ] as const) {
      const marker = block.findIndex((text) => pattern.test(text));
      if (marker !== -1) {
        requests.push({
          action,
          line: start + marker + 1,
          instruction: block.join("\n"),
        });
      }
    }
  }
  return requests;
}
