# Permissions Validation for Claude Code Settings

**Status**: Draft
**Authors**: chrismo
**Date**: 2025-01-31
**Version**: 1.0

## Overview

Add validation for the `permissions` field in Claude Code's `settings.json` files. This includes schema validation, syntax checking, and configurable policy enforcement for required, forbidden, and suspicious permission patterns.

## Background/Problem Statement

Currently, cclint validates `hooks` in `settings.json` but completely ignores the `permissions` field, which is arguably the more security-critical configuration. The permissions field controls what tools Claude Code can use without user confirmation.

A typical `settings.json` permissions block looks like:

```json
{
  "permissions": {
    "allow": [
      "Bash(git status:*)",
      "Bash(git diff:*)",
      "WebFetch(domain:github.com)",
      "mcp__superdb__super_query"
    ],
    "deny": [],
    "ask": [],
    "defaultMode": "default"
  }
}
```

Without validation, users may:
1. Have typos in permission entries that silently fail to match
2. Accidentally allow overly broad permissions like `Bash(*)`
3. Allow dangerous patterns like `Bash(rm -rf:*)`
4. Miss required permissions that should be globally approved
5. Have inconsistent permission configurations across projects

## Goals

- ✅ Add `permissions` to the base settings schema with proper Zod validation
- ✅ Validate permission entry syntax (balanced parentheses, known tool prefixes)
- ✅ Warn on overly broad wildcard permissions
- ✅ Support configurable policy enforcement via `cclint.config.js`:
  - Required patterns (error if missing from allow list)
  - Forbidden patterns (error if present in allow list)
  - Sketchy patterns (warning if present)
- ✅ Provide built-in set of sketchy patterns for common dangerous commands
- ✅ Maintain backward compatibility (permissions validation is additive)

## Non-Goals

- ❌ Runtime permission enforcement (that's Claude Code's job)
- ❌ Validating that permissions actually work as intended
- ❌ Supporting `~/.claude/settings.json` (user-level) - separate enhancement
- ❌ Auto-fixing or suggesting permission corrections
- ❌ Integration with Claude Code's permission resolution logic

## Technical Design

### Phase 1: Schema and Syntax Validation

#### 1.1 Update `src/lib/schemas.ts`

Add permissions schema to `BaseClaudeSettingsSchema`:

```typescript
// Permission entry pattern (e.g., "Bash(git status:*)", "WebFetch(domain:github.com)")
const PermissionEntrySchema = z.string().min(1);

// Permissions schema matching Claude Code's actual structure
const PermissionsSchema = z.object({
  allow: z.array(PermissionEntrySchema).optional(),
  deny: z.array(PermissionEntrySchema).optional(),
  ask: z.array(PermissionEntrySchema).optional(),
  defaultMode: z.enum(['default', 'plan', 'bypassPermissions']).optional(),
}).optional();

// Update BaseClaudeSettingsSchema
const BaseClaudeSettingsSchema = z.object({
  hooks: z.object({}).catchall(/* existing */).optional(),
  permissions: PermissionsSchema,
});
```

#### 1.2 Add Known Tool Prefixes

```typescript
// Known Claude Code tool prefixes for permission validation
export const KNOWN_PERMISSION_TOOLS = new Set([
  'Bash',
  'Read',
  'Write',
  'Edit',
  'MultiEdit',
  'Grep',
  'Glob',
  'LS',
  'WebFetch',
  'WebSearch',
  'Task',
  'NotebookEdit',
  'Skill',
  'mcp__',  // MCP tools use this prefix
]);
```

#### 1.3 Update `src/linters/settings.ts`

Add `validatePermissions()` method:

