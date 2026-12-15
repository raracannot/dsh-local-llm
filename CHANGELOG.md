# Changelog

## 1.0.2

- Added a guide entry so the panel is reachable from the right Sidebar's guide page.
  (The tab strip's `+` only appears while a pane holds no guide tab.)
- Added Start / Restart / Stop buttons with a shared busy lock.
- Host: serialized all lifecycle operations; added `/restart` and `/health`.
- Host: launch and stop commands are now configuration (`command`, `launchArgs`,
  `stopArgs`, `env`, `dataDir`) with `{context}` `{model}` `{port}` `{dataDir}`
  substitution, so the panel can drive servers other than Strata.

## 1.0.1

- Registered the context-tier picker and the `local-llm` tab type.

## 1.0.0

- Initial version: Host control server and Client panel.
