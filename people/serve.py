"""PeopleMonitor web server (runs on the Mac next to the data).

Login is required when PM_USER/PM_PASS are set; without them it serves openly,
which is meant for localhost only. The public site reaches this server through
an SSH reverse tunnel from the VPS (see run.sh).

Env: HOST (127.0.0.1), PORT (8090), PM_USER, PM_PASS, PM_SECRET (cookie signing key).
"""
import hashlib
import hmac
import http.server
import json
import mimetypes
import os
import re
import secrets
import time
import traceback
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlparse

import db
import enroll
import identity
import lockwatch
import strangers
import vehicles
import web
import dashboard_page
import home_page
import homewatch
from plates import normalise


def load_env():
    env = Path(__file__).parent / ".env"
    if env.exists():
        for line in env.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.startswith("#"):
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip())


load_env()

HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "8090"))
USER = os.environ.get("PM_USER", "")
PASS = os.environ.get("PM_PASS", "")
SECRET = (os.environ.get("PM_SECRET") or secrets.token_hex(32)).encode()
COOKIE = "pm_session"
SESSION_DAYS = 30
FAILS: dict[str, list[float]] = {}  # ip -> recent failed login times
IMG_ROOTS = {"captures": db.CAPTURES, "people": db.PEOPLE_DIR, "plates": db.PLATES_DIR, "lock": lockwatch.LOCK_DIR, "bodies": db.ROOT / "bodies",
             "uploads": db.UPLOADS_DIR, "snaps": homewatch.SNAP_DIR}

LOGIN_PAGE = """<!doctype html><html lang="vi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Đăng nhập · UniveralMonitor</title>
<style>
:root{{--bg:#f6f7f9;--card:#fff;--fg:#1d2330;--muted:#667085;--line:#d0d5dd;--accent:#2563eb;--err:#d92d20}}
@media (prefers-color-scheme:dark){{:root{{--bg:#111418;--card:#1a1f26;--fg:#e6e9ef;--muted:#98a2b3;--line:#344054;--accent:#60a5fa;--err:#f97066}}}}
body{{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif;padding:16px;box-sizing:border-box}}
form{{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px;width:100%;max-width:340px;box-sizing:border-box}}
h1{{font-size:20px;margin:0 0 4px}} p{{color:var(--muted);margin:0 0 16px}}
label{{display:block;font-size:13px;margin:12px 0 4px}}
input{{width:100%;box-sizing:border-box;padding:10px;border:1px solid var(--line);border-radius:8px;background:transparent;color:var(--fg);font:inherit}}
button{{margin-top:18px;width:100%;padding:10px;border:0;border-radius:8px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}}
.err{{color:var(--err);margin-top:12px;font-size:14px}}
</style></head><body>
<form method="post" action="/login">
<h1>PeopleMonitor</h1><p>Ra vào toà nhà</p>
<label for="u">Tài khoản</label><input id="u" name="username" autocomplete="username" required autofocus>
<label for="p">Mật khẩu</label><input id="p" name="password" type="password" autocomplete="current-password" required>
<button type="submit">Đăng nhập</button>{error}
</form></body></html>"""


def sign(user, expires):
    msg = f"{user}|{expires}".encode()
    return f"{user}|{expires}|{hmac.new(SECRET, msg, hashlib.sha256).hexdigest()}"


def valid_session(token):
    try:
        user, expires, _ = token.rsplit("|", 2)
        return int(expires) > time.time() and hmac.compare_digest(sign(user, expires), token)
    except ValueError:
        return False


# Served under a path of another site (UniveralMonitor: birdmonitor.tuandv.id.vn/u/ is proxied here
# by the bird server, which strips "/u" and sends X-Forwarded-Prefix). Pages keep their absolute
# links; they are rewritten on the way out.
ROUTE_ROOTS = ("person|event|faces|people|plate|lock|stranger|strangers|watch|home|img|live|vehicles|suspects|"
               "settings|dashboard|attendance|stats|casing|door|login|logout|vehicle|suggest")
LINK_RE = re.compile(r"""(?<!data-bird href=)([`'"])/(?!/)(?=(?:%s)\b|[?"'`])""" % ROUTE_ROOTS)