```typescript
private validatePermissions(
  permissions: Record<string, unknown>,
  result: LintResult,
  policy?: PermissionsPolicyConfig
): void {
  const allow = (permissions.allow as string[]) || [];
  const deny = (permissions.deny as string[]) || [];
  const ask = (permissions.ask as string[]) || [];

  // Validate syntax for all entries
  for (const entry of [...allow, ...deny, ...ask]) {
    this.validatePermissionSyntax(entry, result);
  }

  // Check for overly broad wildcards
  this.checkBroadWildcards(allow, result, policy);

  // Check for built-in sketchy patterns
  this.checkSketchyPatterns(allow, result, policy);
}

private validatePermissionSyntax(entry: string, result: LintResult): void {
  // Check for known tool prefix
  const hasKnownPrefix = KNOWN_PERMISSION_TOOLS.some(t =>
    entry.startsWith(t) || entry.startsWith(`${t}(`)
  );

  if (!hasKnownPrefix) {
    this.addSuggestion(result, `Unknown tool prefix in permission: ${entry}`);
  }

  // Check for unbalanced parentheses
  const openCount = (entry.match(/\(/g) || []).length;
  const closeCount = (entry.match(/\)/g) || []).length;
  if (openCount !== closeCount) {
    this.addError(result, `Unbalanced parentheses in permission: ${entry}`);
  }
}
```

### Phase 2: Policy Configuration

#### 2.1 Update `src/types/index.ts`

Add types for permissions policy:

```typescript
/**
 * Configuration for permissions policy validation
 */
export interface PermissionsPolicyConfig {
  /**
   * Patterns that MUST be in the allow list (error if missing)
   * Supports exact match and glob patterns with *
   */
  required?: string[];

  /**
   * Patterns that MUST NOT be in the allow list (error if present)
   * Supports exact match and glob patterns with *
   */
  forbidden?: string[];

  /**
   * Patterns that trigger warnings if present in allow list
   * Can be strings (converted to regex) or RegExp objects
   */
  sketchy?: Array<string | RegExp>;

  /**
   * Whether to warn about overly broad wildcards like "Bash(*)"
   * Default: true
   */
  warnBroadWildcards?: boolean;

  /**
   * Whether to use built-in sketchy pattern detection
   * Default: true
   */
  useBuiltinSketchyPatterns?: boolean;
}

// Update CclintConfig interface
export interface CclintConfig {
  // ... existing fields ...

  /**
   * Permissions policy validation rules
   */
  permissionsPolicy?: PermissionsPolicyConfig;
}
```

#### 2.2 Built-in Sketchy Patterns

```typescript
// Built-in patterns that are commonly dangerous
export const BUILTIN_SKETCHY_PATTERNS: RegExp[] = [
  /Bash\(rm\s+-rf/i,           // Recursive force delete
  /Bash\(rm\s+.*\/\*\)/i,      // Delete with path wildcard
  /Bash\(sudo/i,               // Sudo commands
  /Bash\(chmod\s+777/i,        // World-writable permissions
  /Bash\(curl.*\|.*sh/i,       // Pipe curl to shell
  /Bash\(wget.*\|.*sh/i,       // Pipe wget to shell
  /Bash\(curl.*\|.*bash/i,     // Pipe curl to bash
  /Bash\(wget.*\|.*bash/i,     // Pipe wget to bash
  /Bash\(eval\s/i,             // Eval commands
  /Bash\(>\s*\/etc\//i,        // Write to /etc
  /Bash\(>\s*~\/\./i,          // Write to dotfiles
  // Authenticated API gateways — these CLIs act as raw authenticated
  // HTTP clients. Approval fatigue makes these especially dangerous
  // because a one-time "fetch PR info" approval persists forever.
  /Bash\(gh\s+api/i,           // GitHub API (raw authenticated access)
  /Bash\(aws\s/i,              // AWS CLI (infra control, secrets, billing)
  /Bash\(gcloud\s/i,           // Google Cloud CLI
  /Bash\(az\s/i,               // Azure CLI
  /Bash\(kubectl\s/i,          // Kubernetes cluster admin
  /Bash\(terraform\s+apply/i,  // Infra provisioning (state-changing)
  /Bash\(terraform\s+destroy/i,// Infra teardown
  /Bash\(pulumi\s+up/i,        // Infra provisioning (Pulumi)
  /Bash\(pulumi\s+destroy/i,   // Infra teardown (Pulumi)
  /Bash\(heroku\s/i,           // Heroku platform access
  /Bash\(flyctl\s/i,           // Fly.io platform access
  /Bash\(vercel\s/i,           // Vercel platform access
  /Bash\(netlify\s/i,          // Netlify platform access
];

// Overly broad wildcards that deserve warnings
export const BROAD_WILDCARD_PATTERNS: RegExp[] = [
  /^Bash\(\*\)$/,
  /^WebFetch\(\*\)$/,
  /^Edit\(\*\)$/,
  /^Write\(\*\)$/,
  /^Read\(\*\)$/,
];
```

#### 2.3 Policy Validation Implementation

```typescript
private validatePermissions(
  permissions: Record<string, unknown>,
  result: LintResult,
  policy?: PermissionsPolicyConfig
): void {
  const allow = (permissions.allow as string[]) || [];
  const deny = (permissions.deny as string[]) || [];

  // 1. Syntax validation (always runs)
  for (const entry of [...allow, ...deny]) {
    this.validatePermissionSyntax(entry, result);
  }

  // 2. Required patterns (from config)
  if (policy?.required) {
    for (const required of policy.required) {
      if (!allow.some(a => this.permissionMatches(a, required))) {
        this.addError(result, `Missing required permission: ${required}`);
      }
    }
  }

  // 3. Forbidden patterns (from config)
  if (policy?.forbidden) {
    for (const entry of allow) {
      for (const forbidden of policy.forbidden) {
        if (this.permissionMatches(entry, forbidden)) {
          this.addError(result, `Forbidden permission in allow list: ${entry}`);
        }
      }
    }
  }

  // 4. Sketchy patterns (built-in + config)
  if (policy?.useBuiltinSketchyPatterns !== false) {
    this.checkBuiltinSketchyPatterns(allow, result);
  }

  if (policy?.sketchy) {
    this.checkConfigSketchyPatterns(allow, result, policy.sketchy);
  }

  // 5. Broad wildcards
  if (policy?.warnBroadWildcards !== false) {
    this.checkBroadWildcards(allow, result);
  }
}

private permissionMatches(entry: string, pattern: string): boolean {
  // Exact match
  if (entry === pattern) return true;

  // Glob-style matching: pattern "Bash(git*)" matches "Bash(git status:*)"
  if (pattern.includes('*')) {
    const regex = new RegExp(
      '^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$'
    );
    return regex.test(entry);
  }

  return false;
}

private checkBuiltinSketchyPatterns(allow: string[], result: LintResult): void {
  for (const entry of allow) {
    for (const pattern of BUILTIN_SKETCHY_PATTERNS) {
      if (pattern.test(entry)) {
        this.addWarning(result, `Potentially risky permission pattern: ${entry}`);
        break; // One warning per entry
      }
    }
  }
}

private checkBroadWildcards(allow: string[], result: LintResult): void {
  for (const entry of allow) {
    for (const pattern of BROAD_WILDCARD_PATTERNS) {
      if (pattern.test(entry)) {
        this.addWarning(result, `Overly broad permission wildcard: ${entry}`);
        break;
      }
    }
  }
}
```

### Phase 3: Global Settings Support (Future Enhancement)

Add `--global` flag to also lint `~/.claude/settings.json`:

```typescript
// In CLI options
.option('--global', 'Also lint user-level settings (~/.claude/settings.json)')

// In SettingsLinter
if (options.global) {
  const globalPath = path.join(os.homedir(), '.claude', 'settings.json');
  try {
    await fs.stat(globalPath);
    const result = await this.lintSettingsFile(globalPath, info.cclintConfig);
    if (result) {
      results.push(result);
    }
  } catch {
    // Global settings don't exist - that's fine
  }
}
```

## Configuration Examples

### Basic Policy Configuration

```javascript
// cclint.config.js
export default {
  permissionsPolicy: {
    // These MUST be allowed (team standards)
    required: [
      'Bash(git status:*)',
      'Bash(git diff:*)',
      'Bash(git log:*)',
    ],

    // These MUST NOT be allowed (security policy)
    forbidden: [
      'Bash(rm -rf /*)',
      'Bash(sudo *)',
      'Bash(curl * | sh)',
    ],

    // Additional sketchy patterns beyond built-ins
    sketchy: [
      /Bash\(npm\s+publish/,    // Accidental publishes
      /Bash\(git\s+push\s+-f/,  // Force pushes
    ],

    warnBroadWildcards: true,
    useBuiltinSketchyPatterns: true,
  },
};
```

### JSON Configuration

```json
{
  "permissionsPolicy": {
    "required": [
      "Bash(git status:*)",
      "Bash(git diff:*)"
    ],
    "forbidden": [
      "Bash(sudo *)"
    ],
    "warnBroadWildcards": true,
    "useBuiltinSketchyPatterns": true
  }
}
```

Note: RegExp patterns in `sketchy` require JavaScript configuration files.

## Test Cases

### Unit Tests (`src/linters/settings.test.ts`)

```typescript
describe('permissions validation', () => {
  describe('syntax validation', () => {
    it('should pass valid permission entries', async () => {
      // "Bash(git status:*)", "WebFetch(domain:github.com)"
    });

    it('should error on unbalanced parentheses', async () => {
      // "Bash(git status:*" missing close paren
    });

    it('should suggest on unknown tool prefix', async () => {
      // "UnknownTool(foo)" should trigger suggestion
    });

    it('should recognize MCP tool prefixes', async () => {
      // "mcp__server__tool" should be valid
    });
  });

  describe('broad wildcard detection', () => {
    it('should warn on Bash(*)', async () => {});
    it('should warn on WebFetch(*)', async () => {});
    it('should not warn on Bash(git *)', async () => {});
  });

  describe('sketchy pattern detection', () => {
    it('should warn on rm -rf patterns', async () => {});
    it('should warn on sudo patterns', async () => {});
    it('should warn on curl pipe to shell', async () => {});
    it('should allow disabling builtin patterns', async () => {});
  });

  describe('policy enforcement', () => {
    it('should error on missing required permissions', async () => {});
    it('should error on forbidden permissions', async () => {});
    it('should support glob matching in required/forbidden', async () => {});
  });

  describe('integration', () => {
    it('should validate permissions in full settings lint', async () => {});
    it('should work with custom schema extensions', async () => {});
  });
});
```

## Migration / Backward Compatibility

This feature is purely additive:

1. **No breaking changes** - Existing settings.json files that pass validation today will continue to pass
2. **Graceful degradation** - If `permissionsPolicy` is not configured, only syntax validation and built-in sketchy pattern warnings apply
3. **Opt-in strictness** - Teams can gradually adopt required/forbidden patterns via config

## Implementation Phases

### Phase 1: Schema and Syntax (MVP)
- Add `permissions` to `BaseClaudeSettingsSchema`
- Add `KNOWN_PERMISSION_TOOLS` constant
- Implement `validatePermissionSyntax()`
- Add basic tests
- **Estimate**: Small PR, straightforward

### Phase 2: Policy Configuration
- Add `PermissionsPolicyConfig` type
- Add built-in sketchy patterns
- Implement required/forbidden/sketchy validation
- Add comprehensive tests
- Update README with configuration examples
- **Estimate**: Medium PR, needs good test coverage

### Phase 3: Global Settings (Optional Follow-up)
- Add `--global` CLI flag
- Add `LintOptions.global` property
- Update SettingsLinter to check both paths
- **Estimate**: Small PR, separate concern

## Open Questions

1. **Should we validate that `deny` entries aren't also in `allow`?**
   - Claude Code has its own resolution logic, but conflicting entries are likely a mistake

2. **Should broad wildcards be errors or warnings?**
   - Currently proposing warnings, but some teams may want stricter enforcement

3. **Should we parse the permission syntax more deeply?**
   - e.g., validate that `Bash(git status:*)` has valid structure beyond balanced parens
   - Risk of being too opinionated about formats that may evolve

4. **What about `settings.local.json`?**
   - Currently ignored by cclint (per .gitignore conventions)
   - Should policy enforcement apply to local overrides?

## References

- [Claude Code Settings Documentation](https://docs.anthropic.com/en/docs/claude-code/settings)
- [Claude Code Permissions Guide](https://www.eesel.ai/blog/claude-code-permissions)
- Existing cclint settings validation: `src/linters/settings.ts`
- Companion spec: [feat-permission-presets-and-hygiene.md](feat-permission-presets-and-hygiene.md) — builds on this spec to add curated presets and audit/fix workflows
