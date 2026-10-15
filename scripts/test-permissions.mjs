// Checks which tools Jarvis runs without asking (decide in bridge/brain.mjs).
// Read-only work must be 'allow'. Writes, deletes, restarts, and secrets must be 'ask'.
//   node scripts/test-permissions.mjs
import { decide } from '../bridge/brain.mjs'

const allow = [
  'gh issue list -R Jimby3/backlog --state open',
  'gh pr view 12 --json title',
  'gh api repos/Jimby3/backlog/issues --jq ".[].title"',
  'journalctl --user -u jarvis-hud --since "1 hour ago" --no-pager | tail -50',
  'grep -E "error|fail" /tmp/x.log',
  'cd /home/jimby/services/jarvis && git log --oneline -5',
  'git -C /home/jimby/services/jarvis status',
  'git branch -a',
  'systemctl --user status jarvis-hud',
  'docker compose ps',
  'docker logs mealie 2>&1 | tail',
  'find /home/jimby/services -name "*.yml"',
  "sed -n '10,20p' bridge/brain.mjs",
  'crontab -l',
  'tmux ls',
  'curl -s -o /dev/null -w "%{http_code}" http://localhost:8880/health',
  'df -h; free -m; uptime',
  'ls /nope 2>/dev/null',
]
const ask = [
  'rm -rf /tmp/x',
  'git commit -m x',
  'git push jimby hermes',
  'git branch -D old',
  'systemctl --user restart jarvis-hud',
  'docker restart mealie',
  'docker compose up -d',
  'gh issue close 12',
  'gh api -X POST repos/x/issues',
  'echo hi > /tmp/x',
  'cat ~/.hermes/.env',
  'grep KEY /home/jimby/ops/gmail-mcp/credentials.json',
  "sed -i 's/a/b/' file",
  "sed 'w /tmp/out' file",
  'find /tmp -name x -delete',
  'find . -exec rm {} \\;',
  'crontab -r',
  'curl -X POST http://localhost:8642/x',
  'curl https://example.com',
  'journalctl --vacuum-time=1d',
  'ls $(rm x)',
  'ip addr add 1.2.3.4 dev eth0',
  'sort -o out in',
]

let failed = 0
const check = (want, name, input, label) => {
  const got = decide(name, input)
  if (got !== want) failed++
  console.log(`${got === want ? 'ok  ' : 'FAIL'} ${want.padEnd(5)} ${label}${got === want ? '' : ` (got ${got})`}`)
}
for (const command of allow) check('allow', 'Bash', { command }, command)
for (const command of ask) check('ask', 'Bash', { command }, command)
check('allow', 'Read', { file_path: '/home/jimby/services/jarvis/README.md' }, 'Read README.md')
check('ask', 'Read', { file_path: '/home/jimby/.hermes/.env' }, 'Read ~/.hermes/.env')
check('ask', 'Write', { file_path: '/tmp/x' }, 'Write /tmp/x')
check('deny', 'mcp__gmail__send_email', {}, 'gmail send_email')

const total = allow.length + ask.length + 4
console.log(`${total - failed} of ${total} passed`)
process.exit(failed ? 1 : 0)