def with_prefix(html, prefix):
    return LINK_RE.sub(lambda m: m[1] + prefix + "/", html) if prefix else html


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    # -------------------------------------------------------------- plumbing
    @property
    def prefix(self):
        p = (self.headers.get("X-Forwarded-Prefix") or "").rstrip("/")
        return p if re.fullmatch(r"(/[A-Za-z0-9_-]+)*", p) else ""

    def client_ip(self):
        return self.headers.get("X-Real-IP") or self.client_address[0]

    def secure(self):
        return self.headers.get("X-Forwarded-Proto") == "https"

    def authed(self):
        if not USER:
            return True
        for part in (self.headers.get("Cookie") or "").split(";"):
            name, _, value = part.strip().partition("=")
            if name == COOKIE and valid_session(value):
                return True
        return False

    def send_body(self, code, body, ctype="text/html; charset=utf-8", headers=(), cache="no-store"):
        if isinstance(body, str) and ctype.startswith("text/html"):
            body = with_prefix(body, self.prefix)
        data = body if isinstance(body, bytes) else body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", cache)
        for k, v in headers:
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def redirect(self, location, headers=()):
        self.send_response(303)
        if location.startswith("/") and not location.startswith("//"):
            location = self.prefix + location
        self.send_header("Location", quote(location, safe=":/?&=#%"))
        self.send_header("Content-Length", "0")
        for k, v in headers:
            self.send_header(k, v)
        self.end_headers()

    def cookie(self, value, max_age):
        flags = "; Secure" if self.secure() else ""
        return ("Set-Cookie", f"{COOKIE}={value}; Max-Age={max_age}; Path=/; HttpOnly; SameSite=Lax{flags}")

    def form(self):
        """First value per field; all values (e.g. ticked checkboxes) in self.form_lists."""
        length = min(int(self.headers.get("Content-Length") or 0), 64 * 1024)
        self.form_lists = parse_qs(self.rfile.read(length).decode(errors="replace"))
        return {k: v[0] for k, v in self.form_lists.items()}

    def upload(self, pid):
        """One photo per request (raw JPEG body, shrunk by the browser); answers JSON."""
        length = int(self.headers.get("Content-Length") or 0)
        if not db.conn().execute("SELECT 1 FROM people WHERE id=?", (pid,)).fetchone():
            err = "không tìm thấy người này"
        elif not 0 < length <= 8 * 1024 * 1024:
            err = "ảnh quá lớn"
        else:
            try:
                err = enroll.add_photo(pid, self.rfile.read(length))
            except Exception:
                traceback.print_exc()
                err = "lỗi máy chủ"
        self.send_body(200, json.dumps({"error": err}), "application/json")

    def back(self, fallback="/"):
        ref = self.headers.get("Referer") or ""
        path = urlparse(ref).path if ref else ""
        if self.prefix and path.startswith(self.prefix + "/"):
            path = path[len(self.prefix):]  # redirect() adds it back
        return (path + ("?" + urlparse(ref).query if urlparse(ref).query else "")) if path.startswith("/") else fallback

    def serve_image(self, root, rel):
        base = IMG_ROOTS.get(root)
        if not base:
            return self.send_body(404, "Not found", "text/plain")
        path = (base / unquote(rel)).resolve()
        if not str(path).startswith(str(base.resolve()) + os.sep) or not path.is_file():
            return self.send_body(404, "Not found", "text/plain")
        ctype = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        self.send_body(200, path.read_bytes(), ctype, cache="private, max-age=86400")

    def serve_live(self, ch):
        """Latest live frame; asking for it keeps capture writing frames (db.LIVE_DIR)."""
        if not ch.isdigit():
            return self.send_body(404, "Not found", "text/plain")
        db.LIVE_DIR.mkdir(exist_ok=True)
        (db.LIVE_DIR / f"ch{ch}.want").touch()
        frame = db.LIVE_DIR / f"ch{ch}.jpg"
        try:
            mtime = frame.stat().st_mtime
            if time.time() - mtime < 10:
                return self.send_body(200, frame.read_bytes(), "image/jpeg",
                                      [("X-Frame-Time", time.strftime("%H:%M:%S", time.localtime(mtime)))])
        except OSError:
            pass
        self.send_body(503, "Chưa có hình", "text/plain; charset=utf-8")

    def log_message(self, *args):
        pass

    # -------------------------------------------------------------- routes
    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        url = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(url.query).items()}
        path = url.path
        if path == "/login":
            return self.send_body(200, LOGIN_PAGE.format(error=""))
        if path == "/logout":
            return self.redirect("/login", [self.cookie("", 0)])
        if not self.authed():
            return self.redirect("/login")
        try:
            if path.startswith("/img/"):
                _, _, root, rel = path.split("/", 3)
                return self.serve_image(root, rel)
            if path == "/live.jpg":
                return self.serve_live(q.get("ch", "1"))
            logout = bool(USER)
            page = None
            if path == "/":
                page = web.page_today(q)
            elif path == "/home":
                page = home_page.page(q, q.get("msg", ""))
            elif path == "/home/zone":
                page = home_page.page_zone(q)
            elif path == "/dashboard":
                page = dashboard_page.page(q, web.layout)
            elif path == "/people":
                page = web.page_people(q, q.get("msg", ""))
            elif m := re.fullmatch(r"/person/(\d+)", path):
                page = web.page_person(int(m[1]), q, q.get("msg", ""))
            elif path == "/stats":
                page = web.page_stats(q)
            elif path == "/attendance":
                page = web.page_attendance(q)
            elif path == "/live":
                page = web.page_live(q)
            elif path == "/watch":
                page = web.page_watch(q, q.get("msg", ""))
            elif path == "/suggest":
                return self.redirect("/people?show=similar")
            elif path == "/casing":
                page = web.page_casing(q, q.get("msg", ""))
            elif path == "/suspects":
                page = web.page_suspects(q, q.get("msg", ""))
            elif path == "/strangers":
                page = web.page_strangers(q, q.get("msg", ""))
            elif path == "/door":
                page = web.page_door(q, q.get("msg", ""))
            elif path == "/vehicles":
                page = web.page_vehicles(q)
            elif path == "/settings":
                page = web.page_settings(q, q.get("msg", ""))
            if page is None:
                return self.send_body(404, "Không tìm thấy", "text/plain; charset=utf-8")
            if not logout:
                page = page.replace('<span class="sp"></span><a class="out" href="/logout">Đăng xuất</a>', "")
            elif "/logout" not in page:
                page = page.replace("</nav>", '<span class="sp"></span><a class="out" href="/logout">Đăng xuất</a></nav>', 1)
            self.send_body(200, page)
        except Exception:
            traceback.print_exc()
            self.send_body(500, "Lỗi máy chủ", "text/plain; charset=utf-8")

    def do_POST(self):
        path = urlparse(self.path).path
        if path == "/login":
            return self.login()
        if not self.authed():
            return self.redirect("/login")
        if m := re.fullmatch(r"/person/(\d+)/upload", path):
            return self.upload(int(m[1]))
        f = self.form()
        try:
            if m := re.fullmatch(r"/person/(\d+)/save", path):
                pid = int(m[1])
                c = db.conn()
                c.execute(
                    "UPDATE people SET name=?, apartment=?, phone=?, note=? WHERE id=?",
                    tuple((f.get(k) or "").strip()[:200] or None for k in ("name", "apartment", "phone", "note")) + (pid,),
                )
                c.commit()
                return self.redirect(f"/person/{pid}?msg=Đã lưu")
            if m := re.fullmatch(r"/person/(\d+)/merge", path):
                src, into = int(m[1]), int(f.get("into") or 0)
                if into and into != src:
                    identity.merge(src, into)
                    return self.redirect(f"/person/{into}?msg=Đã gộp")
                return self.redirect(f"/person/{src}")
            if m := re.fullmatch(r"/person/(\d+)/delete", path):
                identity.delete_person(int(m[1]))
                return self.redirect("/people")
            if path == "/watch":
                pid = f.get("pid", "")
                if pid.isdigit():
                    on = f.get("on") == "1"
                    db.set_watch(int(pid), on)
                    p = db.conn().execute("SELECT * FROM people WHERE id=?", (int(pid),)).fetchone()
                    msg = f"{'Đã thêm' if on else 'Đã bỏ'} {db.display_name(p) if p else ''} {'vào' if on else 'khỏi'} theo dõi riêng"
                    return self.redirect(self.back("/watch").split("?")[0] + "?msg=" + quote(msg))
                return self.redirect(self.back("/watch"))
            if path == "/home/focus":
                pid = f.get("pid", "")
                db.set_setting("focus_person", pid if pid.isdigit() else "")
                return self.redirect("/home?msg=" + quote("Đã chọn " + homewatch.focus_name() if pid.isdigit() else "Đã bỏ chọn"))
            if path == "/home/bird":
                return self.redirect("/home?msg=" + quote(home_page.save_bird(f)))
            if path == "/home/settings":
                return self.redirect("/home?msg=" + quote(home_page.save_settings(f)))
            if path == "/home/zone":
                return self.redirect("/home?msg=" + quote(home_page.save_zone(f)))
            if path == "/home/report":
                err = lockwatch.telegram_send(homewatch.morning_text())
                return self.redirect("/home?msg=" + quote(err or "Đã gửi báo cáo sáng"))
            if path == "/home/test":
                err = lockwatch.telegram_send("🔔 Thử thông báo từ HomeCam.")
                return self.redirect("/home?msg=" + quote(err or "Đã gửi thử Telegram"))
            if path == "/people/new":
                name = (f.get("name") or "").strip()[:200]
                if not name:
                    return self.redirect("/people")
                c = db.conn()
                pid = c.execute("INSERT INTO people(name, created) VALUES(?,?)",
                                (name, time.strftime("%Y-%m-%dT%H:%M:%S"))).lastrowid
                c.commit()
                return self.redirect(f"/person/{pid}?msg=Đã thêm {quote(name)}. Tải ảnh mẫu ở mục Ảnh mẫu bên dưới")
            if m := re.fullmatch(r"/event/(\d+)/move", path):
                to = f.get("to", "")
                if to == "new":
                    pid = identity.move_event(int(m[1]), None)
                    return self.redirect(f"/person/{pid}?msg=Đã chuyển sang người mới, đặt tên ở đây" if pid else self.back())
                if to.isdigit():
                    pid = identity.move_event(int(m[1]), int(to))
                    p = db.conn().execute("SELECT * FROM people WHERE id=?", (pid,)).fetchone() if pid else None
                    back = self.back().split("?")[0]
                    return self.redirect(f"{back}?msg=Đã chuyển lượt sang {quote(db.display_name(p))}" if p else self.back())
                return self.redirect(self.back())
            if m := re.fullmatch(r"/event/(\d+)/split", path):
                new = identity.split_event(int(m[1]))
                return self.redirect(f"/person/{new}?msg=Đã tách thành người mới" if new else self.back())
            if m := re.fullmatch(r"/event/(\d+)/delete", path):
                identity.delete_event(int(m[1]))
                return self.redirect(self.back())
            if m := re.fullmatch(r"/stranger/(\d+)/ack", path):
                strangers.ack(int(m[1]), f.get("on") == "1")
                return self.redirect(self.back("/strangers"))
            if path == "/vehicle/owner":
                person = f.get("person")
                vehicles.set_owner(f.get("text", ""), int(person) if person and person.isdigit() else None)
                return self.redirect(self.back("/vehicles"))
            if m := re.fullmatch(r"/plate/(\d+)", path):
                raw = (f.get("text") or "").upper()
                text = normalise(raw) or re.sub(r"[^A-Z0-9]", "", raw) or None
                c = db.conn()
                # A human-corrected plate is never a parked-bike false link.
                c.execute("UPDATE plates SET text=?, parked=0 WHERE id=?", (text, int(m[1])))
                c.commit()
                return self.redirect(self.back("/vehicles"))
            if m := re.fullmatch(r"/plate/(\d+)/delete", path):
                c = db.conn()
                row = c.execute("SELECT crop FROM plates WHERE id=?", (int(m[1]),)).fetchone()
                if row and row["crop"]:
                    (db.PLATES_DIR / row["crop"]).unlink(missing_ok=True)
                c.execute("DELETE FROM plates WHERE id=?", (int(m[1]),))
                c.commit()
                return self.redirect(self.back("/vehicles"))
            if path == "/people/merge":
                ids = [i for i in self.form_lists.get("ids", []) if i.isdigit()]
                if len(ids) < 2:
                    return self.redirect(self.back("/people"))
                target = identity.merge_many(ids, f.get("target") or None)
                if target is None:
                    return self.redirect("/people?msg=Chọn tên giữ lại khi gộp nhiều người đã đặt tên")
                return self.redirect(f"/person/{target}?msg=Đã gộp {len(ids)} thẻ thành một người")
            if m := re.fullmatch(r"/lock/(\d+)/label", path):
                label = f.get("label") or None
                if label in lockwatch.LABELS or label is None:
                    c = lockwatch.conn()
                    c.execute("UPDATE lock_obs SET label=? WHERE id=?", (label, int(m[1])))
                    c.commit()
                    lockwatch.reclassify_recent()
                return self.redirect("/door")
            if path == "/lock/roi":
                try:
                    vals = [max(0, int(f.get(k, ""))) for k in ("x", "y", "w", "h")]
                    db.set_setting("lock_roi", ",".join(map(str, vals)))
                    return self.redirect("/door?msg=Đã lưu vùng ổ khoá (áp dụng từ ảnh tiếp theo)")
                except ValueError:
                    return self.redirect("/door?msg=Vùng không hợp lệ")
            if path == "/lock/alerts":
                db.set_setting("lock_alerts", "1" if f.get("on") == "1" else "0")
                return self.redirect("/door")
            if path == "/lock/enabled":
                on = f.get("on") == "1"
                db.set_setting("lock_enabled", "1" if on else "0")
                return self.redirect("/door?msg=" + ("Đã bật theo dõi khoá" if on else "Đã tắt theo dõi khoá"))
            if path == "/lock/test":
                err = lockwatch.telegram_send("🔔 Thử thông báo từ PeopleMonitor (khoá cửa).")
                return self.redirect("/door?msg=" + (err or "Đã gửi thử Telegram"))
            if path == "/faces/delete":
                identity.delete_faces([i for i in self.form_lists.get("faces", []) if i.isdigit()])
                return self.redirect(self.back("/people"))
            if path == "/people/discard":
                ids = [i for i in self.form_lists.get("ids", []) if i.isdigit()]
                identity.discard_unnamed(ids)
                return self.redirect(self.back("/people"))
            if path == "/people/discard_all":
                n = identity.discard_unnamed()
                return self.redirect(f"/people?msg=Đã huỷ {n} người lạ, hệ thống sẽ thu thập lại")
            if path == "/settings":
                for ch in web.CHANNELS:
                    v = f.get(f"ch{ch}", "")
                    db.set_setting(f"ch{ch}_toward", v if v in ("in", "out") else "")
                    identity.recompute_directions(ch)
                if f.get("alerts_form"):
                    for kind in ("stranger", "theft", "casing"):
                        db.set_setting(f"alert_{kind}", "1" if f.get(f"alert_{kind}") == "1" else "0")
                quiet = (f.get("quiet_hours") or "").replace(" ", "")
                if quiet == "" or all(len(p) == 11 and p[2] == ":" and p[5] == "-" and p[8] == ":" for p in quiet.split(",")):
                    db.set_setting("quiet_hours", quiet)
                days = f.get("stranger_days", "")
                if days.isdigit() and 1 <= int(days) <= 365:
                    db.set_setting("stranger_days", days)
                return self.redirect("/settings?msg=Đã lưu")
            self.send_body(404, "Không tìm thấy", "text/plain; charset=utf-8")
        except Exception:
            traceback.print_exc()
            self.send_body(500, "Lỗi máy chủ", "text/plain; charset=utf-8")

    def login(self):
        if not USER:
            return self.redirect("/")
        ip = self.client_ip()
        now = time.time()
        recent = [t for t in FAILS.get(ip, []) if now - t < 600]
        if len(recent) >= 10:
            return self.send_body(429, LOGIN_PAGE.format(error='<div class="err">Sai quá nhiều lần, thử lại sau 10 phút.</div>'))
        f = self.form()
        user, pw = f.get("username", ""), f.get("password", "")
        if hmac.compare_digest(user.encode(), USER.encode()) & hmac.compare_digest(pw.encode(), PASS.encode()):
            FAILS.pop(ip, None)
            expires = str(int(now + SESSION_DAYS * 86400))
            first = os.environ.get("NAV_PAGES", "").split(",")[0] or "/dashboard"  # home: /home
            return self.redirect(first, [self.cookie(sign(user, expires), SESSION_DAYS * 86400)])
        FAILS[ip] = recent + [now]
        time.sleep(1)
        return self.send_body(401, LOGIN_PAGE.format(error='<div class="err">Sai tài khoản hoặc mật khẩu.</div>'))


if __name__ == "__main__":
    for d in IMG_ROOTS.values():
        d.mkdir(exist_ok=True)
    db.conn()
    import logging
    import threading

    import alerts

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    if os.environ.get("ALERTS", "1") == "1":  # ALERTS=0 for test/demo servers
        threading.Thread(target=alerts.loop, daemon=True, name="alerts").start()
        if "home" in alerts.KINDS:  # home version: floor / bathroom / wake-up / morning report
            threading.Thread(target=homewatch.loop, daemon=True, name="home").start()
    print(f"http://{HOST}:{PORT}" + (" (login required)" if USER else ""))
    http.server.ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
