---
name: industrial-development-mode
description: Use a contract-first workflow before modifying files or running mutating commands in a repository. Propose explicit scope, paths, acceptance criteria, assumptions, and risks; after user approval, record the approved contract for the Codex PreToolUse hook.
---

# Industrial development mode

Use this workflow when a task changes repository files or runs commands that can write, delete, move, or generate files.

## Workflow

1. Inspect the repository with read-only tools first.
2. Propose a complete contract in the conversation with `goal`, `allowedPaths`, `forbiddenPaths`, `acceptanceCriteria`, `assumptions`, and `risks`.
3. Wait for explicit user approval. Do not treat a model-generated approval as user approval.
4. After approval, create `.codex/industrial-development-contract.json` with the approved fields and `"approved": true`.
5. Continue the implementation. The bundled PreToolUse hook checks mutating Codex tools against this file.
6. Run the stated acceptance checks and report any unverified boundary.

## Contract file

```json
{
  "version": 1,
  "mode": "enforced",
  "approved": true,
  "goal": "...",
  "allowedPaths": ["src/**", "test/**"],
  "forbiddenPaths": [".env", "dist/**"],
  "acceptanceCriteria": ["..."],
  "assumptions": [],
  "risks": []
}
```

Codex hooks can deny supported `PreToolUse` calls, but they do not provide the DeepSeek Harness native confirmation card and are not a complete sandbox for arbitrary scripts.
