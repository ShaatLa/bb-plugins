# bb-plugins

## Public repository

- Use neutral examples in commit messages, READMEs, docs, skills, tests and fixtures.
- Exclude private project, customer and repository names, real task keys, bb thread, project and run IDs, and other captured identifiers.
- Omit quotes from the owner or project messages, and captured real events or logs.
- Use `proj_example`, `thr_example`, `EXA-1`, `example/ready-check` and `owner/repo` as placeholders.
- Describe incident behavior only. Keep existing history untouched.

## Plugin settings

- Keep full agent access to plugin settings. Read and change one field per operation, never whole objects.
- Define global settings as native fields with `bb.settings.define`. Use `bb plugin config <id>` to list them and `bb plugin config <id> set <key> <value>` or `unset <key>` to change one.
- Provide per-project CLI `bb <plugin> config get [<key>] --project <id>` and `bb <plugin> config set <key> <value> --project <id>`.
- Also provide RPC `config.get {projectId, key?}` and `config.set {projectId, key, value}`. Validate and return only that key.
- Keep existing whole-object calls working.

## Settings UI

- Save each setting independently and immediately after the user's action. Save switches and selects on change. Save text and number fields on blur or Enter once valid.
- Do not add settings Save buttons.
- Put each row's title and hint on the left and its control on the right.
- Show inline errors for invalid values and do not save them.
- Keep Create or Save buttons in dialogs for creating or editing separate objects.

## Releasing a plugin

- Bump `version` in the plugin's `package.json`, push to `main` and let CI tag `<entry>/vX.Y.Z`.
- Install locally via `scripts/install-release.sh <entry> [version]`. Never copy by hand.
- Never run `bb plugin remove` to change an installed plugin's source. It deletes the plugin's settings, secrets and schedules.
