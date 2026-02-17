# Permission Presets and Hygiene Auditing

**Status**: Draft
**Authors**: chrismo
**Date**: 2025-02-09
**Version**: 1.0
**Related**: [feat-permissions-validation.md](feat-permissions-validation.md) (prerequisite)

## Overview

Two complementary features for managing Claude Code permission allowlists:

1. **Curated Presets** — Predefined allowlists installable to `~/.claude/settings.json` so trusted commands don't require re-approval across worktrees
2. **Hygiene Auditing** — Detect and strip dangerous or overly-broad permissions that accumulate through approval fatigue

## Problem Statement

### The 12-Worktree Problem

When working across multiple worktrees (or multiple projects), the same safe commands — `npm test`, `git status`, `tsc --noEmit` — require re-approval in each context. Claude Code's settings hierarchy means project-level settings don't help here; you need a well-curated `~/.claude/settings.json` with global allowlist entries. Today this is entirely manual.

### The Approval Fatigue Problem

The flip side: after the 50th permission prompt in a session, you start hitting "approve" on things you shouldn't. These get persisted into `settings.local.json` (or settings.json if you're not careful). Over time, dangerous patterns accumulate:

- `Bash(curl *)` — approved once to fetch a dependency, now permanently allowed
- `Bash(rm -rf *)` — approved during a cleanup task, stays forever
- `Bash(sudo *)` — approved for a one-off install
- `Write(**)` — approved when editing was tedious, now everything is writable
- `Read(.env)` — approved to debug a config issue, secrets now permanently exposed

Nobody audits these after the fact. There's no tool that says "hey, you have dangerous stuff in your allowlist."

### Landscape Context

This problem is widely discussed but unsolved:

