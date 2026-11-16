"""Supervisor (cross-platform replacement for run.sh / stop.sh).

Starts and keeps alive: the P2P tunnel to the DVR (dh-p2p), capture.py,
serve.py (web + Telegram) and the reverse SSH tunnel to the VPS; probes the
P2P tunnel every ~2 minutes and restarts it when it hangs; runs cleanup.py
hourly. Output of every piece goes to its own log file (rotated by size).

Usage:
  venv\\Scripts\\python supervisor.py          run in the foreground (Ctrl+C stops everything)
  venv\\Scripts\\python supervisor.py stop     stop a running supervisor and all its children
  venv\\Scripts\\python supervisor.py status   is it running?

Children are tracked by PID (Windows: one Job Object per child, so a child's
own subprocesses such as ffmpeg go with it); nothing is matched by command line.
"""
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
import traceback
from datetime import datetime
from pathlib import Path
from urllib.parse import quote

ROOT = Path(__file__).resolve().parent
WINDOWS = os.name == "nt"
PID_FILE = ROOT / "supervisor.pid"
STOP_FILE = ROOT / "supervisor.stop"
TICK = 15                  # seconds between health checks (as run.sh)
PROBE_EVERY = 8            # ticks: ~2 minutes
CLEANUP_EVERY = 240        # ticks: ~1 hour
LOG_MAX = int(float(os.environ.get("LOG_MAX_MB", "20")) * 1024 * 1024)
LOG_KEEP = 3


def load_env():
    env = ROOT / ".env"
    if env.exists():
        for line in env.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip())


# ---------------------------------------------------------------- logging
class RotatingLog:
    """Append-only log file owned by the supervisor, rotated at LOG_MAX (name.1 .. name.N)."""

    def __init__(self, name):
        self.path = ROOT / name
        self.lock = threading.Lock()
        self.f = open(self.path, "ab")

    def write(self, data: bytes):
        with self.lock:
            self.f.write(data)
            self.f.flush()
            if self.f.tell() >= LOG_MAX:
                self.f.close()
                for i in range(LOG_KEEP - 1, 0, -1):
                    src = self.path.with_name(f"{self.path.name}.{i}")
                    if src.exists():
                        os.replace(src, self.path.with_name(f"{self.path.name}.{i + 1}"))
                os.replace(self.path, self.path.with_name(f"{self.path.name}.1"))
                self.f = open(self.path, "ab")


RUN_LOG = None


def log(msg):
    line = f"{datetime.now():%Y-%m-%d %H:%M:%S} {msg}"
    print(line, flush=True)
    if RUN_LOG:
        RUN_LOG.write((line + "\n").encode("utf-8"))


# ---------------------------------------------------------------- Windows job objects
if WINDOWS:
    import ctypes
    from ctypes import wintypes

    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateJobObjectW.restype = wintypes.HANDLE
    k32.CreateJobObjectW.argtypes = [wintypes.LPVOID, wintypes.LPCWSTR]
    k32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD]
    k32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    k32.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    k32.GetCurrentProcess.restype = wintypes.HANDLE
    k32.OpenProcess.restype = wintypes.HANDLE
    k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    k32.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
    k32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR,
                                               ctypes.POINTER(wintypes.DWORD)]
    k32.SetThreadExecutionState.argtypes = [wintypes.DWORD]

    class _BasicLimit(ctypes.Structure):
        _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                    ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                    ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                    ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD),
                    ("SchedulingClass", wintypes.DWORD)]

    class _ExtLimit(ctypes.Structure):
        _fields_ = [("BasicLimitInformation", _BasicLimit), ("IoInfo", ctypes.c_uint64 * 6),
                    ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
                    ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]

    KILL_ON_JOB_CLOSE = 0x2000
    PROCESS_TERMINATE, PROCESS_QUERY_LIMITED = 0x0001, 0x1000
    STILL_ACTIVE = 259

    def new_job():
        """A job that kills every process in it when its last handle closes."""
        h = k32.CreateJobObjectW(None, None)
        if not h:
            raise ctypes.WinError(ctypes.get_last_error())
        info = _ExtLimit()
        info.BasicLimitInformation.LimitFlags = KILL_ON_JOB_CLOSE
        if not k32.SetInformationJobObject(h, 9, ctypes.byref(info), ctypes.sizeof(info)):
            raise ctypes.WinError(ctypes.get_last_error())
        return h

    def pid_image(pid):
        """Executable path of a live process, or None if it is gone."""
        h = k32.OpenProcess(PROCESS_QUERY_LIMITED, False, pid)
        if not h:
            return None
        try:
            code = wintypes.DWORD()
            if not k32.GetExitCodeProcess(h, ctypes.byref(code)) or code.value != STILL_ACTIVE:
                return None
            buf, n = ctypes.create_unicode_buffer(1024), wintypes.DWORD(1024)
            return buf.value if k32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(n)) else "?"
        finally:
            k32.CloseHandle(h)

    def kill_pid(pid):
        h = k32.OpenProcess(PROCESS_TERMINATE, False, pid)
        if h:
            k32.TerminateProcess(h, 1)
            k32.CloseHandle(h)
