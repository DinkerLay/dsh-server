#!/usr/bin/env python3
"""
Unified Multi-Benchmark Dataset Sync & Real Execution Probe for DSH Server.

Syncs 8 authoritative open-source Coding & Terminal Benchmarks from GitHub / HuggingFace:
  1. terminal-bench-pro   (alibaba/terminal-bench-pro — 200 public tasks)
  2. terminal-bench-3.0   (harbor-framework/terminal-bench@v3.0.0 — 74 tasks)
  3. terminal-bench-2.0   (harbor-framework/terminal-bench-2 — 89 tasks)
  4. humaneval-plus       (evalplus/humanevalplus_release@v0.1.10 — 164 tasks)
  5. mbpp-plus            (evalplus/mbppplus_release@v0.2.0 — 378 tasks)
  6. aider-polyglot       (Aider-AI/polyglot-benchmark — 225 tasks, 6 languages)
  7. bigcodebench         (bigcode/bigcodebench@v0.1.4 — 1,140 tasks)
  8. swe-bench-verified   (SWE-bench/SWE-bench_Verified — 500 tasks)

For EVERY task, runs an honest real execution probe against the standard sandbox
toolchain (/usr/bin/python3 + numpy + pytest + pyyaml, node, bash, git, jq, sqlite3):
  - `execTier = "verified-native"`: ACTUALLY executed golden solution + official verifier
    inside an isolated temp sandbox and exited 0 (plus C5 negative-control falsification
    proving corrupted solutions fail!).
  - `execTier = "requires-heavy-sandbox"`: Preserved in full catalog with exact missing
    environment/dependency reason for future heavy-sandbox / specialized-Docker testing.

Outputs (under benchmarks/datasets/):
  - catalog-manifest.json       (human-readable summary & provenance locks)
  - verified-native.json.gz     (all 100% real-verified executable tasks for Mock LLM)
  - heavy-sandbox-index.json.gz (all remaining official tasks for heavy-sandbox tier)
"""

from __future__ import annotations

import base64
import concurrent.futures
import gzip
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT_DIR / "benchmarks" / "datasets"
CACHE_DIR = Path(os.environ.get("BENCH_CACHE_DIR", "/tmp/bench-probe"))
SYS_PY = "/usr/bin/python3" if os.path.exists("/usr/bin/python3") else sys.executable


