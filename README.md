# comment-watcher

Pi extension turning saved `AI!`/`AI?` source comments into requests in the active session. Inspired by Aider.

Requires Node.js 24 or newer and pi with project-trust and final-settlement APIs. Developed against pi 1.6.0.

## Try locally

```sh
npm ci
pi -e ./src/index.ts
```

Load the extension while working in the project you want to watch. In a trusted interactive session, run `/watch` to toggle watching on or off. Watching starts off; enabling it does not run existing comments until their files are saved.

```ts
const label = value.trim(); // handle null values AI!

// AI? why does this branch run twice
```

`AI!` asks for the smallest focused edit. `AI?` asks for an answer without edits; this is model guidance, not enforced read-only tool permissions. Markers are case-insensitive, at the start or whitespace-separated end of comment text. Contiguous same-prefix comment lines form the instruction block.

Saves wait until pi fully settles. Unchanged instructions are attempted once per session, including failed or canceled requests; edit the instruction and save to retry. Toggling watching does not reset this suppression.

Only safe project files are eligible, with built-in exclusions and the current root `.gitignore`. Prompts include bounded nearby context and are split at 60,000 UTF-8 bytes without truncating instructions. Marked comments and context go to pi's configured model: keep secrets out of them. Parsing is best-effort line-comment parsing, not a complete language lexer.

Pi reports asynchronous submission errors itself. If a submission never reaches agent startup and pi is idle after 30 seconds, watching stops with an error rather than retrying automatically.

See [the spec](docs/spec.md) for complete behavior and limits.

## Development

```sh
npm ci
npm test
npm run format
npm run lint
npm run typecheck
npm run format:check
```

## Acknowledgements

Based on [vedang/pi-watcher](https://github.com/vedang/pi-watcher) by Vedang Manerikar.
