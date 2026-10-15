# Approvals from Claude Code sessions (backlog #105)

A Claude Code session in tmux can ask sir for a permission on the HUD.
The HUD shows the same approval card that Jarvis uses for his own commands.

## How it works

1. Claude Code is about to show a permission dialog.
2. Claude Code runs the `PermissionRequest` hook. The hook is type `http`.
3. The hook posts to `http://127.0.0.1:8788/hook/permission`. This is the HUD tools port. It is loopback only, and `tailscale serve` does not publish it.
4. The bridge (`bridge/approvals.mjs`) sends an `approval` frame to every open page. The frame has an id, the command, the tmux session name, and the last words in the transcript.
5. Sir taps Approve or Deny, or says "confirm" or "deny".
6. The bridge returns `allow` or `deny` to the hook. The session continues.

The session dialog stays up while the hook waits. The terminal and the phone app still work. The first answer counts.

| Case | Result |
|---|---|
| No HUD page is open | The hook gets no decision at once. The session dialog works as before. |
| The session is not in tmux (LifeBot, `claude -p` tasks) | Same: no decision, no card. |
| Sir answers in the terminal or on the phone | The bridge sees the tool result in the transcript. The card goes within about 2 s. |
| No answer in 9 minutes | No decision. The card goes. The session dialog stays. |
| The bridge is down | The hook fails as a non-blocking error. The session dialog works as before. |

Several cards wait in a queue. The page shows the oldest one first. A page that connects gets the open cards again.

## Hook settings

Add this block to `~/.claude/settings.json`:

```json
"hooks": {
  "PermissionRequest": [
    {
      "hooks": [
        {
          "type": "http",
          "url": "http://127.0.0.1:8788/hook/permission",
          "timeout": 600,
          "headers": { "X-Tmux-Pane": "$TMUX_PANE" },
          "allowedEnvVars": ["TMUX_PANE"]
        }
      ]
    }
  ]
}
```

`X-Tmux-Pane` gives the tmux session name for the card. A request with no pane gets no card.

## Check

```
JARVIS_BRIDGE_PORT=8797 JARVIS_MCP_PORT=8798 node bridge/server.mjs &
node scripts/test-approvals.mjs
```

Use a test bridge, not the live one. With a page open on the live HUD, the test cards show on that page. The script acts as a page and checks nine cases.

`node scripts/test-permissions.mjs` checks the rules for Jarvis's own commands (`decide` in `bridge/brain.mjs`). Read-only commands run with no card. Writes, deletes, restarts, and secret files show a card.

## Limits

- Auto mode sends few dialogs. A card shows only when the session itself would ask.
- `allow` does not save a rule. The "always allow" options stay in the terminal.
- A sandboxed network request does not run this hook.