else:
    def pid_image(pid):
        try:
            os.kill(pid, 0)
        except (ProcessLookupError, PermissionError):
            return None
        try:
            return os.readlink(f"/proc/{pid}/exe")
        except OSError:
            return "?"

    def kill_pid(pid):
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


# ---------------------------------------------------------------- children
class Child:
    def __init__(self, name, argv, logname):
        self.name, self.argv, self.log = name, argv, RotatingLog(logname)
        self.proc = None
        self.job = None

    def start(self, env):
        kw = dict(cwd=ROOT, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        if WINDOWS:
            kw["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW
        else:
            kw["start_new_session"] = True
        self.proc = subprocess.Popen(self.argv, **kw)
        if WINDOWS:
            try:
                self.job = new_job()
                k32.AssignProcessToJobObject(self.job, int(self.proc._handle))
            except OSError as e:
                log(f"{self.name}: job object failed ({e}), stop will only end the main process")
        threading.Thread(target=self._pump, args=(self.proc,), daemon=True, name=f"log-{self.name}").start()

    def _pump(self, proc):
        fd = proc.stdout.fileno()
        while True:
            try:
                data = os.read(fd, 65536)
            except OSError:
                break
            if not data:
                break
            self.log.write(data)

    def alive(self):
        return self.proc is not None and self.proc.poll() is None

    def stop(self, timeout=10):
        if self.proc is None:
            return
        if WINDOWS:
            # No console of its own to send Ctrl+C to: end the whole job (process + its subprocesses).
            if self.job:
                k32.TerminateJobObject(self.job, 1)
            else:
                self.proc.kill()
        else:
            try:
                os.killpg(self.proc.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
        try:
            self.proc.wait(timeout)
        except subprocess.TimeoutExpired:
            if WINDOWS:
                self.proc.kill()
            else:
                try:
                    os.killpg(self.proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            self.proc.wait(5)
        if WINDOWS and self.job:
            k32.CloseHandle(self.job)
            self.job = None
        self.proc = None


def venv_python():
    for p in (ROOT / "venv" / "Scripts" / "python.exe", ROOT / "venv" / "bin" / "python"):
        if p.exists():
            return str(p)
    return sys.executable


def find_ffmpeg_dir():
    """Directory holding ffmpeg/ffprobe: FFMPEG_DIR, PATH, or a winget install (services may not see the user PATH)."""
    exe = "ffmpeg.exe" if WINDOWS else "ffmpeg"
    cands = [os.environ.get("FFMPEG_DIR")]
    found = shutil.which("ffmpeg")
    if found:
        cands.append(str(Path(found).resolve().parent))
    if WINDOWS and os.environ.get("LOCALAPPDATA"):
        pk = Path(os.environ["LOCALAPPDATA"]) / "Microsoft" / "WinGet" / "Packages"
        cands += [str(p.parent) for p in sorted(pk.glob(f"Gyan.FFmpeg*/*/bin/{exe}"), reverse=True)]
    for d in cands:
        if d and (Path(d) / exe).is_file():
            return d
    return None


class Supervisor:
    def __init__(self):
        env = dict(os.environ)
        try:
            import certifi
            env["SSL_CERT_FILE"] = certifi.where()
        except ImportError:
            log("certifi not installed; SSL_CERT_FILE not set")
        env["PYTHONUTF8"] = "1"            # Windows: logs and files in UTF-8, not the ANSI code page
        env["PYTHONIOENCODING"] = "utf-8"
        ff = find_ffmpeg_dir()
        if ff:
            env["PATH"] = ff + os.pathsep + env.get("PATH", "")
            log(f"ffmpeg: {ff}")
        else:
            log("WARNING: ffmpeg not found (set FFMPEG_DIR in .env)")
        self.ffprobe = str(Path(ff) / ("ffprobe.exe" if WINDOWS else "ffprobe")) if ff else "ffprobe"
        self.env = env
        self.ssh = shutil.which("ssh") or "ssh"
        py = venv_python()
        p2p = ROOT / "dh-p2p" / "target" / "release" / ("dh-p2p.exe" if WINDOWS else "dh-p2p")
        self.vps = env.get("VPS", "")
        vps_port = env.get("VPS_PORT", "8796")
        port = env.get("PORT", "8090")
        self.tunnel = Child("tunnel", [str(p2p), "--relay", "-u", env.get("DAHUA_USER", ""), "--password",
                                       env.get("DAHUA_PASS", ""), "-p", "127.0.0.1:1554:554",
                                       env.get("DAHUA_SN", "")], "p2p.log")
        self.capture = Child("capture", [py, "-u", "capture.py"], "capture.out")
        self.web = Child("web", [py, "-u", "serve.py"], "serve.out")
        self.rtunnel = Child("rtunnel", [self.ssh, "-N", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes",
                                         "-o", "ServerAliveInterval=20", "-o", "ServerAliveCountMax=3",
                                         "-R", f"127.0.0.1:{vps_port}:127.0.0.1:{port}", self.vps], "rtunnel.log")
        self.cleanup_log = RotatingLog("cleanup.log")
        self.cleanup_proc = None
        self.py = py
        user, pw = env.get("DAHUA_USER", ""), quote(env.get("DAHUA_PASS", ""), safe="")
        self.probe_url = f"rtsp://{user}:{pw}@127.0.0.1:1554/cam/realmonitor?channel=1&subtype=1"
        self.stopping = False

    def start_rtunnel(self):
        if not self.vps:
            return
        # Tunnel sessions show as exactly "sshd: <user>" on the VPS (interactive ones end in @pts/@notty);
        # a dead one from before a sleep or network change keeps the port (nginx then answers 504),
        # so end those first. Note: this also ends any other plain tunnel session of the same VPS user.
        try:
            subprocess.run([self.ssh, "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", self.vps,
                            'pkill -u $(id -un) -f "^sshd: $(id -un)$"'],
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           timeout=30, creationflags=subprocess.CREATE_NO_WINDOW if WINDOWS else 0)
        except subprocess.TimeoutExpired:
            pass
        time.sleep(1)
        self.rtunnel.start(self.env)

    def probe(self):
        try:
            r = subprocess.run([self.ffprobe, "-v", "error", "-timeout", "20000000", "-rtsp_transport", "tcp",
                                self.probe_url], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=40, env=self.env,
                               creationflags=subprocess.CREATE_NO_WINDOW if WINDOWS else 0)
            return r.returncode == 0
        except (subprocess.TimeoutExpired, OSError):
            return False

    def run_cleanup(self):
        if self.cleanup_proc and self.cleanup_proc.poll() is None:
            return
        kw = {"creationflags": subprocess.CREATE_NO_WINDOW} if WINDOWS else {}
        self.cleanup_log.write(f"--- {datetime.now():%Y-%m-%d %H:%M:%S}\n".encode())
        self.cleanup_proc = subprocess.Popen([self.py, "cleanup.py"], cwd=ROOT, env=self.env, stdin=subprocess.DEVNULL,
                                             stdout=self.cleanup_log.f, stderr=subprocess.STDOUT, **kw)

    def sleep(self, seconds):
        """Sleep in 1 s steps so Ctrl+C / the stop file are noticed quickly."""
        end = time.monotonic() + seconds
        while not self.stopping and time.monotonic() < end:
            if STOP_FILE.exists():
                log("stop requested")
                self.stopping = True
                break
            time.sleep(1)
        return not self.stopping

    def run(self):
        log(f"supervisor started (pid {os.getpid()})")
        self.tunnel.start(self.env)
        self.web.start(self.env)
        self.start_rtunnel()
        if not self.sleep(10):
            return
        self.capture.start(self.env)
        fails = tick = 0
        while self.sleep(TICK):
            tick += 1
            if WINDOWS:
                k32.SetThreadExecutionState(0x80000000 | 0x00000001)  # ES_CONTINUOUS | ES_SYSTEM_REQUIRED
            if tick % PROBE_EVERY == 0 and self.tunnel.alive():
                if self.probe():
                    fails = 0
                else:
                    fails += 1
                    if fails >= 2:
                        log("tunnel unresponsive, restarting")
                        self.tunnel.stop()
                        time.sleep(2)
                        self.tunnel.start(self.env)
                        fails = 0
            if tick % CLEANUP_EVERY == 0:
                self.run_cleanup()
            if not self.tunnel.alive():
                log("tunnel died, restarting")
                self.tunnel.start(self.env)
            if not self.capture.alive():
                log("capture died, restarting")
                self.capture.start(self.env)
            if not self.web.alive():
                log("web died, restarting")
                self.web.start(self.env)
            if self.vps and not self.rtunnel.alive():
                log("reverse tunnel down, reconnecting")
                self.start_rtunnel()

    def shutdown(self):
        self.stopping = True
        log("stopping children")
        for c in (self.capture, self.web, self.rtunnel, self.tunnel):
            try:
                c.stop()
            except Exception as e:  # keep going: every child must be stopped
                log(f"{c.name}: stop failed: {e}")
        if self.cleanup_proc and self.cleanup_proc.poll() is None:
            self.cleanup_proc.kill()
        log("supervisor stopped")


# ---------------------------------------------------------------- commands
def running_pid():
    try:
        pid = int(PID_FILE.read_text().strip())
    except (OSError, ValueError):
        return None
    img = pid_image(pid)
    return pid if img and "python" in Path(img).name.lower() else None


def cmd_stop():
    pid = running_pid()
    if not pid:
        print("not running")
        PID_FILE.unlink(missing_ok=True)
        return 0
    STOP_FILE.touch()
    for _ in range(40):
        if not pid_image(pid):
            break
        time.sleep(0.5)
    else:
        print(f"supervisor {pid} did not stop in 20 s, terminating it (its job object ends the children)")
        kill_pid(pid)
    STOP_FILE.unlink(missing_ok=True)
    print(f"stopped (pid {pid})")
    if WINDOWS:
        q = subprocess.run(["sc", "query", "PeopleMonitor"], capture_output=True, text=True)
        if "RUNNING" in q.stdout:
            print("Note: the PeopleMonitor service is running and will restart it; use: nssm stop PeopleMonitor")
    return 0


def cmd_run():
    global RUN_LOG
    pid = running_pid()
    if pid:
        print(f"already running (pid {pid}); stop it first: python supervisor.py stop")
        return 1
    STOP_FILE.unlink(missing_ok=True)
    os.chdir(ROOT)
    load_env()
    RUN_LOG = RotatingLog("run.log")
    # The service has no stdout file (NSSM's own redirection hangs its stop), so a crash goes to run.log.
    sys.excepthook = lambda t, v, tb: log("supervisor crashed:\n" + "".join(traceback.format_exception(t, v, tb)))
    if WINDOWS:
        # Children inherit this job: if the supervisor itself is killed, they all go with it.
        try:
            k32.AssignProcessToJobObject(new_job(), k32.GetCurrentProcess())
        except OSError as e:
            log(f"supervisor job object failed ({e})")
    PID_FILE.write_text(str(os.getpid()))
    sup = Supervisor()

    def on_signal(*_):
        sup.stopping = True
    signal.signal(signal.SIGTERM, on_signal)
    if WINDOWS:
        signal.signal(signal.SIGBREAK, on_signal)
    try:
        sup.run()
    except KeyboardInterrupt:
        log("Ctrl+C")
    finally:
        signal.signal(signal.SIGINT, signal.SIG_IGN)  # a second Ctrl+C must not interrupt the shutdown
        sup.shutdown()
        PID_FILE.unlink(missing_ok=True)
        STOP_FILE.unlink(missing_ok=True)
    return 0


if __name__ == "__main__":
    arg = sys.argv[1] if len(sys.argv) > 1 else "run"
    if arg == "stop":
        sys.exit(cmd_stop())
    if arg == "status":
        pid = running_pid()
        print(f"running (pid {pid})" if pid else "not running")
        sys.exit(0 if pid else 1)
    if arg == "run":
        sys.exit(cmd_run())
    print(__doc__)
    sys.exit(2)
