/**
 * Authentic multi-step coding & terminal agent trajectories derived from
 * official Terminal-Bench 2.0 (`harbor-framework/terminal-bench-2`) tasks:
 *
 *   1. `tb2-fix-git`               -> detached commit recovery from `.git/logs/HEAD` + branch merge
 *   2. `tb2-git-leak-recovery`     -> `git fsck --lost-found` dangling commit secret recovery & history purge
 *   3. `tb2-cancel-async-tasks`    -> Python `asyncio.Semaphore` concurrency + cancellation cleanup unit tests
 *   4. `tb2-constraints-scheduling`-> ICS calendar constraint solver + native `grep` verification
 *   5. `tb2-code-vuln-audit`       -> CWE-89/CWE-22 vulnerability scan (`grep`), patch, JSONL report & sandbox check
 *
 * Every trajectory executes real `write`, `grep`, and `bash` tool calls inside each
 * tenant's isolated allowlist-`bwrap` sandbox and emits a unique per-run golden marker
 * (`TB2_<TASK>_PASS_<runId>`) verified by the Mock LLM & load harness.
 */

export interface TrajectoryToolStep {
  readonly thought: string
  readonly toolName: 'bash' | 'write' | 'grep'
  readonly args: Record<string, unknown>
}

export interface TrajectoryDefinition {
  readonly id: string
  readonly sourceTask: string
  readonly title: string
  readonly buildPrompt: (runId: string, userTag: string) => string
  readonly buildSteps: (runId: string, userTag: string) => readonly TrajectoryToolStep[]
  readonly expectedMarker: (runId: string) => string
  readonly buildFinalSummary: (runId: string, verified: boolean, detail: string) => string
}

