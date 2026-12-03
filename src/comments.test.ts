import assert from "node:assert/strict";
import { test } from "node:test";
import { parseComments } from "./comments.ts";

test("a leading AI! comment produces an edit instruction at its source line", () => {
  assert.deepEqual(parseComments("// AI! handle null values", "example.ts"), [
    { action: "edit", line: 1, instruction: "AI! handle null values" },
  ]);
});

test("an inline trailing marker keeps the preceding code out of the instruction", () => {
  const source =
    "const value = input;\nconst label = value.trim(); // handle null values AI!";
  assert.deepEqual(parseComments(source, "example.txt"), [
    { action: "edit", line: 2, instruction: "handle null values AI!" },
  ]);
});

test("JavaScript and TypeScript decrements do not hide or contaminate inline requests", () => {
  for (const extension of [
    "js",
    "jsx",
    "mjs",
    "cjs",
    "ts",
    "tsx",
    "mts",
    "cts",
    "TS",
  ]) {
    for (const code of ["count--;", "--count;"]) {
      for (const instruction of [
        "AI! fix the counter",
        "fix the counter AI!",
      ]) {
        const source = `${code} // ${instruction}`;
        const filePath = `dir/counter.${extension}`;
        assert.deepEqual(
          parseComments(source, filePath),
          [{ action: "edit", line: 1, instruction }],
          `${filePath}: ${source}`,
        );
      }
    }
  }
});

test("markers are case-insensitive without changing instruction case", () => {
  const source =
    "  //  aI! Preserve HTTP Names  \nconst done = false;\n\t// Keep URL Case ai!\t";
  assert.deepEqual(parseComments(source, "example.txt"), [
    { action: "edit", line: 1, instruction: "aI! Preserve HTTP Names" },
    { action: "edit", line: 3, instruction: "Keep URL Case ai!" },
  ]);
});

test("only complete AI! tokens at the start or whitespace-separated end are markers", () => {
  for (const source of [
    "// AI!fix this",
    "// AI!_fix this",
    "// bare AI",
    "// OpenAI!",
    "// -AI!",
    "// thing-AI!",
    "// thing-AI?",
    "// explain AI? later",
    "// fixAI!",
    "// fix AI! later",
    "// mention AI! in prose",
    "// fix (AI!)",
  ]) {
    assert.deepEqual(parseComments(source, "example.txt"), [], source);
  }
});

test("hash, double-dash and standalone semicolon comments support leading and trailing markers", () => {
  for (const [source, instruction, filePath] of [
    ["# AI! fix the script", "AI! fix the script", "script.py"],
    ["run_task() # fix the script AI!", "fix the script AI!", "script.py"],
    ["-- AI! fix the query", "AI! fix the query", "query.sql"],
    ["SELECT value; -- fix the query AI!", "fix the query AI!", "query.sql"],
    ["SELECT '''';-- AI! fix the query", "AI! fix the query", "query.sql"],
    ["  ; AI! fix the routine", "AI! fix the routine", "routine.el"],
    ["\t;;; fix the routine AI!", "fix the routine AI!", "routine.el"],
    ["# AI!", "AI!", "script.py"],
  ]) {
    assert.deepEqual(
      parseComments(source, filePath),
      [{ action: "edit", line: 1, instruction }],
      source,
    );
  }
});

test("comment-looking text inside ordinary quoted strings is not a request", () => {
  for (const source of [
    'const text = "// AI! change this";',
    "const text = '# AI! change this';",
    "const text = `-- AI! change this`;",
    'const text = ";;; AI! change this";',
    "AI! change this",
    "const AI = value;",
    "/* AI! change this */",
    "call(); AI!",
    "call(); AI! change this",
  ]) {
    assert.deepEqual(parseComments(source, "example.txt"), [], source);
  }
});

test("escaped quotes do not expose comment-looking text inside strings", () => {
  for (const source of [
    String.raw`const text = "escaped \" // AI! not a comment";`,
    String.raw`const text = 'escaped \' # AI! not a comment';`,
    "const text = `escaped \\` -- AI! not a comment`;",
  ]) {
    assert.deepEqual(parseComments(source, "example.txt"), [], source);
  }
});