- **Hacker News**: Multiple threads on approval fatigue driving people to `--dangerously-skip-permissions` ([thread](https://news.ycombinator.com/item?id=46694641))
- **"Living Dangerously with Claude"**: Simon Willison and Matthew Green discussing exfiltration via approved permissions ([thread](https://news.ycombinator.com/item?id=45668118))
- **Korny Sietsma's blog**: Built-in wildcard matching "doesn't actually work" reliably ([post](https://blog.korny.info/2025/10/10/better-claude-code-permissions))
- **The Register (Jan 2026)**: `.claudeignore` and deny rules being silently ignored
- **Flatt Security CVE-2025-66032**: 8 different blocklist bypass techniques

Existing projects address adjacent problems but not this one:

| Project | What it does | What it doesn't do |
|---|---|---|
| [coder-config](https://github.com/regression-io/coder-config) (33 stars) | Visual config editor | No validation, no danger detection |
| [claude-code-permissions-hook](https://github.com/kornysietsma/claude-code-permissions-hook) (14 stars) | Runtime enforcement via PreToolUse hook | No static analysis, no presets |
| [claude-code-guardrails](https://github.com/rulebricks/claude-code-guardrails) (61 stars) | Cloud-based rule tables | SaaS dependency, project pivoting away |
| [ccsettings](https://github.com/dyoshikawa/ccsettings) (1 star) | Template applier | No validation, minimal adoption |
| [managed-settings.com](https://managed-settings.com/) | Web-based config generator | Not open source, no auditing |

The gap: **nobody validates that your allowlist is correct and safe**.

## Goals

- Ship curated, opinionated preset allowlists installable via CLI
- Support domain-specific presets (node, python, rust, etc.)
- Detect and flag dangerous permission patterns in existing settings files
- Support auditing both project (`./claude/settings.json`) and global (`~/.claude/settings.json`) settings
- Provide interactive fix mode to strip bad entries
- Work with the settings hierarchy (global, project, local) not against it

## Non-Goals

- Runtime permission enforcement (that's Claude Code's job, or Korny's hook)
- Replacing Claude Code's built-in permission system
- Managing MCP server configurations (separate concern)
- Cloud/SaaS features — this stays local and open source

## Feature 1: Curated Presets

### Concept

Think `eslint --init` or `npx create-react-app` — opinionated starting points you can inspect and customize. The output is just a `permissions.allow` array in standard `settings.json` format.

### CLI Interface

```bash
# Install recommended global allowlist
cclint init --global

# Install with a domain-specific preset
cclint init --global --preset node
cclint init --global --preset python
cclint init --global --preset rust

# Preview what would be written (dry run)
cclint init --global --preset node --dry-run

# Install project-level allowlist
cclint init --preset node

# List available presets
cclint presets

# Merge preset into existing settings (additive, doesn't clobber)
cclint init --global --preset node --merge
```

### Preset Structure

```
src/
  presets/
    recommended.ts    # Safe baseline for any project
    node.ts           # Node.js/npm ecosystem
    python.ts         # Python/pip/venv ecosystem
    rust.ts           # Rust/cargo ecosystem
    git-readonly.ts   # Git read operations only
    minimal.ts        # Absolute minimum (git status, ls)
```

Each preset exports a `PermissionPreset`:

```typescript
export interface PermissionPreset {
  name: string;
  description: string;
  /** What this preset is designed for */
  domain: string;
  /** Presets this one extends (like eslint extends) */
  extends?: string[];
  permissions: {
    allow: string[];
    deny: string[];
  };
  /** Why each entry is included */
  rationale: Record<string, string>;
}
```

### The `recommended` Preset

The base layer. Things that are almost always safe:

```typescript
export const recommended: PermissionPreset = {
  name: 'recommended',
  description: 'Safe baseline permissions for any Claude Code project',
  domain: 'general',
  permissions: {
    allow: [
      // Git read operations
      'Bash(git status:*)',
      'Bash(git diff:*)',
      'Bash(git log:*)',
      'Bash(git branch:*)',
      'Bash(git show:*)',
      'Bash(git remote -v)',
      // File inspection
      'Bash(ls:*)',
      'Bash(wc:*)',
      'Bash(file:*)',
      'Bash(which:*)',
      'Bash(type:*)',
      // Build output reading
      'Bash(cat:*)',
      'Bash(head:*)',
      'Bash(tail:*)',
    ],
    deny: [
      // Always deny these regardless of other settings
      'Bash(rm -rf /)',
      'Bash(sudo *)',
      'Bash(chmod 777 *)',
      'Bash(curl * | sh)',
      'Bash(curl * | bash)',
      'Bash(wget * | sh)',
      'Bash(wget * | bash)',
      'Bash(eval *)',
      'Bash(> /etc/*)',
      // Authenticated API gateways — too broad by default
      'Bash(gh api *)',
      'Bash(aws *)',
      'Bash(gcloud *)',
      'Bash(az *)',
      'Bash(kubectl *)',
      'Bash(terraform apply *)',
      'Bash(terraform destroy *)',
    ],
  },
  rationale: {
    'Bash(git status:*)': 'Read-only git state inspection',
    'Bash(git diff:*)': 'Read-only diff viewing',
    'Bash(rm -rf /)': 'Catastrophic system deletion',
    'Bash(sudo *)': 'Privilege escalation',
    // ... etc
  },
};
```

### The `node` Preset

Extends `recommended`:

```typescript
export const node: PermissionPreset = {
  name: 'node',
  description: 'Permissions for Node.js/npm projects',
  domain: 'node',
  extends: ['recommended'],
  permissions: {
    allow: [
      // Package management (read)
      'Bash(npm list:*)',
      'Bash(npm outdated:*)',
      'Bash(npm view:*)',
      'Bash(npx --yes:*)',
      // Build and test
      'Bash(npm run build:*)',
      'Bash(npm run test:*)',
      'Bash(npm run lint:*)',
      'Bash(npm run format:*)',
      'Bash(npm test:*)',
      'Bash(npx tsc --noEmit:*)',
      'Bash(npx vitest:*)',
      'Bash(npx jest:*)',
      'Bash(npx eslint:*)',
      'Bash(npx prettier:*)',
      // Node.js runtime
      'Bash(node -e:*)',
      'Bash(node --version)',
      'Bash(npm --version)',
    ],
    deny: [
      'Bash(npm publish:*)',   // Accidental publishes
      'Bash(npx rimraf /:*)',  // Dangerous deletion
    ],
  },
  rationale: {
    'Bash(npm run test:*)': 'Running project test suite',
    'Bash(npm publish:*)': 'Publishing should be intentional, not automated',
  },
};
```

### Merge Behavior

When `--merge` is used with existing settings:

1. Read existing `settings.json`
2. Add preset `allow` entries that aren't already present
3. Add preset `deny` entries that aren't already present
4. **Never remove** existing user entries
5. Write back with a comment header indicating the preset source
6. Show a diff of what was added

When used without `--merge` and settings already exist:

1. Warn the user
2. Show what would be overwritten
3. Require `--force` or interactive confirmation

## Feature 2: Hygiene Auditing

### Concept

Static analysis of your permission allowlists to catch dangerous patterns that accumulated through approval fatigue. Like a security linter specifically for your Claude Code permissions.

### CLI Interface

```bash
# Audit project settings
cclint audit

# Audit global settings
cclint audit --global

# Audit all settings files in the hierarchy
cclint audit --all

# Audit with interactive fix mode
cclint audit --fix

# Audit and output JSON (for CI)
cclint audit --format json

# Audit against a specific preset baseline
cclint audit --baseline node
```

### Detection Categories

#### Category 1: Overly Broad Permissions

Bare tool names or unrestricted wildcards:

```
ERROR: Overly broad permission: Bash
       This allows ALL bash commands without restriction.
       Consider scoping to specific commands: Bash(npm test:*)

ERROR: Overly broad permission: Bash(*)
       This allows ALL bash commands without restriction.

WARN:  Broad permission: Write(**)
       This allows writing to any file path.
       Consider scoping to project directories.
```

#### Category 2: Known Dangerous Patterns

Commands that are high-risk by nature:

```
ERROR: Dangerous permission: Bash(rm -rf *)
       Recursive force deletion with wildcard path.

ERROR: Dangerous permission: Bash(sudo *)
       Unrestricted privilege escalation.

ERROR: Dangerous permission: Bash(curl * | sh)
       Remote code execution via pipe to shell.

WARN:  Risky permission: Bash(git push --force *)
       Force pushing can destroy remote history.

WARN:  Risky permission: Bash(npm publish *)
       Accidental package publishing.

WARN:  Risky permission: Bash(chmod 777 *)
       World-writable file permissions.
```

#### Category 2b: Authenticated API Gateways

CLIs that act as raw authenticated HTTP clients. These are especially
dangerous because approval fatigue turns a one-time "fetch PR info"
into permanent unrestricted API access:

```
WARN:  Privileged CLI: Bash(gh api *)
       Raw GitHub API access. Can delete repos, modify org settings,
       access private repos, manage secrets. Scope to read-only
       subcommands instead: Bash(gh pr view:*), Bash(gh issue list:*)

WARN:  Privileged CLI: Bash(aws *)
       Unrestricted AWS CLI access. Can modify infrastructure,
       access secrets, incur billing. Scope to specific services
       and read operations.

WARN:  Privileged CLI: Bash(gcloud *)
       Unrestricted Google Cloud CLI access.

WARN:  Privileged CLI: Bash(az *)
       Unrestricted Azure CLI access.

WARN:  Privileged CLI: Bash(kubectl *)
       Kubernetes cluster admin access. Can delete pods, modify
       deployments, access secrets.

WARN:  Privileged CLI: Bash(terraform apply *)
       Infrastructure provisioning — state-changing and potentially
       costly. terraform plan is safer to allow.

WARN:  Privileged CLI: Bash(heroku *)
       Platform access — can modify apps, scale dynos, access config vars.

WARN:  Privileged CLI: Bash(vercel *)
       Platform access — can deploy, modify env vars, manage domains.
```

#### Category 3: Secret Exposure

Permissions that may expose sensitive files:

```
WARN:  Secret exposure risk: Read(.env)
       .env files typically contain secrets and API keys.

WARN:  Secret exposure risk: Read(**/*.pem)
       PEM files contain private keys.

WARN:  Secret exposure risk: Read(**/credentials*)
       Credential files should not be broadly readable.

WARN:  Secret exposure risk: Read(~/.ssh/*)
       SSH keys should not be accessible.

WARN:  Secret exposure risk: Read(~/.aws/*)
       AWS credentials should not be accessible.
```

#### Category 4: Contradictions and Mistakes

Settings that conflict or indicate errors:

```
WARN:  Contradictory rules: "Bash(git push *)" is in both allow and deny.
       Deny takes precedence, but this is likely a mistake.

WARN:  Redundant rule: "Bash(git status)" is covered by broader "Bash(git *)".

ERROR: Invalid syntax: "Bash(npm test" — unbalanced parentheses.

WARN:  Unknown tool: "Bsh(ls)" — did you mean "Bash"?
```

### Interactive Fix Mode (`--fix`)

```
$ cclint audit --fix --global

Auditing /Users/you/.claude/settings.json...

Found 4 issues in permissions.allow:

  1. [ERROR] Bash(rm -rf *)
     Recursive force deletion with wildcard path.
     → Remove from allow list? [Y/n] y

  2. [ERROR] Bash(sudo *)
     Unrestricted privilege escalation.
     → Remove from allow list? [Y/n] y

  3. [WARN]  Bash(curl *)
     Unrestricted curl access. Consider scoping to specific domains.
     → Remove from allow list? [Y/n/s(cope)]
     → Scope to domain (e.g. github.com): github.com
     → Replaced with: Bash(curl *github.com*)

  4. [WARN]  Read(.env)
     .env files typically contain secrets.
     → Move to deny list? [Y/n] y

Changes:
  - Removed: Bash(rm -rf *), Bash(sudo *)
  - Modified: Bash(curl *) → Bash(curl *github.com*)
  - Moved to deny: Read(.env)

Write changes? [Y/n] y
✓ Updated /Users/you/.claude/settings.json
```

### Baseline Comparison

When `--baseline` is specified, audit compares current settings against a preset and reports drift:

```
$ cclint audit --baseline node --global

Comparing /Users/you/.claude/settings.json against 'node' preset...

Missing from baseline deny list:
  - Bash(npm publish:*)    (recommended deny by 'node' preset)
  - Bash(sudo *)           (recommended deny by 'recommended' preset)

Extra entries not in baseline:
  + Bash(curl *)           Not in any preset — review recommended
  + Bash(docker run *)     Not in any preset — review recommended
  + Read(.env)             Not in any preset — review recommended

Drift summary: 2 missing denies, 3 unrecognized allows
```

## Settings Hierarchy Awareness

The audit must understand Claude Code's settings precedence:

```
Enterprise managed-settings.json  (highest priority, immutable)
  ↓
~/.claude/settings.json           (user global)
  ↓
.claude/settings.json             (project shared, committed)
  ↓
.claude/settings.local.json       (project local, gitignored)
```

### Hierarchy-Aware Auditing

```bash
# Show effective merged permissions across all levels
cclint audit --all --show-effective

# Flag when project settings override global denies
cclint audit --all --check-overrides
```

Example override detection:

```
WARN: Project .claude/settings.json allows "Bash(sudo *)"
      which is denied in ~/.claude/settings.json.
      Project settings take precedence — this deny is ineffective.
```

## Implementation Strategy

### Prerequisite

[feat-permissions-validation.md](feat-permissions-validation.md) must land first — it adds the `permissions` block to the settings schema and implements the base syntax validation and sketchy pattern detection that this feature builds on.

### Phase 1: Preset Infrastructure

1. Define `PermissionPreset` interface in `src/types/index.ts`
2. Create `src/presets/` directory with `recommended.ts` and `node.ts`
3. Add preset resolution logic (extends chain, deduplication)
4. Implement `cclint init --global --preset <name>` command
5. Implement `--merge` and `--dry-run` flags
6. Tests for preset loading, merging, conflict detection

### Phase 2: Hygiene Auditing

1. Define danger pattern database in `src/lib/danger-patterns.ts`
2. Implement `cclint audit` command with category-based detection
3. Add `--global` and `--all` flags for settings hierarchy
4. Add `--format json` for CI integration
5. Tests for each detection category

### Phase 3: Interactive Fix

1. Implement `cclint audit --fix` with interactive prompts
2. Add scoping suggestions (e.g., `Bash(curl *)` → `Bash(curl *github.com*)`)
3. Add `--baseline` comparison mode
4. Add `--check-overrides` for hierarchy conflict detection

### Phase 4: Community Presets (Future)

1. Allow loading presets from npm packages (`cclint init --preset @myorg/security-policy`)
2. Allow loading from URLs (`cclint init --preset https://...`)
3. Preset sharing and discovery

## Open Questions

1. **Should `cclint audit --fix` modify `settings.local.json` too?**
   Local settings are gitignored and personal — arguably the most likely place for fatigue-approved junk to accumulate. But some users may consider them private.

2. **How aggressive should defaults be?**
   Should `cclint audit` with no config flag everything broad as a warning, or only flag the clearly dangerous stuff? Probably default to dangerous-only, with a `--strict` flag for everything.

3. **Should presets include `ask` entries?**
   The `ask` category (prompt for confirmation) is a middle ground between allow and deny. Some commands are fine to run but you want to be conscious of them (e.g., `git push`).

4. **Preset versioning?**
   As Claude Code evolves and adds new tools, presets need updating. Should presets declare a minimum cclint version? Should there be a `cclint presets --update` workflow?

5. **How to handle the `Bash(cmd:*)` vs `Bash(cmd *)` syntax ambiguity?**
   Claude Code documentation shows both colon-separated and space-separated patterns. The presets and auditing need to handle both forms consistently.

## References

- [Claude Code Permissions Documentation](https://code.claude.com/docs/en/permissions)
- [Claude Code Settings Documentation](https://code.claude.com/docs/en/settings)
- [Flatt Security: Pwning Claude Code in 8 Different Ways](https://flatt.tech/research/posts/pwning-claude-code-in-8-different-ways/) (CVE-2025-66032)
- [The Register: Claude Code Ignores Deny Rules](https://www.theregister.com/2026/01/28/claude_code_ai_secrets_files)
- [Korny Sietsma: Better Claude Code Permissions](https://blog.korny.info/2025/10/10/better-claude-code-permissions)
- [HN: Approval Fatigue Discussion](https://news.ycombinator.com/item?id=46694641)
- [HN: Living Dangerously with Claude](https://news.ycombinator.com/item?id=45668118)
- Companion spec: [feat-permissions-validation.md](feat-permissions-validation.md)
