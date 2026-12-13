# Notes for agents

## After a push

Installed copies don't update on their own: this is a third-party marketplace,
so auto-update is off. After every push to `main`, tell the user to run these
in Claude Code to pick up the new version:

```
/plugin marketplace update claude-status-band
/reload-plugins
```

The update only installs a new copy when `version` in
`.claude-plugin/plugin.json` changed, so bump it in any push that changes the
mod's behaviour.