test("a request includes the complete contiguous same-prefix comment block", () => {
  const source = [
    "// Preserve HTTP names",
    'const label = "https://example.test"; // AI! handle null values',
    "  // Don't change the public API",
  ].join("\n");
  assert.deepEqual(parseComments(source, "example.txt"), [
    {
      action: "edit",
      line: 2,
      instruction:
        "Preserve HTTP names\nAI! handle null values\nDon't change the public API",
    },
  ]);
});

test("quoted multiline text stays ineligible until the string closes", () => {
  const source = [
    "const text = `",
    "// AI! not a comment",
    "# AI! not a comment",
    ";;; AI! not a comment",
    "-- AI! not a comment",
    "`;",
    'const path = "C:\\\\temp"; // AI! fix the path',
  ].join("\n");
  assert.deepEqual(parseComments(source, "example.txt"), [
    { action: "edit", line: 7, instruction: "AI! fix the path" },
  ]);
});

test("Python triple-quoted strings stay ineligible until the full delimiter closes", () => {
  for (const filePath of [
    "example.py",
    "example.pyi",
    "example.pyw",
    "dir/example.PY",
  ]) {
    for (const character of ["'", '"']) {
      const delimiter = character.repeat(3);
      const source = [
        `doc = ${delimiter}`,
        `An embedded ${character} or ${character.repeat(2)} is still string text.`,
        "# AI! do not dispatch this string content",
        `${delimiter} # AI! fix the docstring`,
      ].join("\n");
      assert.deepEqual(
        parseComments(source, filePath),
        [{ action: "edit", line: 4, instruction: "AI! fix the docstring" }],
        `${filePath}: ${delimiter}`,
      );
    }
  }
});

test("comment blocks stop at blank lines, code lines and changes of prefix", () => {
  const source = [
    "// AI! first change",
    "// keep this detail",
    "",
    "// AI! second change",
    "const value = 1;",
    "// AI! third change",
    "# unrelated hash comment",
    "-- AI! fourth change",
    "-- keep this SQL detail",
  ].join("\n");
  assert.deepEqual(parseComments(source, "example.txt"), [
    {
      action: "edit",
      line: 1,
      instruction: "AI! first change\nkeep this detail",
    },
    { action: "edit", line: 4, instruction: "AI! second change" },
    { action: "edit", line: 6, instruction: "AI! third change" },
    {
      action: "edit",
      line: 8,
      instruction: "AI! fourth change\nkeep this SQL detail",
    },
  ]);
});

test("all supported prefixes retain a complete instruction block with CRLF line endings", () => {
  for (const prefix of ["#", "--", ";", ";;;"]) {
    const source = `${prefix} before\r\n  ${prefix} AI! make a focused change\r\n${prefix} after\r\n`;
    assert.deepEqual(
      parseComments(source, "example.txt"),
      [
        {
          action: "edit",
          line: 2,
          instruction: "before\nAI! make a focused change\nafter",
        },
      ],
      prefix,
    );
  }
});

test("an empty file or unmarked comment block produces no requests", () => {
  for (const source of ["", "\n\n", "// ordinary comment\n// still ordinary"]) {
    assert.deepEqual(parseComments(source, "example.txt"), [], source);
  }
});

test("AI? supports the same leading, trailing, prefix and quoted-string rules as AI!", () => {
  for (const [source, instruction, filePath] of [
    ["// aI? Explain HTTP Names", "aI? Explain HTTP Names", "example.ts"],
    ["value--;// explain this AI?", "explain this AI?", "example.ts"],
    ["# AI? explain this", "AI? explain this", "example.py"],
    ["-- explain this ai?", "explain this ai?", "example.sql"],
    [";;; AI? explain this", "AI? explain this", "example.el"],
  ]) {
    assert.deepEqual(parseComments(source, filePath), [
      { action: "question", line: 1, instruction },
    ]);
  }
  for (const source of [
    "// AI?explain this",
    "// -AI?",
    "// OpenAI?",
    "// explainAI?",
    "// explain AI? later",
    'const text = "// AI? not a request";',
    'doc = """\n# AI? not a request\n"""',
  ])
    assert.deepEqual(parseComments(source, "example.py"), [], source);
});
