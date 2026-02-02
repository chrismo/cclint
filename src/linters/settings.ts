import { promises as fs } from 'fs';
import * as path from 'path';
import { BaseLinterImpl, handleZodValidationIssue } from './base.js';
import {
  getSettingsSchema,
  KNOWN_PERMISSION_TOOLS,
  BUILTIN_SKETCHY_PATTERNS,
  BROAD_WILDCARD_PATTERNS,
} from '../lib/schemas.js';
import { detectProjectInfo } from '../lib/project-detection.js';
import type { LintResult, LintOptions, CclintConfig, ProjectInfo, PermissionsPolicyConfig } from '../types/index.js';

/**
 * Linter for Claude Code settings.json files
 */
export class SettingsLinter extends BaseLinterImpl {
  name = 'settings';
  description = 'Lint ./claude/settings.json configuration files';

  async lint(projectRoot: string, options: LintOptions, projectInfo?: ProjectInfo): Promise<LintResult[]> {
    const results: LintResult[] = [];
    
    // Get project info with configuration (use passed projectInfo or detect)
    const info = projectInfo || await detectProjectInfo(projectRoot);
    
    // Look for settings.json in .claude directory
    const settingsPath = path.join(projectRoot, '.claude', 'settings.json');
    
    try {
      await fs.stat(settingsPath);
      const result = await this.lintSettingsFile(settingsPath, info.cclintConfig);
      if (result) {
        results.push(result);
      }
    } catch {
      // settings.json doesn't exist - this might be intentional
      if (options.verbose) {
        const result = this.createResult(settingsPath);
        this.addSuggestion(result, 'No .claude/settings.json found - consider creating one for project-specific configuration');
        results.push(result);
      }
    }

    return results;
  }

  private async lintSettingsFile(filePath: string, config?: CclintConfig): Promise<LintResult | null> {
    const result = this.createResult(filePath);

    try {
      const content = await fs.readFile(filePath, 'utf-8');
      
      // Parse JSON
      let settings: unknown;
      try {
        settings = JSON.parse(content);
      } catch (parseError) {
        this.addError(result, `Invalid JSON: ${parseError}`);
        return result;
      }

      // Get schema with extensions
      const schema = getSettingsSchema(config);
      const validation = schema.safeParse(settings);

      if (!validation.success) {
        this.markInvalid(result);

        for (const issue of validation.error.issues) {
          handleZodValidationIssue(
            issue,
            result,
            this.addError.bind(this),
            this.addWarning.bind(this),
            this.addMissingField.bind(this)
          );
        }
      }

      // Additional validations
      await this.validateAdditional(settings as Record<string, unknown>, result, config);

    } catch (error) {
      this.addError(result, `Failed to read file: ${error}`);
    }

    return result;
  }

  private async validateAdditional(
    settings: Record<string, unknown>,
    result: LintResult,
    config?: CclintConfig
  ): Promise<void> {
    // Check hooks configuration
    if (settings.hooks && typeof settings.hooks === 'object') {
      this.validateHooksConfig(settings.hooks as Record<string, unknown>, result);
    }

    // Check permissions configuration
    if (settings.permissions && typeof settings.permissions === 'object') {
      this.validatePermissions(
        settings.permissions as Record<string, unknown>,
        result,
        config?.permissionsPolicy
      );
    }

    // Check for common mistakes
    this.checkCommonMistakes(settings, result);

    // Check for deprecated patterns
    this.checkDeprecatedPatterns(settings, result);

    // Run custom validation if configured
    this.runCustomValidation(
      settings,
      result,
      config?.settingsSchema?.customValidation
    );
  }

  private validateHooksConfig(
    hooks: Record<string, unknown>, 
    result: LintResult
  ): void {
    // Valid hook events from https://docs.anthropic.com/en/docs/claude-code/hooks
    const validEvents = [
      'PreToolUse',
      'PostToolUse',
      'Notification',
      'UserPromptSubmit',
      'Stop',
      'SubagentStop',
      'SessionEnd',
      'PreCompact',
      'SessionStart'
    ];
    
    for (const [eventType, eventConfig] of Object.entries(hooks)) {
      // Check if event type is valid
      if (!validEvents.includes(eventType)) {
        this.addWarning(result, `Unknown hook event type: ${eventType}`);
      }

      // Validate event configuration
      if (Array.isArray(eventConfig)) {
        for (let i = 0; i < eventConfig.length; i++) {
          this.validateHookEntry(eventConfig[i], `${eventType}[${i}]`, result);
        }
      } else {
        this.addError(result, `${eventType} must be an array of hook configurations`);
      }
    }
  }

  private validateHookEntry(
    entry: unknown, 
    path: string, 
    result: LintResult
  ): void {
    if (typeof entry !== 'object' || entry === null) {
      this.addError(result, `${path}: Hook entry must be an object`);
      return;
    }

    const hookEntry = entry as Record<string, unknown>;

    // Check required fields
    if (!hookEntry.matcher) {
      this.addError(result, `${path}: Missing required field 'matcher'`);
    }

    if (!hookEntry.hooks || !Array.isArray(hookEntry.hooks)) {
      this.addError(result, `${path}: Missing or invalid 'hooks' array`);
    }

    // Validate matcher patterns
    if (typeof hookEntry.matcher === 'string') {
      this.validateMatcher(hookEntry.matcher, path, result);
    }

    // Validate individual hooks
    if (Array.isArray(hookEntry.hooks)) {
      for (let i = 0; i < hookEntry.hooks.length; i++) {
        this.validateIndividualHook(hookEntry.hooks[i], `${path}.hooks[${i}]`, result);
      }
    }
  }

