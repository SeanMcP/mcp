# Project Conventions

- Always use `pnpm` for package management, linking (`pnpm add -g link:.`), and scripts (`pnpm test`, `pnpm start`). Do not use `npm`, `yarn`, or `bun`.
- Keep TypeScript compatible with Node's native type-stripping (`erasableSyntaxOnly: true`, explicit `.ts` extensions).
- **Reproduce bugs in a test before fixing:** Whenever it is at all reasonable, write a failing test that reproduces the reported issue first, then implement the fix and verify that the test passes.

