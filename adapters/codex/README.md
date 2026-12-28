# Industrial development mode for Codex

This directory is the Codex adapter. The shared core is in the repository's `packages/core/`; the DeepSeek Harness adapter is separately located at `../harness/`.

It provides the Codex plugin manifest, the contract-first skill, and a `PreToolUse` hook that delegates path and write-operation decisions to the shared core. The hook reads `.codex/industrial-development-contract.json` from the active workspace.

Codex hooks are a pre-tool guardrail, not the same as Harness's native approval card or a complete shell sandbox. The current repository adapter intentionally keeps the core as a sibling package; when publishing this directory independently, bundle `packages/core/` or replace the relative import with the published core package.