  private validateMatcher(matcher: string, path: string, result: LintResult): void {
    // Check for common matcher patterns
    const commonTools = [
      'Read', 'Write', 'Edit', 'MultiEdit', 'Bash', 'Grep', 'Glob', 'LS',
      'Task', 'NotebookEdit', 'WebFetch', 'WebSearch', 'TodoWrite'
    ];

    // Split by comma or pipe to check individual tools
    const tools = matcher.split(/[,|]/).map(t => t.trim());
    
    for (const tool of tools) {
      if (tool !== '*' && !commonTools.includes(tool) && !tool.includes('*')) {
        // Check if it might be a regex pattern
        if (!tool.includes('.') && !tool.includes('(') && !tool.includes('[')) {
          this.addSuggestion(result, `${path}: Unknown tool in matcher: ${tool}`);
        }
      }
    }
  }

  private validateIndividualHook(
    hook: unknown, 
    path: string, 
    result: LintResult
  ): void {
    if (typeof hook !== 'object' || hook === null) {
      this.addError(result, `${path}: Hook must be an object`);
      return;
    }

    const hookObj = hook as Record<string, unknown>;

    // Check required fields
    if (!hookObj.type) {
      this.addError(result, `${path}: Missing required field 'type'`);
    } else if (hookObj.type !== 'command') {
      this.addWarning(result, `${path}: Unknown hook type '${hookObj.type}', expected 'command'`);
    }

    if (hookObj.command === undefined) {
      this.addError(result, `${path}: Missing required field 'command'`);
    } else if (typeof hookObj.command === 'string') {
      this.validateCommand(hookObj.command, path, result);
    }
  }

  private validateCommand(command: string, path: string, result: LintResult): void {
    // Only validate that command is not empty
    if (command.trim() === '') {
      this.addError(result, `${path}: Command cannot be empty`);
    }
  }

  private checkCommonMistakes(settings: Record<string, unknown>, result: LintResult): void {
    // Check for user-level settings in project config
    if (settings.environmentVariables) {
      this.addWarning(result, 
        'environmentVariables should typically be in user settings (~/.claude/settings.json), not project settings'
      );
    }

    // Check for empty hooks
    if (settings.hooks && typeof settings.hooks === 'object') {
      const hooks = settings.hooks as Record<string, unknown>;
      if (Object.keys(hooks).length === 0) {
        this.addSuggestion(result, 'Empty hooks configuration - consider removing or adding hooks');
      }
    }
  }

  private checkDeprecatedPatterns(settings: Record<string, unknown>, result: LintResult): void {
    // Check for old hook patterns that might be deprecated
    const deprecatedKeys = ['legacyHooks', 'oldHookFormat'];

    for (const key of deprecatedKeys) {
      if (settings[key]) {
        this.addWarning(result, `Deprecated configuration key: ${key}`);
      }
    }

    // Check for old matcher formats if we know about them
    if (settings.hooks && typeof settings.hooks === 'object') {
      // This is where we could add checks for deprecated matcher patterns
      // For now, we just ensure the structure is correct
    }
  }

  /**
   * Validate permissions configuration in settings.json
   */
  private validatePermissions(
    permissions: Record<string, unknown>,
    result: LintResult,
    policy?: PermissionsPolicyConfig
  ): void {
    const allow = (permissions.allow as string[]) || [];
    const deny = (permissions.deny as string[]) || [];
    const ask = (permissions.ask as string[]) || [];

    // 1. Syntax validation (always runs)
    for (const entry of [...allow, ...deny, ...ask]) {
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

  /**
   * Validate permission entry syntax (balanced parens, known tool prefix)
   */
  private validatePermissionSyntax(entry: string, result: LintResult): void {
    // Check for known tool prefix
    const hasKnownPrefix = Array.from(KNOWN_PERMISSION_TOOLS).some(tool =>
      entry.startsWith(tool) || entry.startsWith(`${tool}(`)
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

  /**
   * Check for glob-style pattern matching
   */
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

  /**
   * Check for built-in sketchy patterns (dangerous commands)
   */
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

  /**
   * Check for user-configured sketchy patterns
   */
  private checkConfigSketchyPatterns(
    allow: string[],
    result: LintResult,
    sketchyPatterns: Array<string | RegExp>
  ): void {
    for (const entry of allow) {
      for (const pattern of sketchyPatterns) {
        const regex = pattern instanceof RegExp ? pattern : new RegExp(pattern);
        if (regex.test(entry)) {
          this.addWarning(result, `Potentially risky permission pattern: ${entry}`);
          break; // One warning per entry
        }
      }
    }
  }

  /**
   * Check for overly broad wildcard permissions
   */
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
}