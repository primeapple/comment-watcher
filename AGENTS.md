# Spec workflow

Read `docs/spec.md` before changing implementation or tests. Spec is source of truth for product behavior; follow it when implementation conflicts. Research notes are historical, not requirements.

Settle behavior changes in spec before implementing them. When commits are requested, keep spec and implementation in separate commits. Keep spec minimal: required behavior and constraints, not implementation plans or repetition.

## Development

- Use TDD: failing test, smallest passing change, refactor.
- Use Node's built-in test runner (`node:test`) and `node:assert/strict`.
- Before finishing, run:

```sh
npm test
npm run format
npm run lint
npm run typecheck
npm run format:check
```

## Git

Stage, commit or push only when explicitly requested.