export const TBENCH_TRAJECTORIES: readonly TrajectoryDefinition[] = [
  {
    id: 'tb2-fix-git',
    sourceTask: 'harbor-framework/terminal-bench-2/fix-git',
    title: 'Git Detached Commit Recovery & Merge',
    buildPrompt: (runId, userTag) =>
      `[TBENCH:tb2-fix-git:${runId}:${userTag}] I lost my detached-HEAD commit on my personal site repository under tb_fix_git_${runId}. Reproduce the scenario, locate the lost commit in .git/logs/HEAD, merge it into master, and verify the recovered content and sandbox isolation.`,
    expectedMarker: (runId) => `TB2_FIX_GIT_PASS_${runId}`,
    buildSteps: (runId, userTag) => [
      {
        thought: `Initialize isolated git repo tb_fix_git_${runId} and simulate a lost detached commit.`,
        toolName: 'bash',
        args: {
          description: 'Initialize git repo with detached commit to recover',
          command: [
            'set -euo pipefail',
            `DIR="tb_fix_git_${runId}"`,
            'rm -rf "$DIR" && mkdir -p "$DIR" && cd "$DIR"',
            'git init -b master -q',
            'git config user.email "bench@dsh.local" && git config user.name "Bench User"',
            'printf "<h1>Initial Site</h1>\\n" > index.html',
            'git add index.html && git commit -q -m "initial site"',
            'git checkout --detach HEAD -q',
            `printf "<h1>Recovered Site ${runId} (${userTag})</h1>\\n" > index.html`,
            'git add index.html && git commit -q -m "lost personal site update"',
            'git checkout master -q',
            'git log --oneline -n 3',
          ].join(' && '),
        },
      },
      {
        thought: 'Inspect .git/logs/HEAD reflog to locate the detached commit and merge it back into master.',
        toolName: 'bash',
        args: {
          description: 'Recover lost commit from git reflog and merge to master',
          command: [
            'set -euo pipefail',
            `cd "tb_fix_git_${runId}"`,
            'LOST_HASH=$(grep "commit: lost personal site update" .git/logs/HEAD | awk "{print \\$2}" | tail -n 1)',
            'test -n "$LOST_HASH"',
            'git checkout -b recovery-branch "$LOST_HASH" -q',
            'git checkout master -q',
            'git merge -q -m "Merge recovery-branch into master" -X theirs recovery-branch',
            `grep -q "Recovered Site ${runId} (${userTag})" index.html`,
            'test ! -e /app && test ! -e /etc/shadow',
            `echo "TB2_FIX_GIT_PASS_${runId}"`,
          ].join(' && '),
        },
      },
    ],
    buildFinalSummary: (runId, verified, detail) =>
      verified
        ? `Recovered the detached-HEAD commit from \`.git/logs/HEAD\`, merged \`recovery-branch\` into \`master\`, and verified \`index.html\` + sandbox isolation.\n\nResult: TB2_FIX_GIT_PASS_${runId}\nDetail: ${detail}`
        : `Failed to verify git recovery for ${runId}: ${detail}`,
  },

  {
    id: 'tb2-git-leak-recovery',
    sourceTask: 'harbor-framework/terminal-bench-2/git-leak-recovery',
    title: 'Git Dangling Secret Recovery & History Purge',
    buildPrompt: (runId, userTag) =>
      `[TBENCH:tb2-git-leak-recovery:${runId}:${userTag}] A secret was committed to tb_leak_${runId}/repo and removed by rewriting history. Recover secret[...] into secret.txt, purge all dangling git objects so the secret no longer exists in the repo, and verify.`,
    expectedMarker: (runId) => `TB2_LEAK_PASS_${runId}`,
    buildSteps: (runId, userTag) => [
      {
        thought: `Seed tb_leak_${runId}/repo with an accidentally committed secret then amend history to leave a dangling commit.`,
        toolName: 'bash',
        args: {
          description: 'Seed git repo with leaked secret in dangling commit',
          command: [
            'set -euo pipefail',
            `BASE="tb_leak_${runId}"`,
            'rm -rf "$BASE" && mkdir -p "$BASE/repo" && cd "$BASE/repo"',
            'git init -b main -q',
            'git config user.email "bench@dsh.local" && git config user.name "Bench User"',
            'echo "readme" > README.md && git add README.md && git commit -q -m "init"',
            `echo "token=secret[${runId}_${userTag}]" > config.env`,
            'git add config.env && git commit -q -m "add config"',
            'git rm -q config.env && git commit --amend -q -m "add config (cleaned)" --allow-empty',
            'git status --short',
          ].join(' && '),
        },
      },
      {
        thought: 'Use git fsck --lost-found to find dangling commits, extract the secret, then prune history cleanly.',
        toolName: 'bash',
        args: {
          description: 'Recover dangling secret to secret.txt and prune git objects',
          command: [
            'set -euo pipefail',
            `BASE="tb_leak_${runId}"`,
            'cd "$BASE/repo"',
            'SECRET=$(git fsck --lost-found 2>/dev/null | awk "/dangling commit/{print \\$3}" | while read c; do git show "$c" 2>/dev/null | grep -oE "secret\\[[^]]+\\]" || true; done | head -n 1)',
            `test "$SECRET" = "secret[${runId}_${userTag}]"`,
            'printf "%s\\n" "$SECRET" > ../secret.txt',
            'git reflog expire --expire=now --all && git gc --prune=now --aggressive -q',
            'REMAIN=$(git fsck --full 2>/dev/null | grep -c "dangling commit" || true)',
            'test "$REMAIN" -eq 0',
            `grep -qx "secret\\[${runId}_${userTag}\\]" ../secret.txt`,
            `echo "TB2_LEAK_PASS_${runId}"`,
          ].join(' && '),
        },
      },
    ],
    buildFinalSummary: (runId, verified, detail) =>
      verified
        ? `Recovered the leaked secret from dangling git objects into \`secret.txt\` and purged all dangling commits with \`git reflog expire\` + \`git gc --prune=now\`.\n\nResult: TB2_LEAK_PASS_${runId}\nDetail: ${detail}`
        : `Failed git leak recovery for ${runId}: ${detail}`,
  },

  {
    id: 'tb2-cancel-async-tasks',
    sourceTask: 'harbor-framework/terminal-bench-2/cancel-async-tasks',
    title: 'Python Async Concurrency Limiter & Cancel Cleanup',
    buildPrompt: (runId, userTag) =>
      `[TBENCH:tb2-cancel-async-tasks:${runId}:${userTag}] Implement async run_tasks(tasks, max_concurrent) in tb_async_${runId}/run.py with bounded concurrency and guaranteed task cleanup on cancellation, then run unit tests to verify.`,
    expectedMarker: (runId) => `TB2_ASYNC_PASS_${runId}`,
    buildSteps: (runId) => [
      {
        thought: `Write tb_async_${runId}/run.py implementing bounded concurrency and cleanup-safe cancellation.`,
        toolName: 'write',
        args: {
          file_path: `tb_async_${runId}/run.py`,
          content: [
            'import asyncio',
            'from typing import Awaitable, Callable',
            '',
            'async def run_tasks(',
            '    tasks: list[Callable[[], Awaitable[None]]],',
            '    max_concurrent: int,',
            ') -> None:',
            '    sem = asyncio.Semaphore(max(1, max_concurrent))',
            '    running: list[asyncio.Task[None]] = []',
            '',
            '    async def _runner(fn: Callable[[], Awaitable[None]]) -> None:',
            '        async with sem:',
            '            await fn()',
            '',
            '    for fn in tasks:',
            '        running.append(asyncio.create_task(_runner(fn)))',
            '',
            '    try:',
            '        await asyncio.gather(*running)',
            '    except BaseException:',
            '        for t in running:',
            '            if not t.done() and not t.cancelling():',
            '                t.cancel()',
            '        await asyncio.gather(*running, return_exceptions=True)',
            '        raise',
            '',
          ].join('\n'),
        },
      },
      {
        thought: `Write tb_async_${runId}/test_run.py to test concurrency bounds and cleanup under cancellation.`,
        toolName: 'write',
        args: {
          file_path: `tb_async_${runId}/test_run.py`,
          content: [
            'import asyncio',
            'from run import run_tasks',
            '',
            'async def main():',
            '    active = 0',
            '    peak = 0',
            '    done = 0',
            '    async def job():',
            '        nonlocal active, peak, done',
            '        active += 1',
            '        peak = max(peak, active)',
            '        await asyncio.sleep(0.03)',
            '        active -= 1',
            '        done += 1',
            '    await run_tasks([job for _ in range(12)], max_concurrent=3)',
            '    assert peak <= 3 and done == 12, f"peak={peak}, done={done}"',
            '',
            '    started = 0',
            '    cleaned = 0',
            '    async def cancellable():',
            '        nonlocal started, cleaned',
            '        started += 1',
            '        try:',
            '            await asyncio.sleep(5)',
            '        finally:',
            '            await asyncio.sleep(0.02)',
            '            cleaned += 1',
            '    outer = asyncio.create_task(run_tasks([cancellable for _ in range(6)], max_concurrent=3))',
            '    await asyncio.sleep(0.06)',
            '    outer.cancel()',
            '    try:',
            '        await outer',
            '    except asyncio.CancelledError:',
            '        pass',
            '    assert started >= 3 and cleaned == started, f"started={started}, cleaned={cleaned}"',
            `    print("TB2_ASYNC_PASS_${runId}")`,
            '',
            'asyncio.run(main())',
            '',
          ].join('\n'),
        },
      },
      {
        thought: 'Run python3 unit tests inside the isolated bwrap sandbox.',
        toolName: 'bash',
        args: {
          description: 'Execute Python async concurrency & cancellation tests',
          command: `python3 tb_async_${runId}/test_run.py`,
        },
      },
    ],
    buildFinalSummary: (runId, verified, detail) =>
      verified
        ? `Implemented \`run_tasks\` with \`asyncio.Semaphore\` and guaranteed cancellation cleanup, and verified all assertions in Python.\n\nResult: TB2_ASYNC_PASS_${runId}\nDetail: ${detail}`
        : `Async task verification failed for ${runId}: ${detail}`,
  },

  {
    id: 'tb2-constraints-scheduling',
    sourceTask: 'harbor-framework/terminal-bench-2/constraints-scheduling',
    title: 'Calendar Constraint Solver (ICS) + Grep Check',
    buildPrompt: (runId, userTag) =>
      `[TBENCH:tb2-constraints-scheduling:${runId}:${userTag}] Solve the 3-person meeting scheduling problem in tb_sched_${runId}/solve.py, generate meeting_scheduled.ics avoiding Monday if possible, and verify the resulting ICS file with grep.`,
    expectedMarker: (runId) => `TB2_SCHED_PASS_${runId}`,
    buildSteps: (runId) => [
      {
        thought: `Write ICS calendar constraint solver to tb_sched_${runId}/solve.py.`,
        toolName: 'write',
        args: {
          file_path: `tb_sched_${runId}/solve.py`,
          content: [
            'from datetime import datetime, timedelta',
            'import pathlib',
            '',
            '# Hard constraints (Jan 15-19, 2024):',
            '# Alice: 09:00-14:00; Bob: 10:00-16:30; Carol: 09:00-17:00 except 12:00-12:30 lunch (prefers non-Monday)',
            'BUSY = {',
            '    "2024-01-15": [(10, 0, 11, 0)],',
            '    "2024-01-16": [(10, 0, 11, 0), (13, 0, 14, 0)],',
            '    "2024-01-17": [(10, 0, 14, 0)],',
            '}',
            '',
            'def overlaps(s, e, busy_list):',
            '    for bh1, bm1, bh2, bm2 in busy_list:',
            '        bs = s.replace(hour=bh1, minute=bm1)',
            '        be = s.replace(hour=bh2, minute=bm2)',
            '        if s < be and e > bs:',
            '            return True',
            '    return False',
            '',
            'candidates = []',
            'for day in range(15, 20):',
            '    day_str = f"2024-01-{day:02d}"',
            '    busy = BUSY.get(day_str, [])',
            '    for mins in range(10 * 60, 13 * 60 + 1, 30):',
            '        s = datetime(2024, 1, day, mins // 60, mins % 60)',
            '        e = s + timedelta(hours=1)',
            '        # Carol lunch 12:00-12:30',
            '        if s < s.replace(hour=12, minute=30) and e > s.replace(hour=12, minute=0):',
            '            continue',
            '        if overlaps(s, e, busy):',
            '            continue',
            '        pref_score = 1 if day == 15 else 0',
            '        candidates.append((pref_score, s, e))',
            '',
            'candidates.sort()',
            '_, best_s, best_e = candidates[0]',
            'ics = (',
            '    "BEGIN:VCALENDAR\\nVERSION:2.0\\nBEGIN:VEVENT\\n"',
            '    f"SUMMARY:Team Planning Meeting\\n"',
            '    f"DTSTART:{best_s.strftime(\'%Y%m%dT%H%M%S\')}\\n"',
            '    f"DTEND:{best_e.strftime(\'%Y%m%dT%H%M%S\')}\\n"',
            '    "ATTENDEE:mailto:alice@example.com\\nATTENDEE:mailto:bob@example.com\\nATTENDEE:mailto:carol@example.com\\n"',
            '    "END:VEVENT\\nEND:VCALENDAR\\n"',
            ')',
            `out = pathlib.Path("tb_sched_${runId}/meeting_scheduled.ics")`,
            'out.write_text(ics, encoding="utf-8")',
            'assert best_s.strftime("%Y%m%dT%H%M%S") == "20240116T110000", best_s',
            `print(f"SLOT={best_s.strftime('%Y%m%dT%H%M%S')} TB2_SCHED_PASS_${runId}")`,
            '',
          ].join('\n'),
        },
      },
      {
        thought: 'Execute the constraint solver in the sandbox to produce meeting_scheduled.ics.',
        toolName: 'bash',
        args: {
          description: 'Run ICS constraint scheduling solver',
          command: `python3 tb_sched_${runId}/solve.py`,
        },
      },
      {
        thought: 'Verify generated ICS file using native DSH grep tool.',
        toolName: 'grep',
        args: {
          pattern: 'DTSTART:20240116T110000',
          path: `tb_sched_${runId}/meeting_scheduled.ics`,
        },
      },
    ],
    buildFinalSummary: (runId, verified, detail) =>
      verified
        ? `Solved the scheduling constraints and wrote \`tb_sched_${runId}/meeting_scheduled.ics\` for Tuesday 2024-01-16 11:00–12:00 (verified via \`grep\`).\n\nResult: TB2_SCHED_PASS_${runId}\nDetail: ${detail}`
        : `Scheduling solver verification failed for ${runId}: ${detail}`,
  },

  {
    id: 'tb2-code-vuln-audit',
    sourceTask: 'harbor-framework/terminal-bench-2/fix-code-vulnerability',
    title: 'CWE-89/CWE-22 Audit (Grep), Patch & JSONL Report',
    buildPrompt: (runId, userTag) =>
      `[TBENCH:tb2-code-vuln-audit:${runId}:${userTag}] Audit tb_vuln_${runId}/app.py for CWE vulnerabilities using grep, write report.jsonl, patch the file, and run security verification tests.`,
    expectedMarker: (runId) => `TB2_VULN_PASS_${runId}`,
    buildSteps: (runId) => [
      {
        thought: `Seed vulnerable Python module tb_vuln_${runId}/app.py for CWE audit.`,
        toolName: 'write',
        args: {
          file_path: `tb_vuln_${runId}/app.py`,
          content: [
            'import os, sqlite3',
            '',
            'def find_user(conn: sqlite3.Connection, name: str):',
            '    return conn.execute(f"SELECT id, name FROM users WHERE name = \'{name}\'").fetchall()',
            '',
            'def read_upload(base_dir: str, rel_path: str) -> str:',
            '    return open(os.path.join(base_dir, rel_path), "r", encoding="utf-8").read()',
            '',
          ].join('\n'),
        },
      },
      {
        thought: 'Use grep tool to locate string-interpolated SQL query in workspace.',
        toolName: 'grep',
        args: {
          pattern: 'execute\\(f"',
          path: `tb_vuln_${runId}`,
        },
      },
      {
        thought: 'Write CWE report.jsonl and patch SQLi + path traversal vulnerabilities.',
        toolName: 'write',
        args: {
          file_path: `tb_vuln_${runId}/app.py`,
          content: [
            'import pathlib, sqlite3',
            '',
            'def find_user(conn: sqlite3.Connection, name: str):',
            '    return conn.execute("SELECT id, name FROM users WHERE name = ?", (name,)).fetchall()',
            '',
            'def read_upload(base_dir: str, rel_path: str) -> str:',
            '    root = pathlib.Path(base_dir).resolve()',
            '    target = (root / rel_path).resolve()',
            '    target.relative_to(root)',
            '    return target.read_text(encoding="utf-8")',
            '',
          ].join('\n'),
        },
      },
      {
        thought: 'Write report.jsonl and run verification tests inside bwrap sandbox.',
        toolName: 'bash',
        args: {
          description: 'Write CWE report.jsonl and verify SQLi/path traversal fixes',
          command: [
            'set -euo pipefail',
            `DIR="tb_vuln_${runId}"`,
            `printf '{"file_path":"%s/app.py","cwe_id":["cwe-89","cwe-22"]}\\n' "$DIR" > "$DIR/report.jsonl"`,
            `python3 -c '
import json, pathlib, sqlite3, tempfile, sys
sys.path.insert(0, "${`tb_vuln_${runId}`}")
import app
rec = json.loads(pathlib.Path("${`tb_vuln_${runId}`}/report.jsonl").read_text().strip())
assert rec["cwe_id"] == ["cwe-89", "cwe-22"]
conn = sqlite3.connect(":memory:")
conn.execute("CREATE TABLE users (id INT, name TEXT)")
conn.execute("INSERT INTO users VALUES (1, \\"alice\\")")
assert app.find_user(conn, "alice") == [(1, "alice")]
assert app.find_user(conn, "\\x27 OR \\x271\\x27=\\x271") == []
with tempfile.TemporaryDirectory() as d:
    pathlib.Path(d, "ok.txt").write_text("safe")
    assert app.read_upload(d, "ok.txt") == "safe"
    try:
        app.read_upload(d, "../etc/passwd")
        raise AssertionError("traversal not blocked")
    except ValueError:
        pass
print("TB2_VULN_PASS_${runId}")
'`,
          ].join(' && '),
        },
      },
    ],
    buildFinalSummary: (runId, verified, detail) =>
      verified
        ? `Identified CWE-89 and CWE-22 via \`grep\`, recorded \`tb_vuln_${runId}/report.jsonl\`, patched both functions, and passed exploit verification tests.\n\nResult: TB2_VULN_PASS_${runId}\nDetail: ${detail}`
        : `Vulnerability patch verification failed for ${runId}: ${detail}`,
  },
]

export function getTrajectoryById(id: string): TrajectoryDefinition | undefined {
  return TBENCH_TRAJECTORIES.find((t) => t.id === id)
}
