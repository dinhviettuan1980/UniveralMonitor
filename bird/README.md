# 🐦 BirdMonitor

Giám sát và trò chuyện từ xa với vẹt cockatiel bằng một chiếc điện thoại Android cũ.

- **Android cũ** (IP Webcam) = camera + micro + loa, đặt cạnh lồng.
- **Server Node.js** điều phối mọi thứ: stream, ghi hình, phát âm thanh, phát hiện tiếng gọi, cảnh báo, lịch.
- **Web** (`https://birdmonitor.tuandv.id.vn`), **app iOS native** và **Telegram bot** — tất cả là client của cùng một API, không lặp nghiệp vụ.

---

## Mục lục

1. [Kiến trúc](#1-kiến-trúc)
2. [Phần cứng & an toàn cho vẹt](#2-phần-cứng--an-toàn-cho-vẹt)
3. [Cấu hình điện thoại Android](#3-cấu-hình-điện-thoại-android)
4. [Deploy server](#4-deploy-server)
5. [Domain, HTTPS và Tailscale](#5-domain-https-và-tailscale)
6. [App iOS: build và cài qua TestFlight](#6-app-ios-build-và-cài-qua-testflight)
7. [Telegram bot](#7-telegram-bot)
8. [Lịch tự động và giới hạn bảo vệ vẹt](#8-lịch-tự-động-và-giới-hạn-bảo-vệ-vẹt)
9. [Phát triển & test](#9-phát-triển--test)
10. [Troubleshooting](#10-troubleshooting)
11. [Quyết định kỹ thuật & giới hạn đã biết](#11-quyết-định-kỹ-thuật--giới-hạn-đã-biết)

---

## 1. Kiến trúc

```
 Nhà                                              Internet
┌──────────────────────────────┐
│ Android cũ (Wi‑Fi nhà)       │      Tailscale (WireGuard, mã hoá)
│  ├─ IP Webcam :8080          │◄──────────────────────────────┐
│  │   MJPEG /video, /audio.wav│                               │
│  │   /shot.jpg, RTSP         │                               │
│  ├─ adbd :5555 (ADB qua mạng)│                               │
│  └─ app Tailscale (100.x.x.x)│                               │
└──────────────────────────────┘                               │
                                                   ┌───────────┴──────────────────────┐
                                                   │ VPS Ubuntu 103.163.216.32        │
                                                   │  BirdMonitor (systemd, :8787)    │
                                                   │   device/  ADB + IP Webcam client│
                                                   │   stream/  1 upstream → N client │
                                                   │   capture/ snapshot, clip, audio │
                                                   │   talkback/ hàng đợi phát loa    │
                                                   │   detect/  tiếng gọi, hoảng đêm  │
                                                   │   schedule/ lịch + guardrails    │
                                                   │   push/ APNs  bot/ Telegram      │
                                                   │  nginx + Let's Encrypt           │
                                                   └───────┬──────────────┬───────────┘
                                                           │ HTTPS        │ HTTPS
                                     birdmonitor.tuandv.id.vn        birdapi.tuandv.id.vn
                                         (Web UI React)                 (app iOS, widget)
```

**Server là nguồn chân lý duy nhất.** Web, iOS và Telegram gọi cùng service layer (`server/src/talkback`, `capture`, `detect`…).

**Một upstream duy nhất tới điện thoại:** `/api/stream` (MJPEG) và `/api/audio` (WAV) mở đúng một kết nối tới IP Webcam rồi fan‑out cho mọi client. Không ai xem video thì đóng upstream video; luồng audio luôn mở vì bộ phát hiện tiếng gọi cần nó.

### Cấu trúc thư mục

| Thư mục    | Nội dung                                                                          |
| ---------- | --------------------------------------------------------------------------------- |
| `shared/`  | Kiểu dữ liệu protocol + schema cài đặt (zod) dùng chung server/web                |
| `server/`  | Service Node.js (Fastify, grammY, node-cron, pino, zod)                           |
| `web/`     | React + Vite + Tailwind                                                           |
| `ios/`     | SwiftUI app + widget + notification service extension, sinh project bằng XcodeGen |
| `scripts/` | `setup-device`, `doctor`, `deploy`, `fake-ipwebcam`                               |
| `deploy/`  | systemd unit, cấu hình nginx                                                      |

---

## 2. Phần cứng & an toàn cho vẹt

**Cần có:** 1 điện thoại Android ≥ 8.0, cáp sạc dài, giá kẹp gooseneck, (tuỳ chọn) ổ cắm Tapo P100 + đèn ngủ 3W.

**Đặt máy:**

- Cách lồng **1–2 m**, hơi chéo từ trên xuống để thấy cầu đậu, cốc ăn, cốc nước và đáy lồng. **Không đặt sát lồng** — vẹt sẽ cắn máy và dây.
- Dùng **camera trước** (cùng phía màn hình và loa) để loa hướng về lồng. Đổi bằng `CAMERA_FACING=back` nếu cần.
- **Tháo ốp lưng** cho thoáng nhiệt, tránh nắng trực tiếp. Pin nóng lâu ngày sẽ phồng — server tự hạ độ phân giải ở 40°C và tạm dừng camera ở 45°C.

**An toàn cho vẹt:**

- **Dây điện phải ngoài tầm mỏ** (đi trong nẹp/ống bọc). Cockatiel cắn dây rất giỏi; dây sạc là nguy hiểm số 1.
- **Lau ống kính mỗi tuần.** Cockatiel tạo rất nhiều bụi lông (powder down); 1 tháng không lau là hình mờ như sương.
- Màn hình hướng vào lồng **không được sáng ban đêm** (server chặn bật màn hình 19:00–06:00).
- Đèn ngủ chỉ bật khi phát hiện hoảng đêm và tự tắt sau 20 phút.

---

## 3. Cấu hình điện thoại Android

> **Cách mới (khuyên dùng): app BirdMonitor Android** ([android/](android/)). Build và đưa lên server: `android/build.sh pc1@103.163.216.32`. Cài lần đầu: mở `https://birdmonitor.tuandv.id.vn/api/android/apk` trên điện thoại, cấp 4 quyền trong app (Trợ năng chỉ để tự bấm Cài đặt khi cập nhật) rồi tích bật. Chỉ một app dùng được camera: tắt "Loa" và "Camera + micro" trong app khác trước. Cập nhật: tăng `versionCode`, build lại, bấm nút Cập nhật ở tab Thiết bị trên web. App tự nối ra `wss://…/ws?role=camera` và `role=speaker`: hình, tiếng, pin, nhiệt độ, âm lượng, màn hình cho vẹt, và điều khiển ổ Tapo trong mạng nhà qua đường hầm của app. Khóa ký ở `~/.android/birdmonitor-release.*`, ngoài repo, phải giữ lại. Remote vào điện thoại vẫn dùng app RemoteDesk riêng. Không cần Tailscale, ADB hay cắm USB; khởi động lại điện thoại thì app tự chạy lại. `ANDROID_HOST` có thể để trống; nếu vẫn đặt, IP Webcam + ADB chỉ còn là đường dự phòng khi app mất kết nối. Phần dưới đây là cách cũ.

### 3.1 Chuẩn bị

1. Cài **IP Webcam** từ Google Play: <https://play.google.com/store/apps/details?id=com.pas.webcam> (script **không** tự tải APK).
2. Cài **Tailscale** từ Google Play, đăng nhập **cùng tài khoản** với VPS. Trong Cài đặt Android → VPN → Tailscale → bật _Always-on VPN_.
3. Bật _Tùy chọn nhà phát triển_ (chạm 7 lần vào "Số hiệu bản tạo") → bật **Gỡ lỗi USB**.

### 3.2 Chạy script (máy Mac/PC đang cắm USB)

```bash
npm install
npm run setup-device            # hoặc ./scripts/setup-device.sh
```

Script làm tự động và **kiểm tra lại từng mục** (✓/✗):

| Bước | Việc                                                                                                                                                                                                                                                                                                                                         |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1–2  | Kiểm tra `adb`, tìm đúng 1 máy qua USB, hướng dẫn bấm _Allow_ nếu `unauthorized`                                                                                                                                                                                                                                                             |
| 3    | In model, Android/API, % pin, nhiệt độ, sức khoẻ pin                                                                                                                                                                                                                                                                                         |
| 4    | Kiểm tra IP Webcam đã cài                                                                                                                                                                                                                                                                                                                    |
| 5    | `stay_on_while_plugged_in=7`, `screen_off_timeout=30s`, Wi‑Fi không ngủ (chỉ Android < 11 — từ API 30 key này bị bỏ và Wi‑Fi luôn bật), miễn Doze (`cmd deviceidle` → fallback `dumpsys deviceidle`), `RUN_IN_BACKGROUND`/`RUN_ANY_IN_BACKGROUND`, cấp quyền CAMERA/RECORD_AUDIO(/POST_NOTIFICATIONS), hạ độ sáng, tạo `/sdcard/BirdMonitor` |
| 6    | Lấy IP Wi‑Fi, IP Tailscale, MAC; `adb tcpip 5555`; `adb connect` và xác minh                                                                                                                                                                                                                                                                 |
| 7–8  | Khởi động `com.pas.webcam/.Rolling`, probe `/status.json` (qua `adb forward`, chạy được cả khi máy tính khác mạng), in bảng khả năng camera                                                                                                                                                                                                  |
| 10   | Ghi `.env` (ưu tiên IP Tailscale cho `ANDROID_HOST`), **giữ nguyên giá trị bạn đã điền**                                                                                                                                                                                                                                                     |
| 11   | In checklist việc phải làm tay, kèm MAC để đặt DHCP reservation                                                                                                                                                                                                                                                                              |

Tuỳ chọn: `--serial <id>` (nhiều máy), `--env <file>`, `--skip-tcpip`, `--force-host` (ghi đè `ANDROID_HOST`).

### 3.3 Việc phải làm tay

- IP Webcam → bật _Run in background_, _Turn off screen_, độ phân giải 1280×720, _Audio mode: Enabled_, rồi **Start server**.
- Router: DHCP reservation cho MAC script in ra. (Android 10+ dùng MAC ngẫu nhiên theo mạng — chọn "MAC thiết bị" cho Wi‑Fi nhà nếu muốn cố định.)
- Sau khi có IP Tailscale của điện thoại: cập nhật `ANDROID_HOST` trong `/home/pc1/birdmonitor/.env` trên VPS rồi `sudo systemctl restart birdmonitor`.

### 3.4 Kiểm tra sức khoẻ bất cứ lúc nào

```bash
npm run doctor                         # trên VPS: cd ~/birdmonitor && npx tsx scripts/doctor.ts
npm run doctor -- --probe-audioin      # thử endpoint /audioin.wav (phát 0.3 s im lặng)
```

Báo cáo: ADB qua mạng, IP Webcam, nhiệt độ/pin, dung lượng đĩa, API, systemd/docker, Tailscale.

---

## 4. Deploy server

### 4.1 Hiện trạng production

- VPS `pc1@103.163.216.32`, code ở `/home/pc1/birdmonitor`, chạy bằng systemd unit `birdmonitor` (Node 20 hệ thống), lắng nghe `127.0.0.1:8787`.
- Cấu hình: `/home/pc1/birdmonitor/.env` (quyền 600, không nằm trong git). `API_TOKEN` được sinh ngẫu nhiên khi deploy lần đầu.
- Vì đĩa VPS nhỏ: `RECORDING_ENABLED=false`, `DATA_MAX_GB=1.5`.

### 4.2 Deploy bản mới

```bash
DEPLOY_HOST=pc1@103.163.216.32 ./scripts/deploy.sh
# chưa có SSH key thì: export SSHPASS='...' trước (không lưu mật khẩu vào file)
```

Script: build local → rsync (không đụng `.env`, `data/`, `secrets/`) → `npm ci --omit=dev` → cài systemd unit → restart → chờ `/api/health`.

Log: `journalctl -u birdmonitor -f` · Trạng thái: `systemctl status birdmonitor`.

### 4.3 Phương án Docker

```bash
cp .env.example .env    # điền giá trị
docker compose up -d --build
```

`network_mode: host` là chủ ý: ADB dùng TCP 5555 + server cục bộ 5037, RTSP dùng cổng RTP động, và container cần thấy interface `tailscale0` của host. Mạng bridge sẽ cần NAT cho RTSP và không thấy Tailscale.

### 4.4 Biến môi trường

Toàn bộ biến có giải thích trong [`.env.example`](.env.example). Quan trọng nhất: `API_TOKEN`, `ANDROID_HOST`, `TELEGRAM_*`, `APNS_*`, `TAPO_*`, `DATA_MAX_GB`.

---

## 5. Domain, HTTPS và Tailscale

| Hostname                           | Dùng cho                                        |
| ---------------------------------- | ----------------------------------------------- |
| `https://birdmonitor.tuandv.id.vn` | Web UI (cùng origin với `/api`, `/ws`)          |
| `https://birdapi.tuandv.id.vn`     | API cho app iOS, widget, notification extension |

- nginx: [`deploy/nginx/birdmonitor.conf`](deploy/nginx/birdmonitor.conf) — tắt buffering cho stream, WebSocket upgrade, rate-limit `/api/`, body 60 MB. Cài ở `/etc/nginx/sites-available/birdmonitor.tuandv.id.vn`.
- HTTPS: Let's Encrypt qua `certbot --nginx`, tự gia hạn.
- **Mic trên trình duyệt bắt buộc HTTPS** (secure context) — đã có cert thật nên nút "Nhấn giữ để nói" chạy trên web.
- Xác thực: **tắt trên production** (`API_TOKEN` để trống, dùng cá nhân). Khi đó web và app iOS vào thẳng, không hỏi token, và ai biết địa chỉ cũng xem được camera và nói vào loa. Muốn bật lại: đặt `API_TOKEN` (≥ 32 ký tự) rồi restart. Lúc đó web/iOS sẽ hỏi token; `<img>`, `<video>` và WebSocket dùng **media token** ký HMAC, hạn 12 giờ; 20 lần sai token / 15 phút từ một IP → khoá IP đó 15 phút.

**Tailscale** chỉ dùng để VPS nói chuyện với điện thoại ở nhà (không mở port nào ở router):

```bash
# trên VPS (đã cài; --accept-dns=false để không đụng DNS của các app khác)
sudo tailscale up --accept-dns=false --hostname=birdmonitor-vps
tailscale status         # phải thấy điện thoại (100.x.x.x)
```

Không cần cài Tailscale trên iPhone vì API đã có domain HTTPS công khai.

---

## 6. App iOS: build và cài qua TestFlight

Yêu cầu: Xcode 16+, iOS 17+, `brew install xcodegen`, tài khoản Apple Developer trả phí.

### 6.1 Tạo App ID và App Group (developer.apple.com → Certificates, IDs & Profiles)

1. **Identifiers → App IDs → +**: `com.<bạn>.birdmonitor`, bật **Push Notifications**, **App Groups**.
2. Tạo thêm `com.<bạn>.birdmonitor.widget` và `com.<bạn>.birdmonitor.notification-service` (bật App Groups).
3. **Identifiers → App Groups → +**: `group.com.<bạn>.birdmonitor`, gán cho cả 3 App ID.
   (Xcode với _Automatic signing_ có thể tự tạo các mục này ở lần build đầu.)

### 6.2 Tạo APNs key `.p8`

1. **Keys → +** → tick **Apple Push Notifications service (APNs)** → tải `AuthKey_XXXXXXXXXX.p8` (chỉ tải được 1 lần).
2. Ghi lại **Key ID** và **Team ID**.
3. Đưa key lên VPS:
   ```bash
   scp AuthKey_XXXXXXXXXX.p8 pc1@103.163.216.32:~/birdmonitor/secrets/
   ssh pc1@103.163.216.32 'chmod 600 ~/birdmonitor/secrets/*.p8'
   ```
4. Sửa `.env` trên VPS:
   ```
   APNS_KEY_PATH=./secrets/AuthKey_XXXXXXXXXX.p8
   APNS_KEY_ID=XXXXXXXXXX
   APNS_TEAM_ID=YOURTEAMID
   APNS_BUNDLE_ID=com.<bạn>.birdmonitor
   APNS_ENV=production
   ```
   rồi `sudo systemctl restart birdmonitor`. Server tự gửi tới đúng môi trường APNs của từng máy (build từ Xcode = sandbox, TestFlight = production).

### 6.3 Cấu hình signing và sinh project

```bash
cd ios
cp Config/Local.xcconfig.example Config/Local.xcconfig
# sửa DEVELOPMENT_TEAM và BIRDMONITOR_BUNDLE_PREFIX
xcodegen generate
open BirdMonitor.xcodeproj
```

Toàn bộ cấu hình project nằm trong [`ios/project.yml`](ios/project.yml); `.xcodeproj` được sinh ra và không commit.

### 6.4 Chạy thử trên iPhone

Chọn iPhone thật → Run. Mở app → nhập server `https://birdapi.tuandv.id.vn`, để trống ô token (server không bật xác thực) và ô "LAN" (server ở VPS).

### 6.4b Apple ID miễn phí (Personal Team)

Team miễn phí không có Push Notifications và App Groups, nên dùng spec riêng chỉ gồm app chính:

```bash
cd ios && xcodegen generate --spec project-personal.yml   # → BirdMonitorPersonal.xcodeproj
```

App ký bằng team miễn phí hết hạn sau 7 ngày, và team miễn phí chỉ đăng ký được vài thiết bị. Bản đang cài trên iPhone của chủ được ký bằng team trả phí (IMIP) với `project.yml` đầy đủ.

### 6.5 Archive và upload TestFlight

1. Xcode → chọn **Any iOS Device (arm64)** → **Product → Archive**.
2. Organizer → **Distribute App → TestFlight & App Store → Upload**.
3. App Store Connect → My Apps → **+ New App** (lần đầu, bundle ID ở trên) → tab **TestFlight** → thêm bản build vào _Internal Testing_.
4. Cài app **TestFlight** trên iPhone → nhận lời mời → Install.
5. Tăng `CURRENT_PROJECT_VERSION` trong `project.yml` cho mỗi lần upload.

### 6.6 Tính năng

- **Trực tiếp:** MJPEG tự giải mã (`MJPEGParser` — buffer có giới hạn, tự reconnect, dừng khi vào nền), VU meter realtime, nút mic lớn nhấn‑giữ (AVAudioEngine → AAC, haptic, vòng sóng), thư viện âm thanh một chạm, đèn, clip, im lặng.
- **Thông báo:** tiếng gọi bạn có nút **"🎵 Phát tiếng huýt sáo"** chạy ngay từ màn hình khoá không cần mở app; hoảng đêm dùng `interruption-level: time-sensitive` (xuyên Focus) và nút **"💡 Bật đèn ngủ"**; thông báo kèm ảnh (Notification Service Extension).
- **Widget:** small (ảnh + giờ), medium (ảnh + pin/nhiệt/camera), cập nhật ~15 phút.

### 6.7 Giới hạn của iOS (cố ý không vượt)

- App **không stream ở nền**: vào nền là ngắt MJPEG/WebSocket. Cảnh báo khi app đóng đến qua **push notification**.
- Widget không realtime; ~15 phút là mức iOS cho phép.
- Không bật _background audio_ (tốn pin, dễ bị soi) — chỉ làm khi bạn yêu cầu.

---

## 7. Telegram bot

1. Tạo bot với **@BotFather** → lấy token. Hỏi **@userinfobot** để biết user ID của bạn.
2. `.env` trên VPS: `TELEGRAM_BOT_TOKEN=...`, `TELEGRAM_ALLOWED_USER_IDS=123456789` → restart.
3. User không có trong danh sách bị bỏ qua lặng lẽ. Cảnh báo cũng gửi tới các user này.

| Lệnh                 | Việc                                                                 |
| -------------------- | -------------------------------------------------------------------- |
| `/xem`               | Ảnh chụp ngay                                                        |
| `/clip [giây]`       | Clip mp4 (mặc định 15 s, tối đa 120 s)                               |
| `/nghe [giây]`       | Voice message (mặc định 10 s)                                        |
| `/noi [tên]`         | Phát âm thanh trong thư viện (không có tên → hiện danh sách nút bấm) |
| `/im`                | Dừng phát, tắt màn hình                                              |
| `/den on\|off`       | Smart plug đèn ngủ                                                   |
| `/hoc` / `/hoc stop` | Bắt đầu / dừng một buổi học nói                                      |
| `/baocao`            | Báo cáo hôm nay                                                      |
| `/nhacnen on\|off`   | Bật/tắt nhạc nền tự động (không tham số → xem trạng thái)            |
| `/pin`               | Pin, nhiệt độ, trạng thái sạc                                        |
| `/trangthai`         | Kiểm tra tổng hợp                                                    |
| `/help`              | Danh sách lệnh                                                       |

Lệnh chạy lâu (`/clip`, `/nghe`) gửi "đang xử lý…" trước, lỗi thì sửa lại chính tin nhắn đó.

---

## 8. Lịch tự động và giới hạn bảo vệ vẹt

Lịch mặc định (Asia/Saigon), chỉnh trong tab **Cài đặt** trên web:

| Giờ   | Việc                               |
| ----- | ---------------------------------- |
| 06:30 | Bật đèn, phát nhạc nền nhẹ         |
| 11:00 | Tắt nhạc, tắt màn hình — nghỉ trưa |
| 14:00 | Bật lại nhạc nền                   |
| 19:00 | Tắt hết, nhắc phủ lồng             |
| 20:00 | Ghép và gửi timelapse trong ngày   |
| 23:00 | Dọn file cũ, báo cáo dung lượng    |

**Guardrails hardcode trong `server/src/schedule/guardrails.ts` — không chỉnh được qua UI/API/.env:**

- Media tự động **≤ 4 giờ/ngày**, **mỗi buổi (sáng 06:30, chiều 14:00) ≤ 2 giờ** để buổi sáng không ăn hết ngân sách, và **≤ 60 phút liên tục** (cần nghỉ ≥ 10 phút mới tính lại). Nhạc nền chạy theo phiên (mặc định 45 phút bật / 15 phút nghỉ) trong giới hạn này.

**Công tắc nhạc nền:** nút "Nhạc nền" ở tab Trực tiếp (web, iOS), công tắc trong Cài đặt, hoặc `/nhacnen on|off`. Tắt = dừng ngay và lịch không tự phát nữa; bật lại trong giờ nhạc nền thì phát tiếp luôn (vẫn tính chung 2 giờ của buổi đó). Chưa chọn âm thanh thì server tự lấy âm thanh đầu tiên thuộc loại **Nhạc nền** trong thư viện; thư viện chưa có thì Cài đặt sẽ hiện nhắc.

- **Lịch tự động chỉ phát âm thanh**, không bao giờ phát video (cockatiel dễ coi con trong màn hình là bạn tình → hành vi hormone, stress). Phát video bằng tay được phép sau **một lần cảnh báo**.
- **Không bật màn hình 19:00–06:00**: chim cần 10–12 giờ tối liên tục; ánh sáng đêm phá giấc ngủ và có thể kích hoạt đẻ trứng ở con mái.
- **Push‑to‑talk không bị giới hạn** — đó là tương tác thật của bạn.

---

### 8.1 Phát âm thanh đúng giờ

Cài đặt → Lịch hằng ngày → **"+ Thêm giờ phát âm thanh"**: chọn giờ, âm thanh và số phút. Dòng này thay nhạc nền đang phát và vẫn chịu đủ các giới hạn ở trên (tính vào 4 giờ/ngày, mỗi dòng tối đa 2 giờ, tắt khi công tắc nhạc nền tắt).

### 8.2 Lớp học nói

Cài đặt → **Lớp học nói**:

1. Ghi câu mẫu bằng giọng bạn ngay trên web (vd "hello"). File được lưu loại **Giọng nói**.
2. Đặt giờ học (chỉ 06:00–19:00), mỗi buổi 1–20 phút. Mặc định 07:00, 12:00, 17:30, mỗi buổi 5 phút.
3. Mỗi buổi: phát câu mẫu → nghỉ `gapSec` giây và **nghe vẹt đáp**. Lần nào vẹt kêu đủ to (≥ 0,6 giây trên ngưỡng tiếng gọi) trong lúc nghỉ được lưu thành clip, nghe lại ở tab **Lịch sử → Học nói**.
4. Bạn nói với vẹt (push-to-talk) thì buổi học tự dừng. Phát câu mẫu tính vào ngân sách 4 giờ/ngày; nhạc nền tạm dừng trong buổi học và tự phát tiếp sau đó.

Mẹo: dạy một câu ngắn mỗi lần; con trống học nói tốt hơn con mái nhiều; tối về nói đúng câu đó mỗi khi bước vào nhà và thưởng đồ ăn khi vẹt nói theo.

### 8.3 Tự đáp lại tiếng gọi

Cài đặt → Phát hiện tiếng gọi bạn → **"Tự huýt sáo đáp lại"** (mặc định tắt): nếu sau N phút (mặc định 2) bạn chưa nói hay phát gì, server phát tiếng huýt sáo, tối đa 1 lần mỗi 30 phút. Không đáp mọi lần, để vẹt không học rằng cứ kêu là có người.

### 8.4 Báo cáo ngày

20:00 (cùng timelapse) server gửi báo cáo: số lần gọi bạn theo giờ, thời gian kêu/hót, biểu đồ 6h–20h, kết quả học nói, media tự động đã dùng. Xem bất cứ lúc nào ở tab **Lịch sử** hoặc `/baocao` trên Telegram.

## 9. Phát triển & test

```bash
nvm use 24 && npm install
npm test                     # vitest server (56 test) + web
npm run lint && npm run format:check
cd ios && xcodegen generate && xcodebuild test -scheme BirdMonitor \
  -destination 'platform=iOS Simulator,name=iPhone 16' CODE_SIGNING_ALLOWED=NO   # 16 XCTest
```

Chạy toàn bộ hệ thống **không cần điện thoại** với IP Webcam giả:

```bash
npx tsx scripts/fake-ipwebcam.ts 18080     # MJPEG testsrc + audio có "tiếng gọi" giả, nhận /audioin.wav
# .env: ANDROID_HOST=127.0.0.1, IPWEBCAM_PORT=18080, TALKBACK_SINK=audioin
npm run dev                                 # server
npm run dev:web                             # web dev server, proxy /api và /ws
```

iOS simulator tự đăng nhập (chỉ bản Debug): `SIMCTL_CHILD_BIRDMONITOR_SERVER=http://127.0.0.1:8787 SIMCTL_CHILD_BIRDMONITOR_TOKEN=... xcrun simctl launch <sim> <bundle-id>`.

---

## 10. Troubleshooting

| Triệu chứng                                 | Cách xử lý                                                                                                                                                                                                                                                                          |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Mất ADB** (banner vàng "Mất kết nối ADB") | Kiểm tra Tailscale trên điện thoại còn bật (`tailscale status` trên VPS). Điện thoại khởi động lại thì `adb tcpip` mất → cắm USB và chạy lại `npm run setup-device`. Lỗi `unauthorized` → bấm _Allow_ trên điện thoại.                                                              |
| **Stream chết / camera lỗi**                | Watchdog tự restart IP Webcam sau 3 lần probe lỗi; vẫn lỗi thì có banner đỏ + push + Telegram. Mở IP Webcam trên máy, bấm _Start server_. Kiểm tra _Run in background_ và miễn tối ưu pin (ROM Xiaomi/Oppo/Samsung còn có "Tự khởi chạy"/"Ứng dụng ngủ" riêng — tắt cho IP Webcam). |
| **Mic web không hoạt động**                 | Phải mở qua `https://`. Safari: Cài đặt → Safari → Micro → Cho phép. Đã từ chối một lần thì reset quyền trang.                                                                                                                                                                      |
| **Nói nhưng điện thoại không phát**         | Xem tab Nhật ký. Sink `adb` cần một trình phát mặc định cho `audio/mpeg`: cài VLC và đặt `ANDROID_AUDIO_PLAYER_COMPONENT`. Thử `npm run doctor -- --probe-audioin`; nếu OK có thể chuyển `TALKBACK_SINK=audioin` (độ trễ thấp hơn).                                                 |
| **Push không tới**                          | `.env` đủ 4 biến `APNS_*`, file `.p8` đọc được; Cài đặt → "Gửi thông báo thử". Build từ Xcode dùng sandbox, TestFlight dùng production (server tự chọn theo thiết bị). Token sai topic → kiểm tra `APNS_BUNDLE_ID`.                                                                 |
| **Máy nóng**                                | > 40°C hạ xuống 640×480, > 45°C tạm dừng camera 10 phút. Tháo ốp, tránh nắng, hạ `VIDEO_RESOLUTION`, cân nhắc sạc ngắt quãng (`SMART_CHARGING_ENABLED`, cần ổ cắm Tapo thứ hai).                                                                                                    |
| **Wi‑Fi rớt**                               | Đặt DHCP reservation; Android < 11 kiểm tra `wifi_sleep_policy=2`; tắt "Wi‑Fi thông minh / chuyển sang dữ liệu di động". Tailscale Always-on VPN tự nối lại.                                                                                                                        |
| **Đĩa đầy**                                 | `DATA_MAX_GB` là trần cứng cho media, cron 23:00 dọn file cũ và báo cáo qua Telegram.                                                                                                                                                                                               |
| **Lỗi 401 liên tục / bị khoá IP**           | Token sai 20 lần / 15 phút → khoá 15 phút. Kiểm tra token rồi đợi.                                                                                                                                                                                                                  |

---

## 11. Quyết định kỹ thuật & giới hạn đã biết

- **IP Webcam CÓ endpoint nhận audio không chính thức `POST /audioin.wav`** (dùng cho two-way audio của tinyCam; xác nhận qua issue frigate#9310 và forum Ben Software). Định dạng chưa được tài liệu hoá nên mặc định vẫn là phương án A theo spec (`TALKBACK_SINK=adb`: transcode mp3 → `adb push` → phát bằng intent). `TALKBACK_SINK=audioin` đã được cài đặt sẵn và đã chạy với IP Webcam giả; cần kiểm chứng trên máy thật bằng `doctor --probe-audioin`. Interface `PlaybackSink` để sẵn cho phương án B (stream gần realtime).
- **Endpoint IP Webcam** được đối chiếu với thư viện chính thức của Home Assistant (`pydroid-ipcam`): `/status.json?show_avail=1`, `/settings/<key>?set=`, `/shot.jpg`, `/video`, `/audio.wav`, RTSP `h264_aac.sdp`.
- **RMS âm thanh** tính trong Node từ chính luồng audio dùng chung (tương đương `astats` RMS_level), thay vì mở thêm một kết nối ffmpeg tới điện thoại — đúng nguyên tắc một upstream.
- **Motion ban đêm**: so sánh khung 64×48 xám (giải mã bằng ffmpeg), trừ dịch chuyển độ sáng toàn cục bằng trung vị. Nếu ban đêm quá tối/nhiễu: bật đèn ngủ mức thấp nhất, hoặc chỉ dựa vào âm thanh (tăng `motionThreshold`).
- **APNs** viết trực tiếp bằng `node:http2` + JWT ES256 (`node:crypto`), không phụ thuộc thư viện bên thứ ba.
- **Tapo** dùng `tp-link-tapo-connect` (KLAP). Lưu ý: khi server ở VPS, ổ cắm trong LAN nhà **không** truy cập được trực tiếp (ổ cắm không chạy Tailscale) — cần một thiết bị ở nhà làm subnet router Tailscale, hoặc chạy server trong LAN.
- **Kiến trúc VPS** thay cho "server Ubuntu trong LAN" của spec ban đầu: điện thoại nối VPS qua Tailscale; ghi liên tục 24h tắt mặc định vì đĩa VPS nhỏ. Đã cân nhắc thêm một "home agent" trong LAN (sửa được đèn Tapo và việc mất ADB khi reboot) nhưng chọn giữ tối giản: **không dùng đèn Tapo**, và dùng `TALKBACK_SINK=adb`: trên Galaxy A7 2017 + IP Webcam 1.19, `/audioin.wav` nhận file (HTTP 200) nhưng **không phát ra loa**. Cách adb mở trình phát nhạc; phải bật **Run in background** trong IP Webcam, nếu không camera sẽ tắt mỗi khi trình phát lên màn hình.
- **Chụp ảnh** dùng khung mới nhất của luồng video nếu đang có người xem, chỉ gọi `/shot.jpg` khi không ai xem (bớt kết nối tới điện thoại). Nhiệt độ pin đọc mỗi 60 giây.
