# Clank

Store AI agent files and notes in a separate git repository. Git-ignored symlinks make the files visible in your projects.

Common commands:
- **`clank add`** to move files to the overlay.
- **`clank rm`** to remove files from the overlay.
- **`clank link`** to connect overlay files to your project.
- **`clank commit`** to commit changes in the overlay repository.
- **`clank check`** to show overlay status and find misaligned files.
- **`clank files`** to list clank-managed files for piping into tools like `rg`.

## Why a Separate Repository?

Clank stores your AI agent files (CLAUDE.md, commands, notes) in a separate git repository and symlinks them into your project. This separation provides key advantages:

- **Different Review Cadence**: Update agent instructions, commands, and notes without requiring the same review process as production code.
- **Work on Repos You Don't Control**: Add agent context to open source projects or third-party codebases without forking or modifying.
- **Persist Knowledge Across Forks**: Keep your agent context when working across multiple forks of the same project.

## Features

- **Separate Tracking**: Agent files live in their own repository with independent version control.
- **Multi-Agent Support**: Single source file, multiple symlinks (AGENTS.md, CLAUDE.md).
- **Branch-Aware**: Per-branch files follow whatever branch is checked out, in the main repo or in git worktrees.
- **Git Ignored**: Agent files are ignored in the main repo, tracked in the overlay repo.
- **Rules**: Use `.claude/rules/` for modular instructions. Clank copies rules into the project so Claude Code loads them, and auto-generates AGENTS.md with consolidated content for cross-agent compatibility.
- **Three Scopes**: Global (all projects), Project (all branches), Branch (this branch only).

## Installation

```bash
npm install -g clank
```

Or use directly with npx:

```bash
npx clank init
```

## Quick Start

```bash
clank init                    # Create overlay repository (~/.clankover)
cd ~/my-project
clank link                    # Connect project to overlay
clank add CLAUDE.md           # Add agent file (creates symlinks)
clank add notes.md --global   # Add global file (shared across projects)
```

Agent files (CLAUDE.md, AGENTS.md) stay in place; other files go in `clank/`. You can run `clank add` from any subdirectory.

## Commands

### Scope Options

Several commands (`add`, `rm`, `mv`, `diff`, `files`) accept scope flags to choose which scope to operate on:

| Flag | Scope | Shared Across |
|------|-------|---------------|
| `--global`, `-g` | Global | All projects |
| `--project`, `-p` | Project (default) | All branches in project |
| `--branch`, `-b` | Branch | This branch only |

Branch scope works on any branch, whether or not you're in a git worktree. `--worktree` (`-w`) is still accepted as a deprecated alias for `--branch`.

### `clank init [overlay-path]`

Run once to create the overlay repository (default: `~/clankover`) and config file.

```bash
clank init                      # Default: ~/clankover
clank init ~/my-clankover       # Custom location
```

### `clank link [target]`

