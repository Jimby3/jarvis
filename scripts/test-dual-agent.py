#!/usr/bin/env python3
"""Exercise delegate and autostart without agent calls or GitHub writes."""
import sys
sys.dont_write_bytecode = True
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import time

SCRIPTS = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('worker', SCRIPTS / 'delegate-worker.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


def script(path, text):
    path.write_text('#!/usr/bin/env python3\n' + text)
    path.chmod(0o755)


with tempfile.TemporaryDirectory(prefix='dual-agent-', dir=Path.home() / '.cache') as temp:
    t = Path(temp)
    root = t / 'tasks'
    root.mkdir()
    binaries = t / 'bin'
    binaries.mkdir()
    env = dict(os.environ, DELEGATE_ROOT=str(root), DELEGATE_CLAUDE=str(binaries / 'claude'),
               DELEGATE_CODEX=str(binaries / 'codex'), DELEGATE_NOTIFY=str(binaries / 'notify'),
               PATH=str(binaries) + ':' + os.environ['PATH'], FAKE_ROOT=str(t))
    script(binaries / 'systemd-run', r'''import os,sys,subprocess,pathlib
args=sys.argv[1:]; env=dict(os.environ); cwd=None; unit=None
while args and args[0] != 'python3':
 arg=args.pop(0)
 if arg=='--unit': unit=args.pop(0)
 elif arg=='--working-directory': cwd=args.pop(0)
 elif arg.startswith('--setenv='):
  k,v=arg[9:].split('=',1);env[k]=v
log=open(pathlib.Path(os.environ['FAKE_ROOT'])/'units.log','a')
p=subprocess.Popen(args,cwd=cwd,env=env,stdin=subprocess.DEVNULL,stdout=log,stderr=log,start_new_session=True)
(pathlib.Path(os.environ['FAKE_ROOT'])/unit).write_text(str(p.pid))
''')
    script(binaries / 'systemctl', r'''import os,sys,pathlib,signal
try:
 pid=int((pathlib.Path(os.environ['FAKE_ROOT'])/sys.argv[-1]).read_text())
 if 'stop' in sys.argv: os.killpg(pid,signal.SIGTERM);sys.exit(0)
 state=pathlib.Path('/proc',str(pid),'stat').read_text().split()[2]
 sys.exit(1 if state=='Z' else 0)
except (OSError,ValueError):sys.exit(1)
''')
    script(binaries / 'notify', r'''import os,pathlib,sys
with (pathlib.Path(os.environ['FAKE_ROOT'])/'notes').open('a') as f:f.write(sys.argv[1]+'\n')
''')
    script(binaries / 'claude', r'''import sys,json,time
prompt=sys.argv[2]
import uuid
uuid.UUID(sys.argv[-1])
if prompt.startswith('sleep'):time.sleep(2)
limited=prompt.startswith(('claude-limit','both-limit'))
print(json.dumps(dict(is_error=limited,result="You've hit your limit · resets 11pm (America/Denver)" if limited else 'Claude result',session_id=sys.argv[-1],resetsAt=int(time.time())+3600)))
sys.exit(1 if limited else 0)
''')
    script(binaries / 'codex', r'''import sys,json,pathlib,os
prompt=sys.stdin.read()
with (pathlib.Path(os.environ['FAKE_ROOT'])/'codex-args').open('a') as f:f.write(json.dumps(sys.argv[1:])+'\n')
print(json.dumps(dict(type='thread.started',thread_id='codex-session')))
if prompt.startswith('auth-failure'):
 print(json.dumps(dict(type='turn.failed',error=dict(message='Unauthorized'))));sys.exit(1)
if prompt.startswith('unknown-limit'):
 print(json.dumps(dict(type='turn.failed',error=dict(message='You’ve hit your usage limit. Try again later.'))));sys.exit(1)
if prompt.startswith(('both-limit','codex-limit')):
 print(json.dumps(dict(type='turn.failed',error=dict(message='You’ve hit your usage limit. Try again at Dec 31st, 2099 11:00 PM.'))));sys.exit(1)
print(json.dumps(dict(type='item.completed',item=dict(type='agent_message',text='Review finding: fix a bug' if prompt.startswith('Review git diff') else 'Codex result'))))
print(json.dumps(dict(type='turn.completed',usage={})))
''')
    script(binaries / 'gh', r'''import sys,os,pathlib,json
with (pathlib.Path(os.environ['FAKE_ROOT'])/'gh.log').open('a') as f:f.write(json.dumps(sys.argv[1:])+'\n')
if sys.argv[1:3]==['issue','list']:print((pathlib.Path(os.environ['FAKE_ROOT'])/'issues.json').read_text())
elif sys.argv[1:3]==['pr','list']:print('[]')
''')

    def run(*args, ok=True):
        p = subprocess.run([str(SCRIPTS / 'delegate'), *args], env=env, text=True, capture_output=True)
        if ok:
            assert p.returncode == 0, (args, p.stdout, p.stderr)
        return p

    def state(task):
        return next(line.split()[1] for line in run('list').stdout.splitlines() if line.split()[0] == task)

    def wait(task, expected='done'):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if state(task) == expected:
                return
            time.sleep(.1)
        raise AssertionError((task, state(task), (t / 'units.log').read_text()))

    count = 9000

    def start(prompt, agent='claude', folder=None):
        global count
        count += 1
        folder = folder or t / f'folder{count}'
        folder.mkdir(exist_ok=True)
        output = run('start', str(folder), prompt, f'backlog#{count}', '--agent', agent).stdout
        return output.split()[1].rstrip(':')

    try:
        a = start('normal')
        wait(a)
        b = start('normal', 'codex')
        wait(b)
        assert json.loads((root / b / 'result.json').read_text())['session_id'] == 'codex-session'
        run('answer', b, 'continue')
        wait(b)
        assert 'resume' in json.loads((t / 'codex-args').read_text().splitlines()[-1])
        assert 'Agent: codex' in run('show', b).stdout
        print('PASS both agents finish; Codex session resumes')

        c = start('claude-limit')
        wait(c)
        assert (root / c / 'agent').read_text().strip() == 'codex'
        assert 'Previous claude result:' in (root / c / 'prompt').read_text()
        assert (root / 'limit-claude').exists()
        print('PASS Claude limit hands off with context')
        (root / 'limit-claude').unlink()

        d = start('both-limit')
        wait(d, 'limited')
        assert '2099' not in (root / 'limit-codex').read_text()  # Stored epoch, not display text.
        assert float((root / 'limit-codex').read_text()) > time.time()
        e = start('normal')
        wait(e, 'limited')
        assert 'State: limited' in run('show', e).stdout
        assert 'Codex retry:' in run('show', e).stdout
        assert (t / 'notes').read_text().count('Both agents limited.') == 1
        (root / 'limit-codex').write_text('1')
        # The successful replacement prompt avoids another synthetic exhaustion.
        (root / d / 'prompt').write_text('normal after reset')
        run('next')
        wait(d)
        wait(e)
        assert (root / d / 'agent').read_text().strip() == 'codex'
        print('PASS both limits pause, alert once, and recover on the first reset')
        (root / 'limit-claude').unlink()
        reverse = start('codex-limit', 'codex')
        wait(reverse)
        assert (root / reverse / 'agent').read_text().strip() == 'claude'
        assert (root / reverse / 'session-claude').read_text().strip() != 'codex-session'
        (root / 'limit-codex').unlink()
        print('PASS Codex limit starts Claude with a separate session')

        folder = t / 'review-repo'
        folder.mkdir()
        subprocess.run(['git', 'init', '-q', str(folder)], check=True)
        subprocess.run(['git', '-C', str(folder), '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'base'], check=True)
        original = start('normal', folder=folder)
        wait(original)
        result = run('review', original)
        review = result.stdout.split()[1]
        wait(review)
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if (root / original / 'prompt').read_text().startswith('Fix these review findings') and state(original) == 'done':
                break
            time.sleep(.1)
        else:
            raise AssertionError((t / 'units.log').read_text())
        calls = [json.loads(line) for line in (t / 'gh.log').read_text().splitlines()]
        assert any(c[:2] == ['issue', 'comment'] and '--body-file' in c for c in calls)
        assert (root / original / 'agent').read_text().strip() == 'claude'
        print('PASS review posts findings and starts the original agent fix round')

        active = start('sleep now')
        assert run('review', active, ok=False).returncode != 0
        run('stop', active)
        assert run('start', str(folder), 'x', 'backlog#9999', '--agent', 'bad', ok=False).returncode != 0
        print('PASS active review and invalid agents are refused')

        (root / original / 'pr').write_text('123')
        (root / original / 'auto.json').write_text(json.dumps({'repo': 'jarvis', 'base': (root / original / 'base').read_text().strip()}))
        review = run('review', original).stdout.split()[1]
        wait(review)
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            calls = [json.loads(line) for line in (t / 'gh.log').read_text().splitlines()]
            if any(c[:3] == ['pr', 'comment', '123'] for c in calls) and state(original) == 'done':
                break
            time.sleep(.1)
        else:
            raise AssertionError('PR review did not complete')
        assert any(c[:3] == ['pr', 'comment', '123'] and 'Jimby3/jarvis' in c for c in calls)
        print('PASS review posts to an existing PR')

        bad = start('auth-failure', 'codex')
        wait(bad, 'failed')
        assert not json.loads((root / bad / 'result.json').read_text()).get('limited')
        print('PASS authentication failure does not trigger failover')

        shared = t / 'shared'
        first = start('sleep now', folder=shared)
        second = start('normal', 'codex', folder=shared)
        assert state(first) == 'running' and state(second) == 'queued'
        wait(first)
        wait(second)
        print('PASS the folder lock applies across agents')

        assert worker.reset_time('You’ve hit your usage limit. Try again later.', {}) == 'unknown'
        assert worker.reset_time('', {'resetsAt': 2000000000}) == '2000000000'
        print('PASS unknown reset remains unknown; structured reset is preserved')
        (root / 'limit-claude').write_text(str(int(time.time()) + 3600))
        before_retry = int(time.time())
        unknown = start('unknown-limit', 'codex')
        wait(unknown, 'limited')
        result = json.loads((root / unknown / 'result.json').read_text())
        assert result['limit_reset'] == 'unknown'
        assert before_retry + 300 <= int(result['limit_retry_at']) <= int(time.time()) + 300
        assert (root / 'limit-codex').read_text().strip() == result['limit_retry_at']
        run('next')
        assert state(unknown) == 'limited'
        alerts = (t / 'notes').read_text().count('Both agents limited.')
        (root / 'limit-codex').write_text('1')
        run('next')
        wait(unknown, 'limited')
        assert (t / 'notes').read_text().count('Both agents limited.') == alerts
        assert int((root / 'limit-codex').read_text()) > time.time()
        (root / unknown / 'prompt').write_text('normal after unknown reset retry')
        (root / 'limit-codex').write_text('1')
        run('next')
        wait(unknown)
        assert (root / unknown / 'agent').read_text().strip() == 'codex'
        print('PASS unknown resets retry without repeated alerts and resume when eligible')

        subprocess.run([str(SCRIPTS / 'items'), 'auto', 'backlog#42', 'codex'], env=env, check=True, capture_output=True)
        calls = [json.loads(line) for line in (t / 'gh.log').read_text().splitlines()]
        assert any(c[:3] == ['issue', 'edit', '42'] and 'agent/codex' in c for c in calls)
        before = len(calls)
        bad = subprocess.run([str(SCRIPTS / 'items'), 'auto', 'backlog#42', 'bad'], env=env, capture_output=True)
        assert bad.returncode != 0
        assert len((t / 'gh.log').read_text().splitlines()) == before
        print('PASS items sets the agent label and rejects invalid agents before writes')

        # Autostart uses only fake GitHub, git, and delegate commands.
        auto = t / 'auto'
        auto.mkdir()
        fakehome = t / 'home'
        fakehome.mkdir()
        script(binaries / 'git', r'''import sys,pathlib,os,json
with (pathlib.Path(os.environ['FAKE_ROOT'])/'git.log').open('a') as f:f.write(json.dumps(sys.argv[1:])+'\n')
args=sys.argv[1:]
if args[:1]==['-C']:args=args[2:]
if args==['branch','--show-current']:print('hermes')
elif args[:2]==['remote','-v']:pass
elif args[:2]==['worktree','add']:pathlib.Path(args[-2]).mkdir(parents=True)
elif args[:1]==['rev-parse']:print('abcdef')
else:raise SystemExit('Unexpected git call: '+repr(args))
''')
        script(binaries / 'delegate-auto', r'''import os,sys,pathlib
root=pathlib.Path(os.environ['DELEGATE_ROOT']);args=sys.argv[1:]
if args[0]=='list':
 for p in root.glob('*/agent'):print(p.parent.name,'running',p.read_text().strip())
elif args[0]=='start':
 n=args[3].split('#')[1];d=root/('test-'+n);d.mkdir();(d/'dir').write_text(args[1]);(d/'agent').write_text(args[-1]);print('started',d.name)
elif args[0]!='next':raise SystemExit('Unexpected delegate call')
''')
        issues = []
        for n, agent in enumerate(['claude', 'codex', 'claude', 'codex'], 1):
            issues.append(dict(number=n, title='test', body='', labels=[{'name': 'project/claude-improvement'}, {'name': 'project/trading-desk'}, {'name': 'agent/' + agent}], createdAt=str(n)))
        (t / 'issues.json').write_text(json.dumps(issues))
        autoenv = dict(env, DELEGATE_ROOT=str(auto), DELEGATE_HOME=str(fakehome), DELEGATE_BIN=str(binaries / 'delegate-auto'))
        for _ in range(2):
            subprocess.run(['node', str(SCRIPTS / 'autostart.mjs')], env=autoenv, check=True, capture_output=True, text=True)
        agents = sorted(p.read_text().strip() for p in auto.glob('*/agent'))
        assert agents == ['claude', 'codex'], agents
        gitcalls = [json.loads(line) for line in (t / 'git.log').read_text().splitlines()]
        assert all(c[1] == str(fakehome / 'services/trading-desk') for c in gitcalls)
        assert all(json.loads(p.read_text())['project'] == 'trading-desk' for p in auto.glob('*/auto.json'))
        print('PASS autostart runs one task per agent and prefers the service project')
    finally:
        for p in t.glob('jarvis-task-*'):
            try:
                pid = int(p.read_text())
                os.killpg(pid, signal.SIGTERM)
            except (OSError, ValueError):
                pass