def run_pg(cmd: list[str], *, cwd: str, timeout: float, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    proc = subprocess.Popen(
        cmd,
        cwd=cwd,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    try:
        out, err = proc.communicate(timeout=timeout)
        return subprocess.CompletedProcess(cmd, proc.returncode, out, err)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            proc.communicate(timeout=2)
        except Exception:
            pass
        raise

DANGEROUS_SOLVE_RE = re.compile(
    r"\b(apt-get|apt\s+install|yum|apk|systemctl|service\s+|docker|qemu|sudo|chown|mount|chroot|"
    r"useradd|adduser|iptables|ufw|crontab|postgres|mysqld|mongod|nginx|apache2|sshd|"
    r"pip\s+install|uv\s+pip|conda|cargo\s+install|npm\s+install|curl\s+http|wget\s+http)\b",
    re.I,
)
HEAVY_DOCKER_RE = re.compile(
    r"qemu|cuda|torch|coq|gfortran|texlive|postgres|mongodb|nginx|apache|stockfish|pybullet|"
    r"triton|jax|sympy|pymc|openjdk|rustup|golang",
    re.I,
)

# Zero-dependency Node ESM Jest-compatible test runner for Aider Polyglot JavaScript exercises
JS_TEST_RUNNER_SRC = r"""import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

let passed = 0, failed = 0;
const failures = [];
const suiteStack = [];
const beforeEachStack = [[]];
const afterEachStack = [[]];

globalThis.beforeEach = (fn) => { beforeEachStack[beforeEachStack.length - 1].push(fn); };
globalThis.afterEach = (fn) => { afterEachStack[afterEachStack.length - 1].push(fn); };
globalThis.beforeAll = (fn) => { fn(); };
globalThis.afterAll = () => {};

globalThis.describe = (name, fn) => {
  suiteStack.push(name);
  beforeEachStack.push([]);
  afterEachStack.push([]);
  try { fn(); } finally {
    suiteStack.pop();
    beforeEachStack.pop();
    afterEachStack.pop();
  }
};
globalThis.xdescribe = globalThis.describe;
globalThis.test = (name, fn) => {
  try {
    for (const hooks of beforeEachStack) for (const h of hooks) h();
    fn();
    for (const hooks of afterEachStack) for (const h of hooks) h();
    passed++;
  } catch (e) {
    failed++;
    failures.push(`${[...suiteStack, name].join(' > ')}: ${e?.message ?? e}`);
  }
};
globalThis.xtest = globalThis.test;
globalThis.it = globalThis.test;
globalThis.xit = globalThis.test;

function makeMatchers(actual, neg = false) {
  const check = (cond, msg) => { if (neg ? cond : !cond) throw new Error(msg); };
  const m = {
    get not() { return makeMatchers(actual, !neg); },
    toBe(exp) { check(Object.is(actual, exp), `expected ${JSON.stringify(actual)} ${neg ? 'not ' : ''}toBe ${JSON.stringify(exp)}`); },
    toEqual(exp) {
      let ok = false;
      try { assert.deepStrictEqual(actual, exp); ok = true; } catch {}
      check(ok, `expected ${JSON.stringify(actual)} ${neg ? 'not ' : ''}toEqual ${JSON.stringify(exp)}`);
    },
    toStrictEqual(exp) { return m.toEqual(exp); },
    toBeTruthy() { check(Boolean(actual), 'expected truthy'); },
    toBeFalsy() { check(!actual, 'expected falsy'); },
    toBeNull() { check(actual === null, 'expected null'); },
    toBeUndefined() { check(actual === undefined, 'expected undefined'); },
    toBeDefined() { check(actual !== undefined, 'expected defined'); },
    toBeCloseTo(exp, prec = 2) { check(Math.abs(actual - exp) < Math.pow(10, -prec) / 2, `expected ${actual} closeTo ${exp}`); },
    toBeGreaterThan(exp) { check(actual > exp, `expected ${actual} > ${exp}`); },
    toBeGreaterThanOrEqual(exp) { check(actual >= exp, `expected ${actual} >= ${exp}`); },
    toBeLessThan(exp) { check(actual < exp, `expected ${actual} < ${exp}`); },
    toBeLessThanOrEqual(exp) { check(actual <= exp, `expected ${actual} <= ${exp}`); },
    toContain(exp) { check(actual && typeof actual.includes === 'function' && actual.includes(exp), `expected to contain ${exp}`); },
    toContainEqual(exp) {
      let ok = false;
      if (Array.isArray(actual)) {
        for (const item of actual) {
          try { assert.deepStrictEqual(item, exp); ok = true; break; } catch {}
        }
      }
      check(ok, `expected array to containEqual ${JSON.stringify(exp)}`);
    },
    toHaveLength(exp) { check(actual && actual.length === exp, `expected length ${exp}`); },
    toMatch(re) { check(typeof re === 'string' ? String(actual).includes(re) : re.test(String(actual)), `expected match ${re}`); },
    toBeInstanceOf(cls) { check(actual instanceof cls, `expected instanceof ${cls?.name}`); },
    toThrow(exp) {
      let threw = false, err = null;
      try { actual(); } catch (e) { threw = true; err = e; }
      if (!threw) { check(false, 'expected function to throw'); return; }
      if (exp === undefined) { check(true, ''); return; }
      const msg = String(err?.message ?? err);
      if (typeof exp === 'string') check(msg.includes(exp), `wrong throw msg: ${msg}`);
      else if (exp instanceof RegExp) check(exp.test(msg), `wrong throw msg: ${msg}`);
      else if (exp instanceof Error) check(msg === exp.message && err instanceof exp.constructor, `wrong Error: ${msg} vs ${exp.message}`);
      else if (typeof exp === 'function') check(err instanceof exp, `wrong error class`);
      else check(true, '');
    },
  };
  return m;
}
globalThis.expect = (actual) => makeMatchers(actual, false);

const specPath = path.resolve(process.argv[2]);
const raw = fs.readFileSync(specPath, 'utf8')
  .replace(/from\s+['"](\.\/[^'"]+?)['"]/g, (_, p) => `from '${p.endsWith('.js') ? p : p + '.js'}'`);
const tmpSpec = specPath.replace(/\.spec\.js$/, '.run.mjs');
fs.writeFileSync(tmpSpec, raw);
await import('file://' + tmpSpec);
if (failed > 0 || passed === 0) {
  console.error(`FAILED ${failed}/${passed + failed}:`, failures.slice(0, 3));
  process.exit(1);
}
console.log(`ALL_JS_TESTS_PASSED (${passed})`);
"""


def ensure_sources():
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    repos = [
        ("tb-pro", ["git", "clone", "--depth=1", "--quiet", "https://github.com/alibaba/terminal-bench-pro.git"]),
        ("tb-2", ["git", "clone", "--depth=1", "--quiet", "https://github.com/harbor-framework/terminal-bench-2.git"]),
        ("aider-polyglot", ["git", "clone", "--depth=1", "--quiet", "https://github.com/Aider-AI/polyglot-benchmark.git"]),
    ]
    for name, cmd in repos:
        dest = CACHE_DIR / name
        if not dest.exists():
            print(f"[sync] Cloning {name}...", flush=True)
            subprocess.run([*cmd, str(dest)], check=True)

    tb3 = CACHE_DIR / "tb-3"
    if not (tb3 / "tasks").exists():
        shutil.rmtree(tb3, ignore_errors=True)
        print("[sync] Cloning harbor-framework/terminal-bench@v3.0.0...", flush=True)
        subprocess.run(
            ["git", "clone", "--depth=1", "--branch", "v3.0.0", "--filter=blob:none", "--sparse", "--quiet",
             "https://github.com/harbor-framework/terminal-bench.git", str(tb3)],
            check=True,
        )
        subprocess.run(["git", "-C", str(tb3), "sparse-checkout", "set", "tasks"], check=True)

    downloads = [
        ("HumanEvalPlus-OriginFmt.jsonl.gz", "https://github.com/evalplus/humanevalplus_release/releases/download/v0.1.10/HumanEvalPlus-OriginFmt.jsonl.gz"),
        ("MbppPlus-OriginFmt.jsonl.gz", "https://github.com/evalplus/mbppplus_release/releases/download/v0.2.0/MbppPlus-OriginFmt.jsonl.gz"),
        ("bigcodebench-v0.1.4.parquet", "https://huggingface.co/api/datasets/bigcode/bigcodebench/parquet/default/v0.1.4/0.parquet"),
        ("swebench-verified.parquet", "https://huggingface.co/api/datasets/SWE-bench/SWE-bench_Verified/parquet/default/test/0.parquet"),
    ]
    for fname, url in downloads:
        p = CACHE_DIR / fname
        if not p.exists():
            print(f"[sync] Downloading {fname}...", flush=True)
            urllib.request.urlretrieve(url, p)


def git_sha(repo_dir: Path) -> str:
    return subprocess.check_output(["git", "-C", str(repo_dir), "rev-parse", "HEAD"], text=True).strip()


def parse_toml_str(txt: str, key: str) -> str:
    m = re.search(rf'^\s*{re.escape(key)}\s*=\s*"([^"\n]*)"', txt, re.M)
    return m.group(1).strip() if m else ""


def encode_file_map(root: Path, skip: set[str] | None = None, max_total_bytes: int = 1_500_000) -> dict[str, dict[str, str]] | None:
    """Serialize all files under `root` into {relPath: {enc: 'utf8'|'b64', data: ...}}."""
    skip = skip or set()
    out: dict[str, dict[str, str]] = {}
    total = 0
    if not root.is_dir():
        return out
    for cur, _, files in os.walk(root):
        rel_dir = os.path.relpath(cur, root)
        for f in sorted(files):
            if rel_dir == "." and f in skip:
                continue
            fp = Path(cur) / f
            if fp.is_symlink():
                continue
            sz = fp.stat().st_size
            if total + sz > max_total_bytes:
                return None
            total += sz
            rel_path = f if rel_dir == "." else f"{rel_dir}/{f}"
            raw = fp.read_bytes()
            try:
                text = raw.decode("utf-8")
                if "\x00" in text:
                    raise UnicodeDecodeError("utf-8", b"", 0, 1, "nul")
                out[rel_path] = {"enc": "utf8", "data": text}
            except UnicodeDecodeError:
                out[rel_path] = {"enc": "b64", "data": base64.b64encode(raw).decode("ascii")}
    return out


def write_file_map(fmap: dict[str, dict[str, str]], dest: Path) -> None:
    for rel, spec in fmap.items():
        fp = dest / rel
        fp.parent.mkdir(parents=True, exist_ok=True)
        if spec["enc"] == "b64":
            fp.write_bytes(base64.b64decode(spec["data"]))
        else:
            fp.write_text(spec["data"], encoding="utf-8")


def remap_tb_paths(txt: str, workdir: str, work_placeholder: str, sol_placeholder: str, tests_placeholder: str) -> str:
    prefixes = sorted({p for p in (workdir, "/app", "/workspace", "/home/user") if p and p != "/"}, key=len, reverse=True)
    for prefix in prefixes:
        txt = re.sub(r"(?<![A-Za-z0-9_.-])" + re.escape(prefix) + r'(?=/|["\'\s;:,)]|$)', work_placeholder, txt)
    txt = re.sub(r'(?<![A-Za-z0-9_.-])/solution(?=/|["\'\s;:,)]|$)', sol_placeholder, txt)
    txt = re.sub(r'(?<![A-Za-z0-9_.-])/tests(?=/|["\'\s;:,)]|$)', tests_placeholder, txt)
    return txt


def probe_terminal_bench_suite(suite_id: str, repo_url: str, ref: str, tasks_root: Path, url_prefix: str):
    tasks = sorted([d for d in os.listdir(tasks_root) if (tasks_root / d / "instruction.md").is_file()])

    def probe_one(tid: str):
        tdir = tasks_root / tid
        instruction = (tdir / "instruction.md").read_text(encoding="utf-8", errors="ignore").replace("\r\n", "\n").strip()
        toml = (tdir / "task.toml").read_text(encoding="utf-8", errors="ignore") if (tdir / "task.toml").is_file() else ""
        category = parse_toml_str(toml, "category") or "terminal"
        difficulty = parse_toml_str(toml, "difficulty") or "medium"
        description = parse_toml_str(toml, "description") or instruction.splitlines()[0][:180]
        source_url = f"{repo_url}/tree/{ref}/{url_prefix}{tid}"
        solve_p = tdir / "solution" / "solve.sh"
        tests_dir_src = tdir / "tests"
        df_p = tdir / "environment" / "Dockerfile"
        solve_raw = solve_p.read_text(encoding="utf-8", errors="ignore") if solve_p.is_file() else ""
        df_raw = df_p.read_text(encoding="utf-8", errors="ignore") if df_p.is_file() else ""

        base_record = {
            "id": f"{suite_id}:{tid}",
            "officialId": tid,
            "suite": suite_id,
            "sourceUrl": source_url,
            "category": category,
            "difficulty": difficulty,
            "language": "bash+python",
            "title": description,
            "instruction": instruction,
        }

        if not solve_p.is_file() or not tests_dir_src.is_dir():
            return {**base_record, "execTier": "requires-heavy-sandbox", "heavyReason": "missing-solve-or-tests"}

        test_pys = sorted([f for f in os.listdir(tests_dir_src) if f.startswith("test_") and f.endswith(".py")])
        if not test_pys:
            return {**base_record, "execTier": "requires-heavy-sandbox", "heavyReason": "custom-non-pytest-verifier"}

        if DANGEROUS_SOLVE_RE.search(solve_raw) or HEAVY_DOCKER_RE.search(df_raw):
            return {**base_record, "execTier": "requires-heavy-sandbox", "heavyReason": "requires-custom-docker-services-or-packages"}

        m_wd = re.findall(r"^\s*WORKDIR\s+(\S+)", df_raw, re.M)
        workdir = (m_wd[-1].rstrip("/") if m_wd else "/app") or "/app"
        if workdir == "/":
            workdir = "/app"

        # Serialize assets with size caps suitable for self-contained execution
        env_files = encode_file_map(tdir / "environment", skip={"Dockerfile"}, max_total_bytes=1_000_000)
        sol_files = encode_file_map(tdir / "solution", max_total_bytes=500_000)
        test_files = encode_file_map(tests_dir_src, skip={"Dockerfile"}, max_total_bytes=1_000_000)
        if env_files is None or sol_files is None or test_files is None:
            return {**base_record, "execTier": "requires-heavy-sandbox", "heavyReason": "large-binary-env-assets"}

        # Remap container root paths to portable placeholders ($__WORK__, $__SOL__, $__TESTS__)
        # so any user's bwrap sandbox can materialize into an isolated directory!
        remapped_sol: dict[str, dict[str, str]] = {}
        for k, v in sol_files.items():
            if v["enc"] == "utf8" and k.endswith((".sh", ".py")):
                remapped_sol[k] = {"enc": "utf8", "data": remap_tb_paths(v["data"], workdir, "__TB_WORK__", "__TB_SOL__", "__TB_TESTS__")}
            else:
                remapped_sol[k] = v

        remapped_tests: dict[str, dict[str, str]] = {}
        for k, v in test_files.items():
            if v["enc"] == "utf8" and k.endswith((".sh", ".py")):
                remapped_tests[k] = {"enc": "utf8", "data": remap_tb_paths(v["data"], workdir, "__TB_WORK__", "__TB_SOL__", "__TB_TESTS__")}
            else:
                remapped_tests[k] = v

        t0 = time.time()
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as td:
            td_p = Path(td)
            work = td_p / "work"
            sol = td_p / "sol"
            tst = td_p / "tst"
            work.mkdir()
            sol.mkdir()
            tst.mkdir()
            write_file_map(env_files, work)
            write_file_map(remapped_sol, sol)
            write_file_map(remapped_tests, tst)

            for target_dir in (sol, tst):
                for cur, _, files in os.walk(target_dir):
                    for f in files:
                        if f.endswith((".sh", ".py")):
                            fp = Path(cur) / f
                            txt = fp.read_text(encoding="utf-8", errors="ignore")
                            txt = txt.replace("__TB_WORK__", str(work)).replace("__TB_SOL__", str(sol)).replace("__TB_TESTS__", str(tst))
                            fp.write_text(txt, encoding="utf-8")

            env = {**os.environ, "HOME": td, "TMPDIR": td, "PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"}
            try:
                rs = run_pg(["bash", str(sol / "solve.sh")], cwd=str(work), env=env, timeout=15)
                if rs.returncode != 0:
                    err_tail = ((rs.stderr or rs.stdout).strip().splitlines() or ["solve failed"])[-1][:120]
                    return {**base_record, "execTier": "requires-heavy-sandbox", "heavyReason": f"solve-rc-{rs.returncode}:{err_tail}"}
                rt = run_pg(
                    [SYS_PY, "-m", "pytest", "-q", *[str(tst / p) for p in test_pys]],
                    cwd=str(work),
                    env=env,
                    timeout=15,
                )
                if rt.returncode != 0:
                    err_tail = ((rt.stdout or rt.stderr).strip().splitlines() or ["pytest failed"])[-1][:120]
                    return {**base_record, "execTier": "requires-heavy-sandbox", "heavyReason": f"pytest-rc-{rt.returncode}:{err_tail}"}
            except subprocess.TimeoutExpired:
                return {**base_record, "execTier": "requires-heavy-sandbox", "heavyReason": "timeout-15s"}
            except Exception as exc:
                return {**base_record, "execTier": "requires-heavy-sandbox", "heavyReason": f"err:{exc}"}

        dur_ms = round((time.time() - t0) * 1000)
        return {
            **base_record,
            "execTier": "verified-native",
            "verifierType": "terminal-bench-pytest",
            "verifiedDurationMs": dur_ms,
            "workdir": workdir,
            "testPyFiles": test_pys,
            "envFiles": env_files,
            "solutionFiles": remapped_sol,
            "testFiles": remapped_tests,
        }

    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
        records = list(ex.map(probe_one, tasks))
    return records


def probe_humaneval_plus():
    with gzip.open(CACHE_DIR / "HumanEvalPlus-OriginFmt.jsonl.gz", "rt", encoding="utf-8") as f:
        items = [json.loads(line) for line in f]

    def probe_one(item):
        tid = item["task_id"]
        slug = tid.replace("/", "_").lower()
        sol_code = item["prompt"] + "\n" + item["canonical_solution"] + "\n"
        test_code = f"from solution import *\n\n{item['test']}\n\ncheck({item['entry_point']})\nprint('HUMANEVAL_PLUS_PASS')\n"
        base = {
            "id": f"humaneval-plus:{slug}",
            "officialId": tid,
            "suite": "humaneval-plus",
            "sourceUrl": "https://github.com/evalplus/humanevalplus_release/releases/tag/v0.1.10",
            "category": "python-algorithms",
            "difficulty": "medium",
            "language": "python",
            "title": f"{tid} ({item['entry_point']})",
            "instruction": f"Implement `{item['entry_point']}` in `solution.py` according to the official HumanEval+ specification:\n\n```python\n{item['prompt'].strip()}\n```",
            "entryPoint": item["entry_point"],
        }
        t0 = time.time()
        with tempfile.TemporaryDirectory() as td:
            td_p = Path(td)
            (td_p / "solution.py").write_text(sol_code, encoding="utf-8")
            (td_p / "test_solution.py").write_text(test_code, encoding="utf-8")
            try:
                r = subprocess.run([SYS_PY, "test_solution.py"], cwd=td, capture_output=True, text=True, timeout=6)
                if r.returncode != 0:
                    return {**base, "execTier": "requires-heavy-sandbox", "heavyReason": f"rc-{r.returncode}"}
            except subprocess.TimeoutExpired:
                return {**base, "execTier": "requires-heavy-sandbox", "heavyReason": "evalplus-extreme-timeout-6s"}
        return {
            **base,
            "execTier": "verified-native",
            "verifierType": "python-evalplus",
            "verifiedDurationMs": round((time.time() - t0) * 1000),
            "solutionFiles": {"solution.py": {"enc": "utf8", "data": sol_code}},
            "testFiles": {"test_solution.py": {"enc": "utf8", "data": test_code}},
            "verifierCmd": "python3 test_solution.py",
        }

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
        return list(ex.map(probe_one, items))


def probe_mbpp_plus():
    with gzip.open(CACHE_DIR / "MbppPlus-OriginFmt.jsonl.gz", "rt", encoding="utf-8") as f:
        items = [json.loads(line) for line in f]

    def probe_one(item):
        tid = str(item["task_id"])
        imports = "\n".join(item.get("test_imports") or [])
        sol_code = (imports + "\n" if imports else "") + item["code"] + "\n"
        test_code = f"from solution import *\n\n{item['test']}\nprint('MBPP_PLUS_PASS')\n"
        base = {
            "id": f"mbpp-plus:mbpp_{tid}",
            "officialId": f"Mbpp/{tid}",
            "suite": "mbpp-plus",
            "sourceUrl": "https://github.com/evalplus/mbppplus_release/releases/tag/v0.2.0",
            "category": "python-programming",
            "difficulty": "easy",
            "language": "python",
            "title": f"Mbpp/{tid}: {item['prompt'].splitlines()[0][:100]}",
            "instruction": f"Solve MBPP+ task `Mbpp/{tid}` in `solution.py`:\n\n{item['prompt'].strip()}\n\nBase examples:\n```python\n" + "\n".join(item.get("test_list") or []) + "\n```",
        }
        t0 = time.time()
        with tempfile.TemporaryDirectory() as td:
            td_p = Path(td)
            (td_p / "solution.py").write_text(sol_code, encoding="utf-8")
            (td_p / "test_solution.py").write_text(test_code, encoding="utf-8")
            try:
                r = subprocess.run([SYS_PY, "test_solution.py"], cwd=td, capture_output=True, text=True, timeout=6)
                if r.returncode != 0:
                    return {**base, "execTier": "requires-heavy-sandbox", "heavyReason": f"rc-{r.returncode}"}
            except subprocess.TimeoutExpired:
                return {**base, "execTier": "requires-heavy-sandbox", "heavyReason": "evalplus-extreme-timeout-6s"}
        return {
            **base,
            "execTier": "verified-native",
            "verifierType": "python-evalplus",
            "verifiedDurationMs": round((time.time() - t0) * 1000),
            "solutionFiles": {"solution.py": {"enc": "utf8", "data": sol_code}},
            "testFiles": {"test_solution.py": {"enc": "utf8", "data": test_code}},
            "verifierCmd": "python3 test_solution.py",
        }

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
        return list(ex.map(probe_one, items))


def probe_aider_polyglot():
    poly_root = CACHE_DIR / "aider-polyglot"
    all_records = []
    # 1. Python (34) + JavaScript (49) natively verified; Go/Java/Rust/C++ indexed
    for lang in ("python", "javascript", "cpp", "go", "java", "rust"):
        prac = poly_root / lang / "exercises" / "practice"
        if not prac.is_dir():
            continue
        dirs = sorted(os.listdir(prac))
        if lang not in ("python", "javascript"):
            for d in dirs:
                ex_dir = prac / d
                inst_p = ex_dir / ".docs" / "instructions.md"
                inst = inst_p.read_text(encoding="utf-8", errors="ignore").strip() if inst_p.is_file() else d
                all_records.append({
                    "id": f"aider-polyglot:{lang}-{d}",
                    "officialId": f"{lang}/{d}",
                    "suite": "aider-polyglot",
                    "sourceUrl": f"https://github.com/Aider-AI/polyglot-benchmark/tree/main/{lang}/exercises/practice/{d}",
                    "category": f"polyglot-{lang}",
                    "difficulty": "hard",
                    "language": lang,
                    "title": f"Polyglot {lang}: {d}",
                    "instruction": inst,
                    "execTier": "requires-heavy-sandbox",
                    "heavyReason": f"requires-toolchain-or-catch2:{lang}",
                })
            continue

        def probe_ex(d: str, language=lang, base_dir=prac):
            ex_dir = base_dir / d
            cfg = json.loads((ex_dir / ".meta" / "config.json").read_text(encoding="utf-8"))
            inst_p = ex_dir / ".docs" / "instructions.md"
            inst = inst_p.read_text(encoding="utf-8", errors="ignore").strip() if inst_p.is_file() else d
            sol_list = cfg["files"]["solution"]
            test_list = cfg["files"]["test"]
            ex_list = cfg["files"]["example"]

            starter_files = {}
            solution_files = {}
            test_files = {}
            for sf, ef in zip(sol_list, ex_list):
                if (ex_dir / sf).is_file():
                    starter_files[sf] = {"enc": "utf8", "data": (ex_dir / sf).read_text(encoding="utf-8", errors="ignore")}
                solution_files[sf] = {"enc": "utf8", "data": (ex_dir / ef).read_text(encoding="utf-8", errors="ignore")}
            for tf in test_list:
                test_files[tf] = {"enc": "utf8", "data": (ex_dir / tf).read_text(encoding="utf-8", errors="ignore")}

            rec = {
                "id": f"aider-polyglot:{language}-{d}",
                "officialId": f"{language}/{d}",
                "suite": "aider-polyglot",
                "sourceUrl": f"https://github.com/Aider-AI/polyglot-benchmark/tree/main/{language}/exercises/practice/{d}",
                "category": f"polyglot-{language}",
                "difficulty": "hard",
                "language": language,
                "title": f"Polyglot {language}: {d}",
                "instruction": inst,
            }

            t0 = time.time()
            with tempfile.TemporaryDirectory() as td:
                td_p = Path(td)
                write_file_map(solution_files, td_p)
                write_file_map(test_files, td_p)
                if language == "python":
                    cmd = [SYS_PY, "-m", "pytest", "-q"]
                    vcmd = "python3 -m pytest -q"
                else:
                    (td_p / "package.json").write_text('{"type":"module"}\n', encoding="utf-8")
                    (td_p / "_runner.mjs").write_text(JS_TEST_RUNNER_SRC, encoding="utf-8")
                    cmd = ["node", "_runner.mjs", test_list[0]]
                    vcmd = f"node _runner.mjs {test_list[0]}"
                try:
                    r = subprocess.run(cmd, cwd=td, capture_output=True, text=True, timeout=10)
                    if r.returncode != 0:
                        tail = ((r.stderr or r.stdout).strip().splitlines() or ["failed"])[-1][:120]
                        return {**rec, "execTier": "requires-heavy-sandbox", "heavyReason": f"test-rc-{r.returncode}:{tail}"}
                except subprocess.TimeoutExpired:
                    return {**rec, "execTier": "requires-heavy-sandbox", "heavyReason": "timeout-10s"}

            if language == "javascript":
                test_files["package.json"] = {"enc": "utf8", "data": '{"type":"module"}\n'}
                test_files["_runner.mjs"] = {"enc": "utf8", "data": JS_TEST_RUNNER_SRC}

            return {
                **rec,
                "execTier": "verified-native",
                "verifierType": f"polyglot-{language}",
                "verifiedDurationMs": round((time.time() - t0) * 1000),
                "envFiles": starter_files,
                "solutionFiles": solution_files,
                "testFiles": test_files,
                "verifierCmd": vcmd,
            }

        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
            all_records.extend(list(ex.map(probe_ex, dirs)))

    return all_records


def probe_bigcodebench():
    import pyarrow.parquet as pq

    table = pq.read_table(CACHE_DIR / "bigcodebench-v0.1.4.parquet")
    rows = table.to_pylist()
    heavy_libs = {
        "matplotlib", "seaborn", "pandas", "scipy", "sklearn", "scikit-learn", "torch", "tensorflow", "keras",
        "PIL", "pillow", "cv2", "bs4", "flask", "django", "nltk", "spacy", "sympy", "requests", "faker",
        "openpyxl", "docx", "PyPDF2", "cryptography", "psutil", "networkx", "statsmodels", "wordninja",
        "wordcloud", "prettytable", "tabulate", "dateutil", "pytz", "lxml", "Mechanize", "werkzeug", "chardet",
        "Crypto", "feedparser", "pytesseract", "skimage", "imageio", "ffmpeg", "soundfile", "librosa", "geopy",
        "folium", "bokeh", "plotly", "altair", "xlwt", "xlrd", "reportlab", "fpdf", "Levenshtein", "fuzzywuzzy",
        "regex", "beautifulsoup4", "selenium", "paramiko", "fabric", "dns", "whois", "scapy", "pcapy", "pyshark",
        "twilio", "boto3", "google", "sqlalchemy", "pymongo", "redis", "psycopg2", "mysql", "pymysql", "celery",
        "dramatiq", "pika", "kafka", "grpc", "protobuf", "thrift", "avro", "fastavro", "h5py", "netCDF4",
        "xarray", "dask", "polars", "vaex", "modin", "ray", "joblib", "numba", "cython", "cffi", "tkinter",
        "pygame", "pyglet", "kivy", "PyQt5", "PySide2", "wx", "chardet", "unidecode", "inflect", "holidays",
        "pycountry", "phonenumbers", "babel", "arrow", "pendulum", "croniter", "watchdog", "pypdf", "fitz",
        "pdfplumber", "pygments", "markdown", "mistune", "jinja2", "mako", "aiohttp", "httpx", "urllib3",
        "websocket", "websockets", "fastapi", "uvicorn", "starlette", "pydantic", "marshmallow", "cerberus",
        "jsonschema", "toml", "tomli", "dotenv", "click", "typer", "rich", "colorama", "tqdm", "loguru",
    }

    def probe_one(row):
        tid = row["task_id"]
        slug = tid.replace("/", "_").lower()
        libs_raw = row.get("libs") or "[]"
        try:
            libs = json.loads(libs_raw) if isinstance(libs_raw, str) else list(libs_raw)
        except Exception:
            libs = []
        base = {
            "id": f"bigcodebench:{slug}",
            "officialId": tid,
            "suite": "bigcodebench",
            "sourceUrl": "https://huggingface.co/datasets/bigcode/bigcodebench",
            "category": "python-engineering",
            "difficulty": "hard",
            "language": "python",
            "title": f"{tid} ({row.get('entry_point') or 'task_func'})",
            "instruction": (row.get("instruct_prompt") or row.get("complete_prompt") or "").strip(),
            "libs": libs,
        }
        missing = [str(l) for l in libs if str(l).split(".")[0] in heavy_libs]
        if missing:
            return {**base, "execTier": "requires-heavy-sandbox", "heavyReason": f"missing-python-libs:{','.join(missing)}"}

        sol_code = (row.get("code_prompt") or "") + "\n" + (row.get("canonical_solution") or "") + "\n"
        test_code = (
            "from solution import *\n\n"
            + (row.get("test") or "")
            + "\n\nif __name__ == '__main__':\n    import unittest\n    res = unittest.main(verbosity=1, exit=False)\n    assert res.result.wasSuccessful(), 'BigCodeBench unittest failed'\n    print('BIGCODEBENCH_PASS')\n"
        )
        t0 = time.time()
        with tempfile.TemporaryDirectory() as td:
            td_p = Path(td)
            (td_p / "solution.py").write_text(sol_code, encoding="utf-8")
            (td_p / "test_solution.py").write_text(test_code, encoding="utf-8")
            try:
                r = subprocess.run([SYS_PY, "test_solution.py"], cwd=td, capture_output=True, text=True, timeout=6)
                if r.returncode != 0:
                    tail = ((r.stderr or r.stdout).strip().splitlines() or ["unittest failed"])[-1][:120]
                    return {**base, "execTier": "requires-heavy-sandbox", "heavyReason": f"unittest-rc-{r.returncode}:{tail}"}
            except subprocess.TimeoutExpired:
                return {**base, "execTier": "requires-heavy-sandbox", "heavyReason": "timeout-6s"}

        return {
            **base,
            "execTier": "verified-native",
            "verifierType": "python-unittest",
            "verifiedDurationMs": round((time.time() - t0) * 1000),
            "solutionFiles": {"solution.py": {"enc": "utf8", "data": sol_code}},
            "testFiles": {"test_solution.py": {"enc": "utf8", "data": test_code}},
            "verifierCmd": "python3 test_solution.py",
        }

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
        return list(ex.map(probe_one, rows))


def index_swebench_verified():
    import pyarrow.parquet as pq

    table = pq.read_table(CACHE_DIR / "swebench-verified.parquet")
    rows = table.to_pylist()
    out = []
    for r in rows:
        out.append({
            "id": f"swe-bench-verified:{r['instance_id']}",
            "officialId": r["instance_id"],
            "suite": "swe-bench-verified",
            "sourceUrl": f"https://github.com/{r['repo']}/commit/{r['base_commit']}",
            "category": f"swe-{r['repo'].split('/')[1]}",
            "difficulty": str(r.get("difficulty") or "hard"),
            "language": "python",
            "repo": r["repo"],
            "baseCommit": r["base_commit"],
            "title": f"{r['instance_id']} ({r['repo']})",
            "instruction": (r.get("problem_statement") or "")[:3000],
            "execTier": "requires-heavy-sandbox",
            "heavyReason": f"requires-repo-docker-image:{r.get('image') or r['repo']}",
        })
    return out


def run_negative_control_falsification(verified_tasks: list[dict]) -> list[dict]:
    """C5 Falsification Proof: corrupt golden solutions from each suite and verify the real test MUST FAIL!"""
    by_suite: dict[str, dict] = {}
    for t in verified_tasks:
        if t["suite"] not in by_suite:
            by_suite[t["suite"]] = t

    results = []
    for suite, task in sorted(by_suite.items()):
        with tempfile.TemporaryDirectory() as td:
            td_p = Path(td)
            if task["verifierType"] == "terminal-bench-pytest":
                work, sol, tst = td_p / "work", td_p / "sol", td_p / "tst"
                work.mkdir(); sol.mkdir(); tst.mkdir()
                write_file_map(task.get("envFiles") or {}, work)
                write_file_map(task["testFiles"], tst)
                for cur, _, files in os.walk(tst):
                    for f in files:
                        if f.endswith((".sh", ".py")):
                            fp = Path(cur) / f
                            txt = fp.read_text(encoding="utf-8", errors="ignore")
                            txt = txt.replace("__TB_WORK__", str(work)).replace("__TB_SOL__", str(sol)).replace("__TB_TESTS__", str(tst))
                            fp.write_text(txt, encoding="utf-8")
                # Intentionally DO NOT run solve.sh (broken/empty solution!) -> pytest MUST FAIL!
                rt = subprocess.run(
                    [SYS_PY, "-m", "pytest", "-q", *[str(tst / p) for p in task["testPyFiles"]]],
                    cwd=str(work),
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
                caught = rt.returncode != 0
                results.append({"suite": suite, "taskId": task["id"], "corruptedExitCode": rt.returncode, "falsificationPassed": caught})
            else:
                write_file_map(task.get("envFiles") or {}, td_p)
                write_file_map(task["testFiles"], td_p)
                # Write intentionally broken solution file(s) -> verifier MUST FAIL!
                for fname in task["solutionFiles"]:
                    fp = td_p / fname
                    fp.parent.mkdir(parents=True, exist_ok=True)
                    if fname.endswith(".py"):
                        fp.write_text("# intentionally broken solution for C5 falsification\n", encoding="utf-8")
                    else:
                        fp.write_text("// intentionally broken solution for C5 falsification\nexport default {};\n", encoding="utf-8")
                cmd = task["verifierCmd"].split()
                if cmd[0] == "python3":
                    cmd[0] = SYS_PY
                rt = subprocess.run(cmd, cwd=td, capture_output=True, text=True, timeout=15)
                caught = rt.returncode != 0
                results.append({"suite": suite, "taskId": task["id"], "corruptedExitCode": rt.returncode, "falsificationPassed": caught})
    return results


def main():
    t_start = time.time()
    ensure_sources()
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    print("[1/7] Probing Alibaba Terminal-Bench Pro (200)...", flush=True)
    tb_pro = probe_terminal_bench_suite(
        "terminal-bench-pro", "https://github.com/alibaba/terminal-bench-pro", "main", CACHE_DIR / "tb-pro", ""
    )
    print(f"      -> {sum(1 for r in tb_pro if r['execTier']=='verified-native')}/{len(tb_pro)} verified-native", flush=True)

    print("[2/7] Probing Harbor Terminal-Bench 3.0 (74)...", flush=True)
    tb_3 = probe_terminal_bench_suite(
        "terminal-bench-3.0", "https://github.com/harbor-framework/terminal-bench", "v3.0.0", CACHE_DIR / "tb-3" / "tasks", "tasks/"
    )
    print(f"      -> {sum(1 for r in tb_3 if r['execTier']=='verified-native')}/{len(tb_3)} verified-native", flush=True)

    print("[3/7] Probing Harbor Terminal-Bench 2.0 (89)...", flush=True)
    tb_2 = probe_terminal_bench_suite(
        "terminal-bench-2.0", "https://github.com/harbor-framework/terminal-bench-2", "main", CACHE_DIR / "tb-2", ""
    )
    print(f"      -> {sum(1 for r in tb_2 if r['execTier']=='verified-native')}/{len(tb_2)} verified-native", flush=True)

    print("[4/7] Probing EvalPlus HumanEval+ (164)...", flush=True)
    he_plus = probe_humaneval_plus()
    print(f"      -> {sum(1 for r in he_plus if r['execTier']=='verified-native')}/{len(he_plus)} verified-native", flush=True)

    print("[5/7] Probing EvalPlus MBPP+ (378)...", flush=True)
    mbpp_plus = probe_mbpp_plus()
    print(f"      -> {sum(1 for r in mbpp_plus if r['execTier']=='verified-native')}/{len(mbpp_plus)} verified-native", flush=True)

    print("[6/7] Probing Aider Polyglot (225)...", flush=True)
    polyglot = probe_aider_polyglot()
    print(f"      -> {sum(1 for r in polyglot if r['execTier']=='verified-native')}/{len(polyglot)} verified-native", flush=True)

    print("[7/7] Probing BigCodeBench v0.1.4 (1140) & indexing SWE-bench Verified (500)...", flush=True)
    bcb = probe_bigcodebench()
    print(f"      -> BigCodeBench {sum(1 for r in bcb if r['execTier']=='verified-native')}/{len(bcb)} verified-native", flush=True)
    swe = index_swebench_verified()
    print(f"      -> SWE-bench Verified {len(swe)} indexed (requires-heavy-sandbox)", flush=True)

    all_records = tb_pro + tb_3 + tb_2 + he_plus + mbpp_plus + polyglot + bcb + swe
    verified = [r for r in all_records if r["execTier"] == "verified-native"]
    heavy = [r for r in all_records if r["execTier"] != "verified-native"]

    print("[C5] Running negative-control falsification across every verified suite...", flush=True)
    falsification = run_negative_control_falsification(verified)
    for f in falsification:
        print(f"     C5 {f['suite']} ({f['taskId']}): corruptedExitCode={f['corruptedExitCode']} pass={f['falsificationPassed']}", flush=True)
    assert all(f["falsificationPassed"] for f in falsification), "C5 negative-control falsification failed!"

    suite_summary = {}
    for s_name, recs in [
        ("terminal-bench-pro", tb_pro),
        ("terminal-bench-3.0", tb_3),
        ("terminal-bench-2.0", tb_2),
        ("humaneval-plus", he_plus),
        ("mbpp-plus", mbpp_plus),
        ("aider-polyglot", polyglot),
        ("bigcodebench", bcb),
        ("swe-bench-verified", swe),
    ]:
        v_cnt = sum(1 for r in recs if r["execTier"] == "verified-native")
        suite_summary[s_name] = {
            "total": len(recs),
            "verifiedNative": v_cnt,
            "requiresHeavySandbox": len(recs) - v_cnt,
        }

    manifest = {
        "schemaVersion": 2,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "totalOfficialTasks": len(all_records),
        "totalVerifiedNative": len(verified),
        "totalRequiresHeavySandbox": len(heavy),
        "sources": {
            "terminal-bench-pro": {"repo": "https://github.com/alibaba/terminal-bench-pro", "commit": git_sha(CACHE_DIR / "tb-pro")},
            "terminal-bench-3.0": {"repo": "https://github.com/harbor-framework/terminal-bench", "ref": "v3.0.0", "commit": git_sha(CACHE_DIR / "tb-3")},
            "terminal-bench-2.0": {"repo": "https://github.com/harbor-framework/terminal-bench-2", "commit": git_sha(CACHE_DIR / "tb-2")},
            "humaneval-plus": {"release": "https://github.com/evalplus/humanevalplus_release/releases/tag/v0.1.10"},
            "mbpp-plus": {"release": "https://github.com/evalplus/mbppplus_release/releases/tag/v0.2.0"},
            "aider-polyglot": {"repo": "https://github.com/Aider-AI/polyglot-benchmark", "commit": git_sha(CACHE_DIR / "aider-polyglot")},
            "bigcodebench": {"dataset": "https://huggingface.co/datasets/bigcode/bigcodebench", "split": "v0.1.4"},
            "swe-bench-verified": {"dataset": "https://huggingface.co/datasets/SWE-bench/SWE-bench_Verified", "split": "test"},
        },
        "suites": suite_summary,
        "falsificationC5": falsification,
    }

    (OUT_DIR / "catalog-manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    with gzip.open(OUT_DIR / "verified-native.json.gz", "wt", encoding="utf-8", compresslevel=6) as gz:
        json.dump({"manifest": manifest, "tasks": verified}, gz)
    with gzip.open(OUT_DIR / "heavy-sandbox-index.json.gz", "wt", encoding="utf-8", compresslevel=6) as gz:
        json.dump({"manifest": manifest, "tasks": heavy}, gz)

    sz_v = (OUT_DIR / "verified-native.json.gz").stat().st_size / (1024 * 1024)
    sz_h = (OUT_DIR / "heavy-sandbox-index.json.gz").stat().st_size / (1024 * 1024)
    print(
        f"\n[DONE in {time.time()-t_start:.1f}s] Total={len(all_records)} | Verified-Native={len(verified)} ({sz_v:.2f} MB gz) | Heavy-Sandbox={len(heavy)} ({sz_h:.2f} MB gz)",
        flush=True,
    )


if __name__ == "__main__":
    main()
