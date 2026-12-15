# Changelog

## 1.1.0

- Multi-model: `models` dictionary; each build can be `mode: launch` (strata
  launch) or `mode: profile` (a saved Strata run config run by `strata serve`).
  The panel shows a row of model buttons; `POST /select-model` stops the current
  server and starts the selected build (keeping the tier when it exists there).
- `mode: profile` builds apply a tier by rewriting `--max-context` in the run
  config (first use keeps a `.dsh-backup`). Stop kills the spawned process tree
  (fallback: the listener on the control port).
- Added `launchModel` so `--model` receives the launch name (`ud-iq4_xs`) while
  `model` stays the API model id.
- Verified with official UD-IQ4_XS and SC117 abliterated UD-IQ4_XS.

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