Create symlinks from the overlay's agent files and notes into your project (current project by default).
Rules are copied rather than linked, and refreshed on each link (see [Rules](#rules)).
Reports a count of what it linked; pass `-v` to list every file.

```bash
clank link              # Link current project to clank
clank link ~/my-project # Link to specific project
clank link -v           # List every linked file
```

### `clank add <file> [options]`

Move a file to the overlay and replace it with a symlink (or with a copy, for a file in `.claude/rules/`). If the file doesn't exist, an empty file is created. Accepts [scope options](#scope-options).

**Options:**
- `-i, --interactive` - Interactively add all unadded files, prompting for scope on each

**Examples:**
```bash
clank add style.md                            # Project scope (default)
clank add style.md --global                   # Global scope
clank add notes.md --branch                   # Branch scope
clank add .claude/commands/review.md --global # Global command
clank add .claude/commands/build.md           # Project command (default)
clank add CLAUDE.md                           # Creates agents.md + agent symlinks
clank add -i                                  # Interactive mode for all unadded files
```

**Interactive mode:**

Running `clank add --interactive` finds all unadded files and prompts for each:

```
Found 3 unadded file(s):

[1/3] clank/notes.md
      (P)roject  (W)orktree  (G)lobal  (S)kip  (Q)uit  [P]:
```

Press a single key to select the scope (default: Project). The summary shows what was added:

```
Added 2 to project, 1 skipped
```

### `clank unlink [target]`

Remove all clank symlinks and rule copies from target directory. A rule copy that was edited in place is kept, so the edits aren't lost.

**Example:**
```bash
clank unlink            # Unlink current directory
clank unlink ~/my-project
```

### `clank commit [-m message]`

Commit all changes in the overlay repository.

**Options:**
- `-m, --message <message>` - Commit message (default: "update")

All commits are prefixed with `[clank]` and include a summary of changed files.

**Example:**
```bash
clank commit                        # Commits with "[clank] update"
clank commit -m "add style guide"   # Commits with "[clank] add style guide"
```

### `clank check` (alias: `status`)

Check for orphaned overlay paths that don't match the target project structure.
Useful when a target project has renamed directories and the overlay needs updating.
Also lists rule copies that are out of date, edited in place, or left from a removed rule.

Outputs an agent-friendly prompt to help fix mismatches.

**Example:**
```bash
clank check
# Found 2 orphaned overlay path(s):
#   notes.md (my-project)
#     Expected dir: packages/old-name
# ...
# To fix with an agent, copy this prompt:
# ──────────────────────────────────────────────────
# The following overlay files no longer match...
```

### `clank files [path]`

List clank-managed files in the current repo as paths relative to your current directory (useful for `xargs rg` workflows).

By default, this includes `clank/` files and agent files (`AGENTS.md`, etc.), but excludes dot-prefixed directories like `.claude/` and `.gemini/`. Use `--hidden` to include those.

**Options:**
- `--hidden` - Include files under dot-prefixed directories (`.claude/`, `.gemini/`)
- `--depth <n>` - Max depth under `clank/` directories (e.g. `--depth 1` includes `*/clank/*.md` but excludes `*/clank/*/*.md`)
- `-0, --null` - NUL-separate output paths (recommended when piping to `xargs`)
- `--no-dedupe` - Disable deduplication of agent files and prompts
- `--linked-only` - Only include symlinks into the overlay
- `--unlinked-only` - Only include non-overlay files/symlinks
- `--global|--project|--branch` - Only include linked files from that scope (implies `--linked-only`)

**Examples:**
```bash
clank files -0 | xargs -0 rg "TODO"
clank files --depth 1
clank files --hidden | rg '^\\.claude/'
clank files .               # Only this directory/subtree (relative to cwd)
```

### `clank rm <files...>` (alias: `remove`)

Remove file(s) from both the overlay repository and the local project symlinks. Accepts [scope options](#scope-options); if omitted, clank detects the scope from the symlink.

**Example:**
```bash
clank rm clank/notes.md            # Remove from whatever scope it belongs to
clank rm style.md --global         # Remove global style guide
```

### `clank mv <files...>` (alias: `move`)

Move or rename file(s) in the overlay. With a [scope option](#scope-options), moves files to that scope. With two arguments and no scope, renames within the current scope.

**Examples:**
```bash
# Rename a file (keeps same scope)
clank mv batch-dry-check.md batch-dry.md

# Promote a branch note to project scope
clank mv clank/notes.md --project

# Share a local command globally
clank mv .claude/commands/test.md --global
```

### `clank vscode`

Generate `.vscode/settings.json` to make clank files visible in VS Code's explorer and search, while still respecting your `.gitignore` rules.

Since clank relies on symlinked files that are git-ignored, VS Code often hides them by default. This command explicitly excludes your gitignored files in `settings.json` while un-hiding the clank folders.

**Options:**
- `--remove` - Remove the clank-generated settings

See [Configuration](#configuration) for `vscodeSettings` and `vscodeGitignore` options.

### `clank help structure`

Show the overlay directory structure and mapping rules.

```bash
clank help structure
```

### `--config <path>` (global option)

Specify a custom config file location (default `~/.config/clank/clank.config.js`).

```bash
clank --config /tmp/test-config.js init /tmp/test-overlay
clank --config /tmp/test-config.js link
```

## Project Symlinks

Clank places symlinks in your project referencing the relevant files in the overlay repository.

```
~/my-project/
├── CLAUDE.md                        # Agent file (→ overlay)
├── AGENTS.md                        # Same content, different name
├── .claude/commands/                # Claude commands (→ overlay)
├── .claude/rules/                   # Claude rules (copies, not symlinks)
├── clank/notes.md                   # Notes and other files (→ overlay)
└── packages/core/
    ├── CLAUDE.md                    # Package-level agent file
    ├── AGENTS.md
    └── clank/architecture.md        # Package-level notes
```

`clank link` configures git to ignore the symlinks.

### Scope Suffixes

If you add a file with the same name at different scopes (e.g., `notes.md` with both `--global` and `--branch`), Clank distinguishes them with suffixes:

```
clank/
├── notes.md           # Global (no suffix)
├── notes-project.md   # Project
└── notes-branch.md    # Branch
```

## Configuration

Global configuration is stored in `~/.config/clank/clank.config.js`:

```javascript
export default {
  overlayRepo: "~/clankover",
  agents: ["agents", "claude"],
  vscodeSettings: "auto",  // "auto" | "always" | "never"
  vscodeGitignore: true,
  ignore: [".obsidian", "*.bak"]
};
```

- `agents` - which symlinks to create for agent files like CLAUDE.md; also controls which agent file/prompt path is preferred for `clank files` output when deduping.
- `vscodeSettings` - when to generate `.vscode/settings.json` to show clank files in VS Code
  - `"auto"` (default): only if project already has a `.vscode` directory
  - `"always"`: always generate settings
  - `"never"`: never auto-generate (you can still run `clank vscode` manually)
- `vscodeGitignore` - add `.vscode/settings.json` to `.git/info/exclude` (default: true)
- `ignore` - glob patterns to skip in the overlay and when scanning for unadded files (e.g., `[".obsidian", "*.bak", ".DS_Store"]`). Matches the path, its basename, or any directory segment. `.claude/worktrees/` is always skipped.

By default, clank creates symlinks for AGENTS.md and CLAUDE.md.
Run `clank unlink` then `clank link` to apply config changes.

## Branch Templates

Customize `global/init/clank/` in your overlay to create starter notes and planning files for new branches. The first time you run `clank link` on a branch (in the main repo or a git worktree), these templates are copied into that branch's overlay directory.

Available placeholders:

- `{{branch_message}}` - "This is branch {branch} of project {project}."
- `{{worktree_message}}` - Same as `{{branch_message}}` (kept for existing templates)
- `{{project_name}}` - Project name from git
- `{{branch_name}}` - Current branch name

## Rules

Store Claude Code rules in `claude/rules/` in your overlay, at any scope, then run `clank link`.

Clank copies each rule into `.claude/rules/` instead of linking it, because Claude Code skips a rule that is a symlink to a file outside the project unless the project approves external includes. A marker line in each copy names its source in the overlay. Edit the source, then run `clank link` in each project to refresh its copies. `clank check` lists copies that are out of date.

`clank link` leaves a copy that was edited in place alone, and `clank check` reports it, so you can move the edits to the source. `clank link` also removes copies of rules that are gone from the overlay.

For agents that read a single file, clank generates AGENTS.md by consolidating `agents.md` with all your rules. Consolidation activates automatically when rules files exist. When there are no rules, all agent files remain symlinks.

## Design Principles

1. **Single source of truth in the overlay** - Files are linked, except rules and the generated AGENTS.md, which `clank link` refreshes
2. **Git-aware** - Automatic project and branch detection
3. **Explicit scopes** - Three levels: global, project, branch
4. **Flat target structure** - All notes show up together in `clank/`

## Reference

### Overlay Repository Structure

```
~/clankover/
├── global/
│   ├── clank/                # Global files (--global)
│   │   └── style.md
│   ├── prompts/              # -> .claude/prompts/, .gemini/prompts/
│   │   └── review.md
│   ├── claude/               # Claude Code specific
│   │   ├── commands/         # -> .claude/commands/
│   │   └── agents/           # -> .claude/agents/
│   ├── gemini/               # Gemini specific
│   │   └── commands/         # -> .gemini/commands/
│   └── init/                 # Templates for new branches
│       └── clank/
│           └── notes.md
└── targets/
    └── my-project/
        ├── agents.md         # Agent instructions (source of truth)
        ├── clank/            # Project files (--project)
        │   └── overview.md
        ├── prompts/          # -> .claude/prompts/, .gemini/prompts/
        │   └── manifest.md
        ├── claude/           # Claude Code specific
        │   ├── settings.json # -> .claude/settings.json
        │   ├── commands/     # -> .claude/commands/
        │   ├── agents/       # -> .claude/agents/
        │   └── rules/        # copied to .claude/rules/ (also consolidated into AGENTS.md)
        ├── gemini/           # Gemini specific
        │   └── commands/     # -> .gemini/commands/
        └── worktrees/        # Per-branch dirs (historical name, kept for compatibility)
            ├── main/
            │   ├── clank/    # Branch files (--branch)
            │   │   └── notes.md
            │   ├── prompts/  # Branch-specific prompts
            │   └── agents.md # Branch agents file (optional)
            └── feature-auth/
                └── clank/
                    └── notes.md
```

## Requirements

- Node.js >= 22.6.0
- Git repository (for project/branch detection)
- macOS, Linux, or [WSL](https://learn.microsoft.com/en-us/windows/wsl/install)

## License

MIT
