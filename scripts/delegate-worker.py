#!/usr/bin/env python3
"""CLI execution and JSON normalization for delegate's existing task files."""
import datetime as dt
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import uuid
from zoneinfo import ZoneInfo


def read(d, name, default=''):
    p = d / name
    return p.read_text().strip() if p.exists() else default


def reset_time(text, payload):
    # Structured epoch seconds are preferable to the CLI's local display time.
    if isinstance(payload, dict):
        for key in ('resetsAt', 'resets_at'):
            value = payload.get(key)
            if isinstance(value, (int, float)):
                return str(int(value))
        for value in payload.values():
            if isinstance(value, dict):
                found = reset_time('', value)
                if found != 'unknown':
                    return found
    match = re.search(r'(?:try again at|resets?\s+)\s*(.*?)(?:\n|$)', text, re.I)
    if not match:
        return 'unknown'
    stamp = match[1].strip().rstrip('.')
    zone = re.search(r'\(([^)]+)\)', stamp)
    try:
        tz = ZoneInfo(zone[1]) if zone else None
    except (KeyError, ValueError):
        return 'unknown'
    now = dt.datetime.now(tz).replace(tzinfo=None)
    stamp = re.sub(r'\s*\([^)]*\)', '', stamp)
    stamp = re.sub(r'(\d)(st|nd|rd|th)', r'\1', stamp)
    for fmt in ('%b %d, %Y %I:%M %p', '%b %d, %Y %I%p', '%b %d, %I%p', '%b %d, %I:%M%p', '%b %d at %I%p', '%b %d at %I:%M%p', '%I:%M %p', '%I:%M%p', '%I%p'):
        try:
            value = dt.datetime.strptime(stamp, fmt)
        except ValueError:
            continue
        if '%Y' not in fmt:
            value = value.replace(year=now.year)
        if '%b' not in fmt:
            value = value.replace(month=now.month, day=now.day)
        if value <= now and '%b' not in fmt:
            value += dt.timedelta(days=1)
        elif value <= now and '%Y' not in fmt:
            value = value.replace(year=now.year + 1)
        if tz:
            value = value.replace(tzinfo=tz)
        # CLI displays minutes. Wait until the entire displayed minute has passed.
        return str(int(value.timestamp()) + 60)
    return 'unknown'


def execute(d, delegate):
    agent = read(d, 'agent', 'claude')
    session = read(d, 'session-' + agent)
    if not session and agent == 'claude':
        session = str(uuid.uuid4()) if (d / 'session-codex').exists() else read(d, 'session', str(uuid.uuid4()))
    prompt = read(d, 'prompt')
    if agent == 'codex':
        args = [os.environ['DELEGATE_CODEX'], 'exec']
        if session:
            args += ['resume']
        args += ['--json', '--dangerously-bypass-approvals-and-sandbox']
        if session:
            args += [session]
        args += ['-']
    else:
        legacy = (d / 'legacy-session').exists()
        flag = '--resume' if (d / 'session-claude').exists() or legacy else '--session-id'
        args = [os.environ['DELEGATE_CLAUDE'], '-p', prompt, '--permission-mode', 'auto', '--add-dir', str(d), '--output-format', 'json', flag, session]
    result = {'result': '', 'is_error': True, 'session_id': session}
    limit_payload = {}
    try:
        with (d / 'error.log').open('w') as error, (d / 'transcript.jsonl').open('w') as transcript:
            proc = subprocess.Popen(args, stdin=subprocess.PIPE if agent == 'codex' else subprocess.DEVNULL, stdout=transcript, stderr=error)
            proc.communicate(prompt.encode() if agent == 'codex' else None)
        raw = read(d, 'transcript.jsonl')
        if agent == 'claude':
            result = json.loads(raw)
            result['is_error'] = bool(result.get('is_error', True) or proc.returncode)
        else:
            complete = False
            for line in raw.splitlines():
                event = json.loads(line)
                kind = event.get('type')
                if kind == 'thread.started':
                    session = event['thread_id']
                elif kind == 'item.completed' and event.get('item', {}).get('type') == 'agent_message':
                    result['result'] = event['item']['text']
                elif kind == 'turn.completed':
                    complete = True
                elif kind == 'turn.failed':
                    limit_payload = event.get('error', {})
                    result['result'] = limit_payload.get('message', 'Codex turn failed')
                    complete = False
                elif kind == 'error':
                    result['result'] = event.get('message', 'Codex error')
            result.update(session_id=session, is_error=bool(proc.returncode or not complete))
    except (OSError, ValueError) as exc:
        result.update(result=str(exc), is_error=True)
    session = result.get('session_id') or session
    result['session_id'] = session
    if session:
        (d / ('session-' + agent)).write_text(session)
        (d / 'session').write_text(session)
    text = str(result.get('result', '')) + '\n' + read(d, 'error.log')
    normalized = text.replace('’', "'")
    # A nonzero exit alone also covers auth/network errors: it is not a limit signal.
    is_limit = bool(result.get('is_error') and (
        re.search(r"you've hit your (?:usage )?limit", normalized, re.I)
        or result.get('error') == 'rate_limit'))
    if is_limit:
        reset = reset_time(text, limit_payload or result)
        retry = str(int(time.time()) + 300) if reset == 'unknown' else reset
        result.update(limited=True, limit_reset=reset, limit_retry_at=retry)
    if not result.get('is_error'):
        (d.parent / 'both-alerted').unlink(missing_ok=True)
    (d / 'result.json').write_text(json.dumps(result) + '\n')
    (d / 'done').touch()
    subprocess.run([delegate, 'finish', d.name], check=True)


def post(d, findings):
    meta = json.loads(read(d, 'auto.json', '{}'))
    issue = read(d, 'issue') or read(d, 'item')
    repo, number = issue.split('#')
    args = ['gh']
    pr = read(d, 'pr')
    if not pr and meta.get('repo') and meta.get('branch'):
        prs = json.loads(subprocess.check_output(['gh', 'pr', 'list', '-R', 'Jimby3/' + meta['repo'], '--head', meta['branch'], '--json', 'number'], text=True))
        if prs:
            pr = str(prs[0]['number'])
    if pr:
        args += ['pr', 'comment', pr, '-R', 'Jimby3/' + meta.get('repo', repo)]
    else:
        args += ['issue', 'comment', number, '-R', 'Jimby3/' + repo]
    body = d / 'review-findings.md'
    body.write_text(findings)
    subprocess.run(args + ['--body-file', str(body)], check=True)


if __name__ == '__main__':
    command, path, *rest = sys.argv[1:]
    d = Path(path)
    if command == 'current':
        value = d.read_text().strip()
        try:
            current = float(value) > time.time()
        except ValueError:
            current = True  # No reset supplied: retain the block for manual inspection.
        sys.exit(0 if current else 1)
    elif command == 'base':
        meta = json.loads(read(d, 'auto.json', '{}'))
        base = meta.get('base') or read(d, 'base')
        if not base:
            sys.exit('No recorded base. Write the review base commit to the task base file.')
        print(base)
    elif command == 'post':
        post(d, rest[0])
    elif command == 'run':
        execute(d, rest[0])
