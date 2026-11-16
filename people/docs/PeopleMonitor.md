# PeopleMonitor: Kiến trúc kỹ thuật

*Giám sát người và xe ra vào toà nhà từ camera Dahua*

Phiên bản tài liệu: 03/10/2026 (chuyển sang máy Windows 24/7) · Mã nguồn: `github.com/dinhviettuan1980/PeopleMonitor` (nhánh `main`)

Tài liệu này dành cho người vận hành và phát triển. Hướng dẫn dùng giao diện từng bước nằm ở tài liệu riêng: **[Hướng dẫn sử dụng](HuongDanSuDung.md)**.

---

## Mục lục

1. [Tổng quan](#1-tổng-quan)
2. [Kiến trúc tổng thể](#2-kiến-trúc-tổng-thể)
3. [Phần cứng, camera và mạng](#3-phần-cứng-camera-và-mạng)
4. [Giao diện web](#4-giao-diện-web)
5. [Thông báo Telegram](#5-thông-báo-telegram)
6. [Kỹ thuật: đường xử lý hình ảnh](#6-kỹ-thuật-đường-xử-lý-hình-ảnh)
7. [Kỹ thuật: các thuật toán nghiệp vụ](#7-kỹ-thuật-các-thuật-toán-nghiệp-vụ)
8. [Dữ liệu và lưu trữ](#8-dữ-liệu-và-lưu-trữ)
9. [Cài đặt, vận hành, xử lý sự cố](#9-cài-đặt-vận-hành-xử-lý-sự-cố)
10. [Cấu hình](#10-cấu-hình)
11. [Bảo mật và quyền riêng tư](#11-bảo-mật-và-quyền-riêng-tư)
12. [Hiệu năng](#12-hiệu-năng)
13. [Giới hạn đã biết](#13-giới-hạn-đã-biết)
14. [Lộ trình](#14-lộ-trình)
15. [Phụ lục](#15-phụ-lục)

---

## 1. Tổng quan

### 1.1. Mục tiêu

PeopleMonitor tự động xem 3 camera của toà nhà, đầu ghi Dahua mà mọi người vẫn xem bằng app DMSS / iDMSS Lite, để:

- **Nhận diện từng người** đi qua: chụp ảnh mặt, tự gom ảnh của cùng một người vào một hồ sơ, cho phép đặt tên và thêm thông tin (căn hộ, SĐT, ghi chú).
- **Ghi lại mọi lượt ra/vào** kèm giờ, rồi tổng kết theo ngày, tuần, tháng, năm.
- **Biết xe máy nào là của ai** từ biển số và từ việc người đó đi xe vào hay ra.
- **Phát hiện người lạ**, tức là người lần đầu xuất hiện hoặc quay lại sau từ 10 ngày trở lên.
- **Phát hiện nghi vấn trộm xe**: người che mặt từ ngoài vào rồi dắt xe ra.
- **Gửi báo cáo kèm ảnh qua Telegram.**

### 1.2. Hiện trạng (02/10/2026)

| Hạng mục | Trạng thái |
|---|---|
| Kết nối camera qua internet (P2P Dahua) | Đang chạy |
| Chụp mặt, gom người, đặt tên, gộp, tách, huỷ | Đang chạy |
| Hướng ra/vào, nhật ký và thống kê | Đang chạy |
| Biển số, chủ xe | Đang chạy, độ chính xác đọc ký tự còn thấp |
| Người lạ | Đang chạy, đang trong 10 ngày học, có dữ liệu từ ~12/10/2026 |
| Nghi vấn trộm (khẩu trang, dáng người, xe máy) | Đang chạy, cần vài ngày để chỉnh ngưỡng |
| Telegram | Đang chạy (bot riêng của toà nhà) |
| Theo dõi khoá cửa | **Đang tắt**: góc camera không thấy chốt |
| Máy chạy | **Laptop Windows 11 (i5-1235U, 16 GB) chạy 24/7 dưới dạng dịch vụ** từ 03/10/2026 (mục 9.8). MacBook cũ đã tắt |
| Dashboard "Tổng quan" | Đang chạy (biểu đồ thói quen cần ≥ 3–7 ngày dữ liệu) |
| App iOS | Chưa làm, web đã dùng được trên điện thoại |

### 1.3. Thuật ngữ

| Thuật ngữ | Nghĩa |
|---|---|
| **Kênh** | Một camera trên đầu ghi (Kênh 1, 2, 3) |
| **Track** | Chuỗi phát hiện của cùng một khuôn mặt (hoặc dáng người) qua nhiều khung hình liên tiếp trên một kênh |
| **Event (lần thấy)** | Một track khuôn mặt đã lưu: một người đi qua trước một camera |
| **Lượt (visit)** | Các event của cùng một người cách nhau ≤ 3 phút, dù ở nhiều camera, được gộp làm một lượt |
| **Người lạ #N** | Hồ sơ tạo tự động cho khuôn mặt chưa khớp với ai |
| **Ảnh tham chiếu** | Tối đa 12 ảnh mặt đẹp nhất của một người, giữ vĩnh viễn để nhận diện |
| **Embedding / vector** | Dãy số đặc trưng của một khuôn mặt (128 chiều) hoặc dáng người (768 chiều), dùng để so độ giống |

---

## 2. Kiến trúc tổng thể

```
 ┌───────────────────────────── Toà nhà ─────────────────────────────┐
 │  Camera 1,2,3 ──> Đầu ghi Dahua DH-XVR1B04-I ──(internet)──┐       │
 └─────────────────────────────────────────────────────────────┼─────┘
                                                               │ P2P relay
                                                   Máy chủ Easy4IP (Dahua)
                                                               │
 ┌──────────────────────── Máy xử lý (Mac / Windows) ──────────┼──────┐
 │  dh-p2p (Rust) ── đường hầm ──> RTSP 127.0.0.1:1554  <──────┘      │
 │        │                                                           │
 │  capture.py  (3 luồng, mỗi luồng 1 camera)                         │
 │    ffmpeg giải mã → khuôn mặt (YuNet) → nhận diện (SFace)          │
 │                   → người & xe máy (YOLOX) → dáng người (ReID)     │
 │                   → biển số (fast-alpr) → khẩu trang/mũ            │
 │        │                                                           │
 │   people.db (SQLite) + thư mục ảnh (captures/, people/, plates/…)  │
 │        │                                                           │
 │  serve.py (web :8090, đăng nhập) + alerts (Telegram mỗi phút)      │
 │        │                                                           │
 │  ssh -R ── đường hầm ngược ─────────────────────────────┐          │
 └─────────────────────────────────────────────────────────┼──────────┘
                                                           │
 ┌──────────── VPS ─────────────┐                           │
 │ nginx + HTTPS                │ <── 127.0.0.1:8796 ───────┘
 │ people.tuandv.id.vn          │
 └──────────────▲───────────────┘
                │
       Điện thoại / máy tính (trình duyệt)          Telegram (bot của toà nhà)
```

**Nguyên tắc thiết kế:**

- **Mọi xử lý và dữ liệu nằm trên máy xử lý.** VPS chỉ chuyển tiếp trang web qua HTTPS, vì VPS chỉ có 2 CPU, 2 GB RAM và ổ cứng gần đầy.
- **Không cần ở cùng mạng với đầu ghi.** Máy xử lý kết nối đầu ghi qua P2P của Dahua bằng số SN, giống app DMSS, nên đặt ở mạng nào cũng được.
- **Mọi kết nối đều do máy xử lý chủ động mở ra ngoài:** tới máy chủ P2P của Dahua và tới VPS. Không phải mở port ở router toà nhà hay router nhà.
- **Một tiến trình giám sát (`supervisor.py`; trên macOS vẫn dùng được `run.sh`)** tự khởi động lại bất kỳ thành phần nào bị dừng.

### 2.1. Các tiến trình đang chạy

| Tiến trình | Vai trò | Do ai khởi động lại |
|---|---|---|
| `supervisor.py` (Windows: dịch vụ `PeopleMonitor` qua NSSM; macOS: `run.sh` kèm `caffeinate`) | Giám sát, kiểm tra sức khoẻ đường hầm mỗi ~2 phút, dọn dữ liệu mỗi giờ | Dịch vụ Windows (tự chạy khi bật máy) |
| `dh-p2p --relay` | Đường hầm P2P tới đầu ghi, mở RTSP ở `127.0.0.1:1554` | supervisor |
| `capture.py` | Đọc 3 camera, phân tích, lưu dữ liệu | supervisor |
| `serve.py` | Web + vòng lặp gửi Telegram | supervisor |
| `ssh -N -R …` | Đường hầm ngược lên VPS | supervisor |

---

## 3. Phần cứng, camera và mạng

### 3.1. Đầu ghi

| Thông số | Giá trị |
|---|---|
| Model | Dahua **DH-XVR1B04-I** (đầu ghi 4 kênh) |
| Firmware | 6.7.21 |
| Kết nối từ xa | P2P qua cloud Easy4IP (SN thiết bị) |
| Luồng chính (main stream) | **960×1080 (1080N)**, H.265, 25 fps, **2048 kbps** (đã nâng từ 512 ngày 02/10/2026) |
| Luồng phụ | 352×288 |
| Độ phân giải tối đa | 1080N (đầu ghi không hỗ trợ 1080P) |

Ảnh 1080N có chiều ngang chỉ bằng một nửa Full HD. Phần mềm kéo giãn về 1920×1080 (thuật toán Lanczos) trước khi phân tích. Bitrate gốc 512 kbps là nguyên nhân chính khiến ảnh mặt bị nhoè. Sau khi tăng lên 2048 kbps, ảnh nét hơn rõ rệt, đổi lại ổ cứng đầu ghi chỉ lưu được khoảng 1/4 số ngày video so với trước.

Cập nhật 05/10/2026: khuyến nghị nâng tiếp lên **4096 kbps (CBR)** trên đầu ghi (cấu hình trên đầu ghi, không nằm trong mã nguồn). Phía phần mềm: `DETECT_FPS` mặc định tăng từ 5 lên 10, và `quality()` trong `capture.py` chọn ảnh mặt theo độ nét (đo ở kích thước cố định) cùng độ thẳng mặt (yaw, pitch, roll).

### 3.2. Camera và hướng ra/vào

| Kênh | Vị trí | Nhìn thấy | Người **đi về phía camera** (thấy mặt) nghĩa là |
|---|---|---|---|
| **Kênh 1** | Trong nhà | Bãi xe trong nhà, nhìn về cửa phía trong (biển "Ra vào đóng cửa") | **RA**: từ trong nhà đi ra cửa |
| **Kênh 2** | Ngoài sân / ngõ | Nhìn dọc ngõ, cổng ở phía xa | **VÀO**: từ ngõ đi về nhà |
| **Kênh 3** | Trong nhà | Nhìn ra cửa sắt lớn (cửa chính, có khoá vân tay) | **VÀO**: vừa qua cửa đi vào |
| Kênh 4 | Không dùng | | |

Cài đặt này chỉnh được trong trang **Cài đặt**. Khi đổi, toàn bộ lượt cũ được tính lại. Người đi **ra xa** camera được tính theo hướng ngược lại.

### 3.3. Kết nối P2P tới đầu ghi

Đầu ghi tự đăng ký với cloud Easy4IP của Dahua bằng SN. Công cụ **dh-p2p** (Rust, fork từ dự án mã nguồn mở `khoanguyen-3fc/dh-p2p`, giấy phép MIT) thực hiện lại giao thức P2P của Dahua để mở một đường hầm TCP. Nhờ đó các chương trình khác dùng RTSP chuẩn ở `rtsp://…@127.0.0.1:1554/cam/realmonitor?channel=N&subtype=0`.

Mạng ở toà nhà thuộc loại NAT khó, không đục lỗ được, nên phải dùng **chế độ relay** (đi qua máy chủ trung chuyển của Dahua). Bản dh-p2p gốc không chạy được với đầu ghi này vì 2 lý do, và đã được sửa:

1. **Xác thực khi mở kênh** (`src/auth.rs`): đầu ghi trả 403 "DevPwd_InvalidSalt" nếu thiếu xác thực.
   - Bản sửa đọc *salt* của thiết bị (giải mã AES-OFB trường `Info` trả về từ `/info/device`).
   - Khoá được tính bằng `MD5("user:Login to <salt>:pass")`, viết HOA.
   - Địa chỉ được mã hoá bằng AES-256-OFB, khoá dẫn xuất bằng PBKDF2-SHA256 (20.000 vòng, salt là nonce).
   - Chữ ký là HMAC-SHA256 trên `nonce + thời gian + nội dung`.
2. **Truyền tin cậy trên UDP** (`src/ptcp.rs`): relay làm rơi gói UDP, và bản gốc không gửi lại.
   - **Gửi lại** các gói chưa được xác nhận sau 400 ms.
   - **Nhận theo thứ tự**: bỏ gói trùng, giữ gói đến sớm đến khi lấp đủ chỗ trống.
   - Bộ đếm byte nhận chỉ tăng theo dữ liệu đúng thứ tự, nên báo nhận cho đầu ghi luôn đúng.

Đã kiểm tra: 3 luồng chính chạy đồng thời, mỗi luồng đủ 25 fps.

### 3.4. Truy cập web từ xa

- Domain **people.tuandv.id.vn** trỏ tới VPS. nginx trên VPS lo HTTPS (Let's Encrypt) và chuyển tiếp mọi request vào `127.0.0.1:8796` của chính VPS.
- Cổng đó là đầu bên VPS của đường hầm **SSH ngược** do máy xử lý mở (`ssh -N -R 127.0.0.1:8796:127.0.0.1:8090`). Cổng chỉ mở trên loopback của VPS, nên từ internet không truy cập trực tiếp được.
- Khi máy xử lý đổi mạng, đường hầm rớt và supervisor tự nối lại. Trước khi nối, nó tắt các phiên đường hầm cũ trên VPS (`pkill -u $(id -un) -f "^sshd: $(id -un)$"`), vì phiên chết vẫn giữ cổng 8796 làm web báo 504 (`fuser` không thấy socket của phiên đó).
- Khi máy xử lý tắt hoặc ngủ, trang web báo lỗi 502 cho đến khi máy chạy lại.

---

## 4. Giao diện web

Truy cập: `https://people.tuandv.id.vn` (hoặc `http://localhost:8090` trên máy xử lý). Cần đăng nhập; phiên giữ trong 30 ngày. Sau khi đăng nhập, trang đầu tiên là **Tổng quan**. Cách dùng từng trang: xem **Hướng dẫn sử dụng**.

![Trang Tổng quan (ảnh bôi đen, dữ liệu giả)](img/dashboard-top.png)

Toàn bộ HTML do server dựng (`web.py`, `dashboard_page.py`): không có framework phía trình duyệt, không có build step. JavaScript chỉ dùng cho popup ảnh, thanh thao tác gộp/huỷ và các biểu đồ SVG.

| Đường dẫn | Trang | Hàm dựng | Thao tác (POST) |
|---|---|---|---|
| `/dashboard` | Tổng quan | `dashboard_page.page` + `dashboard.build` | |
| `/` | Hôm nay | `web.page_today` | |
| `/people` | Người (tab `show=all/unnamed/named/similar/new/watch`) | `web.page_people` | `/people/merge`, `/people/discard`, `/people/discard_all` |
| `/person/<id>` | Chi tiết người | `web.page_person` | `/person/<id>/save`, `/person/<id>/merge`, `/person/<id>/delete`, `/event/<id>/split`, `/event/<id>/delete`, `/faces/delete` |
| `/strangers` | Người lạ | `web.page_strangers` | `/stranger/<event>/ack` |
| `/suspects` | Nghi vấn (trộm xe) | `web.page_suspects` | |
| `/casing` | Nghi trộm (lảng vảng) | `web.page_casing` | |
| `/stats` | Thống kê (`period=day/week/month/year`, `date=`) | `web.page_stats` | |
| `/vehicles` | Xe | `web.page_vehicles` | `/vehicle/owner`, `/plate/<id>`, `/plate/<id>/delete` |
| `/door` | Cửa (khoá) | `web.page_door` | `/lock/<id>/label`, `/lock/roi`, `/lock/alerts`, `/lock/enabled`, `/lock/test` |
| `/settings` | Cài đặt | `web.page_settings` | `/settings` |
| `/img/<root>/<path>` | Ảnh (`captures`, `people`, `plates`, `bodies`, `lock`) | `serve.serve_image` | |
| `/login`, `/logout` | Đăng nhập | `serve.LOGIN_PAGE` | `/login` |

**Popup ảnh** (`web.LIGHTBOX_JS`, dùng chung mọi trang): bắt sự kiện click ở pha capture trên mọi `main img`, nên ảnh nằm trong link vẫn mở popup thay vì chuyển trang. Hỗ trợ zoom (nút, lăn chuột, nháy đúp, chụm 2 ngón), kéo để di chuyển (pointer events), chuyển ảnh trước/sau, và hiện lại nút của ảnh gốc ngay trong popup (ô tick chọn ảnh, nút gắn nhãn ổ khoá).

**Thanh thao tác gộp/huỷ** (`web.PEOPLE_JS`): các ô tick thuộc form `bulk`. Khi chọn ≥ 2 người đã có tên, một `<dialog>` hỏi giữ tên ai rồi gửi kèm trường `target`.

## 5. Thông báo Telegram

Bot riêng của toà nhà gửi vào chat của chủ hệ thống. Token và chat ID nằm trong `.env`.

| Loại | Khi nào gửi | Nội dung |
|---|---|---|
| 🆕 **Người lạ** | Mỗi lần xuất hiện lạ (mục 7.7) | Tên hoặc "Người lạ #N", lý do, giờ, hướng, camera, link; ảnh mặt và toàn cảnh |
| 🚨 **Nghi vấn trộm xe** | Mỗi chuỗi nghi vấn **có đọc được xe dắt ra** (mục 7.8) | Điểm, giờ vào → ra, dấu hiệu, biển số và chủ xe, camera, link; ảnh dáng người, mặt, toàn cảnh, biển số |
| 👀 **Nghi trộm** | Mỗi lần hiện diện mức Trung bình trở lên (mục 7.10), sau khi người đó đi khỏi 5 phút | Mức, điểm, khoảng thời gian, dấu hiệu, camera, link; ảnh dáng người |
| ⚠️ / ✅ **Khoá cửa** (đang tắt) | Khép chưa khoá ≥ 5 phút, nhắc mỗi 30 phút; khi khoá lại | Thời gian, người có thể đã quên khoá, ảnh |

Cơ chế gửi (`alerts.py`, chạy nền trong `serve.py`, mỗi 60 giây):

- Mỗi lượt chỉ gửi **một lần** (bảng `alerts_sent`).
- Chờ lượt **kết thúc 3 phút** mới gửi để có đủ ảnh. Không gửi lượt cũ hơn 6 giờ (ví dụ sau khi máy tắt lâu).
- **Lần chạy đầu tiên** đánh dấu mọi mục đang có là đã gửi mà không gửi, để không dội tin. Việc này được ghi nhớ bằng cờ `alerts_initialized`.
- Gửi lỗi thì thử lại ở vòng sau.

Ví dụ:

```
🚨 NGHI VẤN TRỘM XE (10 điểm) — Người lạ #33
Vào 19:00 → Ra 19:04 02/10
Dấu hiệu: đeo khẩu trang, vào rồi ra trong 4 phút, dắt xe ra, xe của người khác, người lạ / hiếm khi thấy
Xe: 29-L5 435.41 (chủ: Huy (701))
Kênh 1, Kênh 3
Xem: https://people.tuandv.id.vn/suspects
```

---

## 6. Kỹ thuật: đường xử lý hình ảnh

### 6.1. Đọc video (`capture.py`)

- Mỗi kênh một luồng (thread), mỗi luồng chạy một tiến trình **ffmpeg**:
  `-rtsp_transport tcp -i rtsp://… -vf fps=5,scale=1920:1080:flags=lanczos -f rawvideo -pix_fmt bgr24 pipe:1`
  - ffmpeg giải mã H.265, **giảm còn 5 khung/giây** (`DETECT_FPS`), và kéo giãn 960×1080 thành 1920×1080.
  - Bản OpenCV cài từ pip không có FFmpeg nên không dùng `cv2.VideoCapture`.
- Luồng rớt thì đợi 5 giây rồi mở lại.
- **Chặn theo chuyển động**: khung được thu nhỏ còn 192×108, chuyển xám, làm mờ, rồi so với khung trước; > 30 điểm ảnh thay đổi mạnh thì coi là có chuyển động. Không có chuyển động và không có khuôn mặt đang theo dõi thì bỏ qua khung. Đây là lý do CPU lúc vắng người chỉ ~2–5%.

### 6.2. Khuôn mặt

| Bước | Chi tiết |
|---|---|
| Phát hiện | **YuNet** (OpenCV Zoo) trên khung 1920×1080, ngưỡng 0,75; bỏ mặt rộng < 36 px (`MIN_FACE`). Trả về khung mặt, 5 điểm mốc (2 mắt, mũi, 2 khoé miệng) và điểm tin cậy |
| Theo dõi | Ghép với track cũ theo IoU ≥ 0,1 (cặp tốt nhất trước), nếu không được thì track **chưa dùng** gần nhất theo khoảng cách tâm < 2,5 lần bề rộng mặt. **Mỗi track nhận tối đa một mặt mỗi khung** (sửa 03/10/2026: trước đó hai người đi sát nhau bị dồn vào cùng một track, trộn mặt vào ảnh tham chiếu và tách ra lượt trùng). Track kết thúc khi 2 giây không thấy |
| Chọn ảnh | Điểm chất lượng = tin cậy × (0,5 + độ nét Laplacian) × (0,3 + độ nhìn thẳng) × kích thước. Giữ **3 ảnh tốt nhất** mỗi track |
| Lọc nhiễu | Chỉ lưu track có ≥ 2 lần phát hiện **và** điểm tin cậy cao nhất ≥ **0,88** (`TRACK_MIN_SCORE`). Áo hoặc tay bị nhận nhầm là mặt thường chỉ được ~0,8 |
| Hướng đi | Mặt to dần (trung bình 1/3 cuối so với 1/3 đầu ≥ 0,85) thì là đi **về phía** camera; nhỏ dần thì đi **ra xa** |
| Vector | **SFace** (OpenCV Zoo): căn chỉnh mặt theo 5 điểm mốc, tạo vector 128 chiều |
| Khẩu trang / mũ | `coverage.py` (mục 6.5) |
| Lưu | Ảnh mặt (có lề 40%), ảnh toàn cảnh 960×540 có khung xanh, ghi `index.jsonl`, gọi `identity.ingest()` |

### 6.3. Dáng người và xe máy (`bodies.py`)

| Bước | Chi tiết |
|---|---|
| Phát hiện | **YOLOX-tiny** (Apache-2.0, COCO), đầu vào 416×416 letterbox, ~55 ms/khung trên CPU. Lấy **người** (ngưỡng 0,55) và **xe máy** (0,45), NMS 0,45. Một model dùng chung cho 3 kênh (có khoá luồng) |
| Theo dõi | Ghép theo IoU ≥ 0,25; kết thúc sau 2,5 giây không thấy (dài hơn track mặt để kịp nối) hoặc sau 10 phút |
| Lọc nhiễu | Bỏ track < 3 lần phát hiện, và track **di chuyển < 40 px**: vật đứng yên bị nhận nhầm là người |
| Hướng đi | Chiều cao khung tăng > 12% thì đi về phía camera, giảm > 11% thì đi ra xa. Nếu chiều cao không đổi thì xét chân dịch xuống hay lên > 40 px |
| Xe đi cùng | Xe máy chồng lên vùng thân dưới của người. Nếu xe đó **di chuyển ≥ 60 px** trong track thì đánh dấu `with_bike` (người dắt hoặc chạy xe đó) |
| Dáng người | **YouTu ReID** (Apache-2.0), 3 ảnh cắt đẹp nhất, mỗi ảnh ra vector 768 chiều, lấy trung bình rồi chuẩn hoá |
| Nối với khuôn mặt | Ở mỗi khung, mặt nằm trong 45% phía trên của khung người thì track mặt được gán vào track người đó. Khi lượt khuôn mặt được lưu, bản ghi dáng người nhận `face_event` |

Chỉ chạy khi có chuyển động. Track dáng người đứng yên không giữ cho máy phân tích liên tục, vì nếu có thì một vật đứng yên bị nhận nhầm sẽ làm CPU lên hơn 300%.

### 6.4. Biển số (`plates.py`)

| Bước | Chi tiết |
|---|---|
| Vùng tìm | Quanh và dưới khuôn mặt: rộng ±5 lần bề rộng mặt, từ trên mặt 1 lần đến dưới 14 lần chiều cao mặt. Chạy trên vùng cắt vì cả khung 1920 bị thu về 384 px, biển số sẽ mất chi tiết |
| Phát hiện + đọc | **fast-alpr**: YOLOv9-t (`yolo-v9-t-384-license-plate-end2end`) và OCR `cct-xs-v1-global-model`. Bỏ phát hiện có tin cậy < 0,6. Chạy ở một luồng riêng, không làm chậm việc chụp |
| Chuẩn hoá biển VN | Bỏ ký tự lạ; vị trí 1–2 phải là số (O→0, I/L/T→1, Z→2, S→5, B→8, G→6, A→4…); vị trí 3 phải là chữ (0→D, 1→T, 2→Z, 4→A, 5→S, 6→G, 8→B); từ vị trí 5 trở đi là số. Hợp lệ khi khớp `^\d{2}[A-Z][A-Z0-9]?\d{4,5}$`. Hiển thị dạng `29-L5 435.41` |
| Bỏ phiếu | Gom các lần đọc theo vị trí (cùng một biển vật lý), cộng tin cậy cho từng chuỗi, chọn chuỗi nhiều điểm nhất |
| Xe đỗ | Cùng vị trí (±40 px) trên cùng kênh đã đi kèm **≥ 2 người khác** trong 12 giờ qua thì là xe đỗ, không gán cho ai |
| Lưu | Ảnh cắt biển số giữ vĩnh viễn trong `plates/` |

### 6.5. Khẩu trang và mũ (`coverage.py`)

Dùng 5 điểm mốc YuNet để đặt 3 vùng trên mặt, rồi đo **tỉ lệ da** trong mỗi vùng (YCrCb: Cr 133–178, Cb 75–130):

| Vùng | Vị trí | Bình thường | Có che |
|---|---|---|---|
| Mắt (đối chứng) | Dải ngang qua 2 mắt | Có da | Vẫn có da (khẩu trang và mũ đều để hở mắt) |
| Miệng | Từ dưới mũi đến dưới miệng | Có da | **Khẩu trang**: tỉ lệ da < 12% |
| Trán | Từ đỉnh khung mặt đến trên mắt | Có da | **Mũ**: tỉ lệ da < 10% |

- Vùng mắt có < 30% da, hoặc ảnh **không có màu** (độ bão hoà trung bình < 18, ví dụ camera hồng ngoại), thì trả về "không biết".
- Ban đêm toà nhà luôn bật đèn nên camera thường vẫn quay màu.
- Thử trên 60 ảnh mặt thật: đánh dấu đúng 3 trường hợp (khẩu trang đen, mũ lưỡi trai, mũ và khẩu trang), không báo nhầm ảnh bình thường nào.

### 6.6. Theo dõi khoá (`lockwatch.py`, đang tắt)

- Mỗi `LOCK_INTERVAL` giây (120), cắt vùng `lock_roi` (mặc định `1300,200,300,220` trên khung 1920×1080 của kênh 3).
- Đặc trưng ảnh: ảnh xám cân bằng sáng (CLAHE) cộng độ lớn gradient Sobel, thu về 96×72, chuẩn hoá L2.
- Phân loại theo 3 ảnh mẫu giống nhất (vote có trọng số). Độ giống < 0,80 với mọi mẫu thì là "không rõ" và không kích hoạt gì.

---

## 7. Kỹ thuật: các thuật toán nghiệp vụ

### 7.1. Nhận diện và gom người (`identity.py`)

- So các vector mặt của lượt mới với **mọi ảnh tham chiếu** của mọi người (độ giống cosine, lấy cặp lớn nhất). Người giống nhất ≥ **0,47** (`MATCH_THRESHOLD`) thì gán vào người đó; không thì tạo **Người lạ #N**.
- Vì sao 0,47: ở độ phân giải này, cùng một người đạt 0,47–0,55, còn ở ngưỡng cũ 0,42 đã có một em bé bị gộp nhầm vào một người lớn. Hệ thống chấp nhận tách nhầm (gộp lại dễ) hơn là ghép nhầm (làm bẩn ảnh tham chiếu).
- **Ảnh tham chiếu**: mỗi lần thêm ảnh, giữ lại 12 ảnh chất lượng cao nhất còn tồn tại, copy vào `people/<id>/`. Ảnh rơi khỏi top 12 thì bị bỏ khỏi tham chiếu.
- **Gộp** (`merge`, `merge_many`): chuyển lượt, ảnh và biển số sang người đích; chép thông tin còn trống; tên khác nhau thì ghi vào ghi chú; tính lại ảnh tham chiếu.
- **Tách** (`split_event`): chuyển một lượt sang người mới.
- **Xoá ảnh** (`delete_faces`): xoá ảnh và vector, rồi tính lại ảnh tham chiếu.
- **Gợi ý giống nhau** (`similar_groups`): gom theo kiểu *complete linkage*, mọi cặp trong nhóm phải ≥ **0,38**, để tránh kiểu "A giống B, B giống C" làm cả danh sách dính thành một nhóm. Trang chi tiết dùng ngưỡng 0,30.

### 7.2. Lượt (visit)

Các event của cùng một người, sắp theo thời gian, **cách nhau ≤ 3 phút** thì gộp thành một lượt, dù ở nhiều camera. Hướng của lượt là hướng xuất hiện nhiều nhất trong các event của lượt đó.

### 7.3. Hướng ra/vào

`direction = cài đặt kênh nếu người đi về phía camera, ngược lại nếu người đi ra xa`. Kênh chưa cài đặt thì là "Không rõ". Đổi cài đặt sẽ tính lại toàn bộ (`recompute_directions`).

### 7.4. Thống kê

Tính trực tiếp từ bảng `events` khi mở trang (không có bảng tổng hợp), nên mọi thao tác gộp, tách, xoá đều phản ánh ngay. Khoảng thời gian: ngày, tuần ISO (thứ 2 đến chủ nhật), tháng, năm. "Giờ thường lệ" là trung vị giờ của các lượt cùng loại.

### 7.5. Nhãn cảnh báo

| Nhãn | Quy tắc |
|---|---|
| Mới | Event đầu tiên của người đó cách đây < 48 giờ |
| Đêm | Có event trong 7 ngày qua với giờ ≥ 23:00 hoặc < 05:00 |
| Quanh quẩn | Có lượt trong 7 ngày qua dài ≥ 5 phút hoặc có ≥ 4 event |
| Lạ | Có lần xuất hiện lạ trong 7 ngày qua |

### 7.6. Chủ xe (`vehicles.py`)

Đứng cạnh một chiếc xe không có nghĩa là chủ, vì mọi người hay dắt xe người khác để lấy chỗ. Mỗi lần thấy người và biển số trong cùng một lượt (các lần đọc biển của cùng người cách nhau ≤ 3 phút) được phân loại:

| Loại | Điều kiện | Dùng để xác định chủ |
|---|---|---|
| **Chắc chắn** | Biển đi cùng người ở **sân (kênh 2) và trong nhà (kênh 1/3)**: chạy về rồi dắt vào, hoặc dắt ra rồi đi | 3 điểm |
| **Có thể** | Chỉ ở **sân** | 1 điểm |
| **Chỉ dắt** | Chỉ **trong nhà** | Không tính |

Chủ xe là người có điểm cao nhất, với điều kiện có ≥ 1 lần chắc chắn hoặc ≥ 2 lần có thể. **Chỉ định tay** (bảng `vehicle_owner`) luôn được ưu tiên.

### 7.7. Người lạ (`strangers.py`)

Duyệt các lượt theo từng người:

- Lượt đầu tiên của người đó → "**lần đầu**", nhưng chỉ tính nếu xảy ra sau `ngày dữ liệu đầu tiên + N ngày` (giai đoạn học).
- Khoảng cách tới lượt trước ≥ N ngày → "**quay lại sau X ngày**".

Đánh dấu đã xem được lưu theo event đầu tiên của lượt (bảng `stranger_ack`).

### 7.8. Nghi vấn trộm xe (`theft.py`)

**Bình thường, không báo:**
- Đeo khẩu trang đi xe về rồi lên nhà (chỉ có lượt vào).
- Đeo khẩu trang từ trong nhà đi ra (chỉ có lượt ra).

**Mẫu 1: khẩu trang.** Event **vào** rồi event **ra** cách nhau từ **45 giây** đến **20 phút**, và:
- là **cùng một người**, có khẩu trang ở lượt vào hoặc lượt ra; **hoặc**
- máy đã tách thành **2 người** (khẩu trang làm nhận diện kém). Khi đó phải thoả tất cả: cả hai lượt đều đeo khẩu trang; cả hai người đều hiếm khi thấy (≤ 2 event); xe dắt ra không phải của người đi ra; vector mặt vẫn giống ≥ 0,25.

**Mẫu 2: không thấy mặt (dáng người).** Một người **đi vào, tiến về phía camera mà không có khuôn mặt nào được phát hiện** (mũ bảo hiểm kín, che kín). Từ 45 giây đến 20 phút sau khi track vào kết thúc, một người **cùng dáng và quần áo** (ReID ≥ 0,70) **đi ra kèm xe** (đọc được biển, hoặc có xe máy di chuyển cùng). Cư dân quen (> 2 event) đi ra bằng xe của chính mình thì bỏ qua. Lưu ý: đi ra mà không thấy mặt là bình thường, vì ở kênh 3 người đi ra quay lưng về camera.

**Điểm (để xếp mức độ):**

| Dấu hiệu | Điểm |
|---|---|
| Khẩu trang (mẫu 1) hoặc không thấy mặt (mẫu 2) | 2 |
| Dắt xe ra | +3 |
| Xe đó của người khác | +3 |
| Người lạ / hiếm khi thấy | +2 |
| Ban đêm (23:00–05:00) | +1 |
| Đội mũ | +1 |

Chuỗi **có xe** thì gửi Telegram. Chuỗi không đọc được xe chỉ hiện trên trang để xem lại.

Khoảng tối thiểu 45 giây (`MIN_GAP`) được thêm sau một lần báo nhầm thật: một cư dân xoay xe trong sân khiến track dáng người bị cắt thành một đoạn "vào" và một đoạn "ra" chỉ cách nhau 2 giây.

### 7.9. Ai có thể đã quên khoá cửa

Cửa đổi trạng thái trong khoảng giữa **lần quan sát tốt cuối cùng** (đã khoá hoặc đang mở) và **lần đầu thấy khép chưa khoá**. Lấy những người có event trong khoảng đó (cộng thêm 90 giây hai đầu), ưu tiên camera cửa chính và người đi qua gần thời điểm đổi trạng thái nhất. Tối đa 3 người.

---

### 7.10. Nghi trộm: lảng vảng ngoài cửa (`casing.py`)

Mục tiêu: phát hiện người "dò đường", tức là loanh quanh trước cửa mà không vào, nhất là vào giờ vắng.

1. Lấy các track dáng người trên **kênh ngoài sân** (`YARD_CHANNELS`, mặc định 2) có vector ReID.
2. **Ghép thành một lần hiện diện** theo thứ tự thời gian: track mới gắn vào nhóm có tâm vector giống nhất (cosine ≥ 0,55) mà lần thấy cuối cách < 10 phút; tâm nhóm là trung bình đã chuẩn hoá.
3. **Bỏ** nhóm có < 3 lần và < 5 phút (đi ngang bình thường).
4. **Bỏ** nhóm "vào nhà / từ trong ra": có track ở kênh trong nhà trong khoảng [đầu − 5 phút, cuối + 5 phút] giống tâm nhóm ≥ 0,55, hoặc một khuôn mặt của nhóm xuất hiện ở kênh trong nhà trong khoảng đó.
5. **Chấm điểm:**

| Dấu hiệu | Điểm |
|---|---|
| ≥ 3 lần hoặc ≥ 5 phút | +2 |
| ≥ 5 lần hoặc ≥ 10 phút | +3 (thay cho +2) |
| ≥ 2 lần đổi hướng (về phía camera ↔ ra xa) | +2 |
| Không vào nhà | +2 |
| Giờ vắng (setting `quiet_hours`, mặc định `12:00-14:00,23:00-05:00`) | +2 |
| Đeo khẩu trang hoặc không có khuôn mặt nào | +1 |
| Không phải cư dân đã đặt tên / là cư dân đã đặt tên | +1 / −3 |

Mức **Trung bình** ≥ 6, **Cao** ≥ 8. Chỉ liệt kê khi có **giờ vắng hoặc ≥ 2 lần đổi hướng**; bỏ nhóm ngắn hơn 3 phút (một lần đi ngang bị cắt thành nhiều đoạn do bị che). "Đã vào nhà" dùng ngưỡng ReID nhẹ hơn (0,45) vì camera trong nhà nhìn từ góc khác. Trang `/casing` (14 ngày). Telegram (`alerts.py`, loại `casing`) **chỉ gửi mức Cao**, khi người đó đã rời đi ≥ 5 phút.

Hiệu chỉnh 03/10/2026 sau đêm đầu chạy thật: 6 tin mức Trung bình và 4 tin nghi vấn "không thấy mặt" lúc 20:30–22:30 (giờ cư dân về đông) đều là báo nhầm, do đoạn track bị cắt, cư dân dắt xe trong sân, và ReID giữa hai camera chỉ ~0,6. Sau khi siết quy tắc, dữ liệu đêm đó còn 1 mục Trung bình (không gửi) và 0 nghi vấn; các tình huống giả lập vẫn được bắt. Mô phỏng: người lạ qua lại 6 lần trong 10 phút lúc 2h, đổi hướng 5 lần → Cao 11 điểm; cư dân có tên nói chuyện ở sân và người đi lại rồi vào nhà → không báo. Ngưỡng là ước lượng ban đầu, cần chỉnh theo dữ liệu thật.

### 7.11. Dashboard "Tổng quan" (`dashboard.py`)

Mọi số liệu được tính lại từ `events`, `bodies`, `plates` mỗi lần mở trang (~15 ms với dữ liệu hiện tại), không có bảng tổng hợp. Vì vậy mọi thao tác gộp, tách, xoá đều phản ánh ngay. Trang tự làm mới mỗi 2 phút khi xem hôm nay.

| Khối | Định nghĩa |
|---|---|
| Người / lượt vào / lượt ra | Theo lượt (visit) trong ngày được chọn |
| **Đang ở nhà (ước tính)** | Số người mà lượt có hướng gần nhất trong 48 giờ là "vào". Chỉ là ước tính, vì không bắt được mọi lượt (ví dụ người ra mà quay lưng và không có dáng người) |
| Người lạ / nghi vấn 24 giờ | `strangers.appearances`, `theft.evaluate` trong 24 giờ |
| Hệ thống | Dòng `stats` cuối trong `capture.log`; quá 3 phút không cập nhật thì đánh dấu đỏ. Telegram: có token và chat ID |
| Vào/ra theo giờ | Lượt theo giờ trong ngày; đường nét đứt = trung bình tổng lượt theo giờ của 7 ngày trước (chia cho số ngày có dữ liệu) |
| Bản đồ nhiệt | Số lượt theo thứ (T2–CN) × giờ, 28 ngày; độ đậm tỉ lệ với giá trị lớn nhất |
| Xu hướng 30 ngày | Cột chồng vào/ra/không rõ mỗi ngày; đường số người khác nhau mỗi ngày (hai biểu đồ riêng, không dùng hai trục) |
| **Dòng thời gian** | Với mỗi người có mặt trong ngày: chấm = từng lượt (màu theo hướng). Khoảng **vắng nhà** = từ một lượt "ra" đến lượt "vào" kế tiếp. Nếu lượt có hướng cuối cùng trước 0h là "ra" thì khoảng vắng bắt đầu từ 0h; nếu chưa vào lại thì kéo tới hiện tại (hoặc 24h) |
| **Lịch sinh hoạt** | 14 ngày: *giờ đi* = trung vị của lần "ra" đầu tiên mỗi ngày; *giờ về* = trung vị của lần "vào" cuối cùng mỗi ngày; dải 7 ô = các ngày có mặt |
| **Khác thói quen** | Chỉ xét người có ≥ 3 ngày dữ liệu trong 14 ngày. *Chưa về*: lượt cuối hôm nay là "ra", đã quá giờ về thường lệ 90 phút, và người đó có ≥ 3 ngày có lượt vào. *Giờ lạ*: có ≥ 5 lượt trước đó mà lượt hôm nay cách mọi lượt cũ > 90 phút (tính theo giờ trong ngày). *Vắng lâu*: có mặt ≥ 5/14 ngày mà ≥ 2 ngày nay không thấy |
| Ban đêm | Top 10 người có lượt 23:00–05:00 trong 7 ngày |
| Độ phủ nhận diện | 7 ngày: lượt của người đã đặt tên / lượt của người chưa đặt tên / lượt chỉ có dáng người (không có mặt) |
| Xe vào/ra theo giờ | Track dáng người `with_bike=1` theo hướng |
| Xe chưa rõ chủ / lâu không thấy | Biển đọc ≥ 2 lần mà `vehicles.owner` chưa xác định; biển có chủ mà lần thấy cuối > 7 ngày |

![Dòng thời gian vắng nhà và lịch sinh hoạt (ảnh bôi đen, dữ liệu giả)](img/dashboard-habits.png)

**Biểu đồ** (`dashboard_page.DASH_JS`): SVG vẽ bằng JavaScript thuần, đo lại bề rộng khi đổi kích thước cửa sổ. Thanh cột bo tròn 4 px ở đầu dữ liệu, có khe 1–2 px giữa các phần. Tooltip khi rê chuột hoặc chạm; chú giải luôn hiện khi có từ 2 chuỗi dữ liệu trở lên. Màu:

| Vai trò | Sáng | Tối |
|---|---|---|
| Vào | `#1baf7a` | `#199e70` |
| Ra | `#eb6834` | `#d95926` |
| Không rõ | `#a3a29c` | `#6b6a64` |
| Thang tuần tự (bản đồ nhiệt, đường) | `#2a78d6` | `#3987e5` |

Cặp vào/ra đã chạy qua bộ kiểm định màu (phân biệt được với người mù màu, ΔE 9,2 sáng / 9,4 tối). Ở chế độ sáng, màu xanh ngọc có độ tương phản 2,82:1 với nền trắng (dưới 3:1), nên mọi biểu đồ có tooltip và chú giải bằng chữ đi kèm.

## 8. Dữ liệu và lưu trữ

### 8.1. Thư mục

| Đường dẫn | Nội dung | Thời hạn |
|---|---|---|
| `people.db` (+ `-wal`, `-shm`) | Cơ sở dữ liệu SQLite (chế độ WAL, dùng chung cho tiến trình chụp và tiến trình web) | Vĩnh viễn |
| `captures/<ngày>/ch<N>/` | Ảnh mặt từng lượt + ảnh toàn cảnh | **7 ngày** |
| `captures/index.jsonl` | Bản ghi thô từng lượt (dự phòng) | 7 ngày |
| `people/<id>/` | Ảnh tham chiếu (≤ 12 / người) | Vĩnh viễn |
| `plates/` | Ảnh cắt biển số | Vĩnh viễn |
| `bodies/<ngày>/` | Ảnh dáng người | 7 ngày |
| `lock/<ngày>/`, `lock/scene.jpg` | Ảnh ổ khoá | 7 ngày, trừ ảnh mẫu đã gắn nhãn |
| `models/` | Các model ONNX (~200 MB) | |
| `*.log`, `*.out` | Log | |

`cleanup.py` chạy mỗi giờ: xoá thư mục ngày quá `RETENTION_DAYS`, rồi đặt `path` / `context` / `crop` thành NULL trong cơ sở dữ liệu. **Lịch sử, vector và ảnh tham chiếu được giữ lại**, nên thống kê và nhận diện vẫn hoạt động sau khi ảnh thô bị xoá.

### 8.2. Các bảng

| Bảng | Cột chính | Ghi chú |
|---|---|---|
| `people` | id, name, apartment, phone, note, created, last_seen | Hồ sơ người |
| `events` | id, person_id, channel, start, end, hits, approach, direction, context | Một track mặt đã lưu |
| `faces` | id, event_id, person_id, path, ref_path, w, score, quality, emb (128×float32), mask, hat | `ref_path` khác NULL nghĩa là ảnh tham chiếu |
| `plates` | id, event_id, person_id, channel, ts, text, raw, conf, cx, cy, parked, crop | Mỗi biển vật lý trong một lượt |
| `vehicle_owner` | text, person_id | Chủ xe chỉ định tay |
| `bodies` | id, channel, start, end, hits, approach, direction, with_bike, face_event, reid (768×float32), crop | Track dáng người |
| `stranger_ack` | event_id, ts | Người lạ đã xem |
| `alerts_sent` | kind, key, ts | Báo cáo Telegram đã gửi |
| `lock_obs` | id, ts, path, feat, pred, score, label | Ảnh ổ khoá và nhãn |
| `lock_incidents` | id, start, last_ok, alerted, ended, photo, suspects | Các lần quên khoá |
| `settings` | key, value | Cài đặt chỉnh từ giao diện |

Khoá ngoại có `ON DELETE CASCADE`: xoá người thì lượt, ảnh và biển số của họ cũng bị xoá.

---

## 9. Cài đặt, vận hành, xử lý sự cố

### 9.1. Yêu cầu

- Windows 10/11 (xem **mục 9.8**), macOS hoặc Linux. Python ≥ 3.11, `ffmpeg` + `ffprobe`, Rust (`rustup`), `ssh`. macOS dùng `run.sh` thì cần thêm `perl`.
- Python: `numpy`, `opencv-python`, `onnxruntime`, `fast-alpr`, `certifi` (`requirements.txt`).

### 9.2. Cài mới

```bash
git clone https://github.com/dinhviettuan1980/PeopleMonitor.git ~/building-cam && cd ~/building-cam
python3 -m venv venv && venv/bin/pip install -r requirements.txt
./download_models.sh                       # YuNet, SFace, YOLOX-tiny, person ReID
(cd dh-p2p && cargo build --release)
cp .env.example .env                       # điền SN, tài khoản đầu ghi, đăng nhập web, Telegram, VPS
```

Lấy SN và tài khoản đầu ghi trong app DMSS: ở thẻ thiết bị bấm `…`, chọn sửa thiết bị.

### 9.3. Chạy, dừng, xem log

```bash
cd ~/building-cam
nohup caffeinate -is ./run.sh > /dev/null 2>&1 &   # chạy tất cả (Mac không ngủ khi để yên)
./stop.sh                                          # dừng tất cả
tail -f capture.log                                # chụp, nhận diện, dáng người
tail -f serve.out                                  # web + Telegram
tail -f run.log                                    # các lần tự khởi động lại
```

Gập nắp laptop thì máy ngủ và mọi thứ dừng. Mở lại thì `run.sh` tự nối lại sau ~1–4 phút.

### 9.4. Đổi mạng (mang máy đi nơi khác)

Không cần làm gì. Đường hầm P2P và SSH ngược tự nối lại. Nếu sau 5 phút web vẫn không vào được:
`./stop.sh; sleep 2; nohup caffeinate -is ./run.sh > /dev/null 2>&1 &`

### 9.5. Cập nhật code

```bash
git pull && ./stop.sh; sleep 2; nohup caffeinate -is ./run.sh > /dev/null 2>&1 &
```

Chỉ sửa giao diện thì có thể khởi động lại riêng web: dừng tiến trình `serve.py`, `run.sh` sẽ tự chạy lại sau ≤ 15 giây.

### 9.6. Dựng lại tài liệu PDF

```bash
venv/bin/pip install markdown        # một lần
venv/bin/python docs/build_pdf.py    # dựng lại mọi docs/*.md thành PDF (dùng Chrome headless)
```

### 9.7. Xử lý sự cố

| Hiện tượng | Nguyên nhân thường gặp | Cách xử lý |
|---|---|---|
| Web báo 502 | Máy xử lý tắt hoặc ngủ, hoặc đường hầm SSH ngược đang nối lại | Mở máy, chờ vài phút; xem `rtunnel.log` |
| Web báo **504** dù máy xử lý đang chạy; `rtunnel.log` ghi `remote port forwarding failed for listen port 8796` | Một phiên đường hầm cũ (từ trước khi máy ngủ hoặc đổi mạng) vẫn giữ cổng trên VPS; nginx chờ phiên chết đó | `run.sh` tự tắt các phiên `sshd: <user>` cũ trước khi nối lại. Làm tay: `ssh <VPS> 'pgrep -a -u $(id -un) -f "^sshd: $(id -un)$"'` rồi `kill <pid>` |
| Không có lượt mới | Đường hầm P2P chết, relay Dahua chập chờn | `run.sh` tự kiểm tra mỗi ~2 phút. Xem `p2p.log`, `capture.out` ("stream ended") |
| `cannot open stream` | Đầu ghi offline, hoặc sai tài khoản | Mở DMSS xem đầu ghi có "Trực tuyến"; kiểm tra `.env` |
| Bắt tay P2P bị treo ở "relay/agent" | Relay Dahua thỉnh thoảng không trả lời | Tự khắc phục khi khởi động lại đường hầm |
| CPU cao liên tục | Phân tích không được chặn theo chuyển động | Xem dòng `stats` trong `capture.log`; `skipped_still` phải tăng khi vắng người |
| Không gửi Telegram | Thiếu token hoặc chat ID, chưa bấm Start với bot, lượt chưa kết thúc 3 phút | Trang Cửa → "Gửi thử Telegram"; xem `serve.out` |
| Lỗi SSL khi tải model | Python từ python.org thiếu chứng chỉ gốc | `export SSL_CERT_FILE=$(venv/bin/python -m certifi)` (supervisor.py và run.sh đã làm sẵn) |
| Cùng một người bị tách nhiều thẻ | Ngưỡng chặt và ảnh nhỏ | Gộp ở trang Người (tab Giống nhau) |
| Hai người khác nhau bị gộp | Ảnh tham chiếu bẩn | Trang chi tiết: "Không phải người này", xoá ảnh sai |

**Lưu ý cho người viết script (chỉ macOS):** `run.sh` và `stop.sh` dùng `pkill -f` với mẫu được bao ngoặc (ví dụ `Python -u capture[.]py`). Đừng gõ nguyên văn tên tiến trình (như `Python -u capture.py`) trong một lệnh shell khác lúc `run.sh` đang khởi động, vì shell của chính bạn có thể bị `pkill` tắt theo.

### 9.8. Cài đặt và vận hành trên Windows

Máy chạy hiện tại: laptop Windows 11 Pro (i5-1235U 10 nhân/12 luồng, 16 GB RAM, Intel Iris Xe), thư mục **`E:\PeopleMonitor`**. `supervisor.py` thay `run.sh`, chạy thành **dịch vụ Windows `PeopleMonitor`** (NSSM) dưới tài khoản `.\USER`: tự chạy khi bật máy (kể cả chưa đăng nhập), tự chạy lại khi chết.

#### Công cụ (đã cài)

| Công cụ | Cách cài | Ghi chú |
|---|---|---|
| Git, OpenSSH client, Chrome | có sẵn | Chrome chỉ để dựng PDF |
| Python 3.12 64-bit | `winget install Python.Python.3.12 --scope user` | |
| ffmpeg + ffprobe | `winget install Gyan.FFmpeg` | supervisor tự tìm trong `%LOCALAPPDATA%\Microsoft\WinGet\Packages` (dịch vụ có thể không thấy PATH của người dùng); đặt `FFMPEG_DIR` trong `.env` nếu để chỗ khác |
| GitHub CLI | `winget install GitHub.cli`, rồi `gh auth login -h github.com -p https -w` | Clone repo private, kiểm tra visibility |
| Visual Studio Build Tools 2022 | `winget install Microsoft.VisualStudio.2022.BuildTools` với `VC.Tools.x86.x64` + Windows 11 SDK | Linker cho Rust MSVC |
| Rust | `rustup-init` (toolchain `stable-x86_64-pc-windows-msvc`), `RUSTUP_HOME=E:\rust\rustup`, `CARGO_HOME=E:\rust\cargo` | Đặt ở ổ E vì ổ C còn ít chỗ |
| NSSM 2.24 | `winget install NSSM.NSSM`; bản dùng cho dịch vụ chép ở `E:\tools\nssm.exe` | |

#### Cài mới từ đầu

```powershell
gh repo clone dinhviettuan1980/PeopleMonitor E:\PeopleMonitor; cd E:\PeopleMonitor
$env:LOCALAPPDATA\Programs\Python\Python312\python.exe -m venv venv
venv\Scripts\pip install -r requirements.txt
venv\Scripts\python download_models.py           # ~165 MB; model biển số tự tải lần chạy đầu
cd dh-p2p; cargo build --release; cd ..          # -> dh-p2p\target\release\dh-p2p.exe (không phải sửa mã)
ssh-keygen -t ed25519 -N '""' -f $env:USERPROFILE\.ssh\id_ed25519
# nhập mật khẩu VPS một lần:
type $env:USERPROFILE\.ssh\id_ed25519.pub | ssh pc1@<VPS> "cat >> ~/.ssh/authorized_keys"
ssh -o BatchMode=yes pc1@<VPS> echo ok           # phải chạy được bằng key
```

Key **không có passphrase** vì dịch vụ chạy không người trông. `.env` đã có sẵn trong repo (private).

Trong PowerShell **Run as administrator**:

```powershell
cd E:\PeopleMonitor
powershell -ExecutionPolicy Bypass -File deploy\windows\power-24x7.ps1      # một lần
powershell -ExecutionPolicy Bypass -File deploy\windows\install-service.ps1 # mật khẩu Windows, không phải PIN
```

- `power-24x7.ps1`: khi cắm sạc thì không ngủ, không ngủ đông, *unattended sleep* = 0, **gập nắp không làm gì**, tắt màn hình sau 10 phút; chạy pin giữ nguyên. Windows Update: giờ hoạt động 06:00–24:00 (chỉ tự khởi động lại 0h–6h), không tự khởi động lại khi có người đăng nhập. Máy dùng Modern Standby (S0), không có S3. Máy thuộc domain IMIPGROUP: nếu Group Policy ghi đè, chạy lại script và báo IT.
- `install-service.ps1`: chép `nssm.exe` về `E:\tools`, kiểm tra mật khẩu bằng `LogonUser` (kiểu dịch vụ), đăng ký dịch vụ (tự cấp quyền *Log on as a service*), dừng bằng Ctrl+C rồi chờ 30 giây, tự chạy lại sau 10 giây khi thoát, `sc failure` cho trường hợp chính NSSM chết. **Không** dùng `AppStdout` của NSSM: khi bật, dịch vụ treo ở *StopPending* sau khi supervisor đã dừng (đã gặp 03/10/2026). Supervisor tự ghi `run.log`, kể cả khi chính nó gặp lỗi.
- Dịch vụ phải chạy bằng **tài khoản có SSH key** (`C:\Users\USER\.ssh`), không dùng LocalSystem.

#### Vận hành

```powershell
Get-Service PeopleMonitor                       # trạng thái
Restart-Service PeopleMonitor                   # (Admin) khởi động lại mọi thứ, vd. sau git pull
Stop-Service PeopleMonitor; Start-Service PeopleMonitor
cd E:\PeopleMonitor; venv\Scripts\python supervisor.py status
Get-Content capture.log -Wait -Tail 20          # = tail -f
Get-Content run.log -Tail 20                    # các lần tự khởi động lại
```

Chạy tay, không qua dịch vụ: `venv\Scripts\python supervisor.py` (Ctrl+C để dừng) hoặc `venv\Scripts\python supervisor.py stop` từ cửa sổ khác. Chỉ chạy **một** supervisor: nó từ chối chạy khi `supervisor.pid` trỏ tới một supervisor còn sống. Nếu dịch vụ đang chạy thì `stop` sẽ bị NSSM bật lại, nên dùng `Stop-Service`.

**Cập nhật code:** `git pull` rồi `Restart-Service PeopleMonitor` (Admin). Chỉ sửa giao diện: dừng riêng tiến trình `serve.py` (Task Manager → chi tiết → dòng lệnh), supervisor chạy lại sau ≤ 15 giây.

#### `supervisor.py` làm gì

Giống `run.sh`, chạy được cả trên macOS/Linux:

1. Nạp `.env`, đặt `SSL_CERT_FILE=certifi.where()`, `PYTHONUTF8=1` (log và file tiếng Việt ở UTF-8 thay vì code page ANSI), thêm thư mục ffmpeg vào `PATH` của tiến trình con.
2. Chạy `dh-p2p.exe --relay … -p 127.0.0.1:1554:554 <SN>`, `serve.py`, đường hầm ngược (trước mỗi lần mở: `pkill` phiên `sshd: <user>` cũ trên VPS), chờ 10 giây rồi `capture.py`.
3. Mỗi 15 giây: thành phần nào chết thì chạy lại. Mỗi ~2 phút: `ffprobe` RTSP kênh 1 luồng phụ (timeout 40 giây); 2 lần liền lỗi thì khởi động lại dh-p2p. Mỗi giờ: `cleanup.py`. Gọi `SetThreadExecutionState` để Windows không ngủ khi để yên (tương đương `caffeinate -is`).
4. Log: `p2p.log`, `capture.out`, `serve.out`, `rtunnel.log`, `run.log`, `cleanup.log`. Supervisor tự ghi từ pipe của tiến trình con nên xoay vòng được khi đang chạy (quá `LOG_MAX_MB`=20 MB thì đổi thành `.1`…`.3`). `capture.log` do `capture.py` tự ghi.
5. Dừng: mỗi tiến trình con nằm trong một **Job Object** riêng; dừng là kết thúc cả job, gồm cả các ffmpeg do `capture.py` mở. Bản thân supervisor cũng nằm trong một job *kill-on-close*: nếu nó bị giết đột ngột, mọi tiến trình con chết theo, không còn tiến trình mồ côi giữ cổng 1554/8090. Không tìm tiến trình theo dòng lệnh. Lệnh `stop` tạo file `supervisor.stop`; supervisor thấy trong vòng 1 giây rồi dừng các con; quá 20 giây thì `stop` kết thúc hẳn supervisor theo PID.

#### Thay đổi mã để chạy trên Windows

| File | Thay đổi |
|---|---|
| `capture.py` | Đường dẫn ảnh lưu vào DB / `index.jsonl` dùng `/` (`as_posix()`), vì đường dẫn này còn dùng trong URL `/img/…`; đọc `.env` bằng UTF-8 |
| `serve.py`, `cleanup.py` | Đọc/ghi `.env`, `index.jsonl` bằng UTF-8 |
| `docs/build_pdf.py` | Tự tìm Chrome trên macOS / Windows / Linux (hoặc biến `CHROME`); đọc/ghi UTF-8 |
| `dh-p2p` | Không phải sửa: build sạch với MSVC |

#### Đã kiểm tra (03/10/2026)

| Kiểm tra | Kết quả |
|---|---|
| `people.db` | `PRAGMA integrity_check` = ok; 69 người, 203 lượt, 602 ảnh mặt, 224 biển số, 477 dáng người; `alerts_initialized=1` |
| RTSP qua `127.0.0.1:1554` | Cả 3 kênh: HEVC 960×1080, 25 fps |
| `capture.log` | Dòng `stats` mỗi phút, ~300 khung/phút/kênh; `skipped_still` tăng khi vắng (kênh 1: 1172/1173 khung) |
| Web | `/login` 200 (local và `https://people.tuandv.id.vn`), đăng nhập 303 → `/dashboard` hiện dữ liệu cũ |
| Telegram | "Gửi thử Telegram" trả "Đã gửi thử Telegram" |
| Dừng sạch | `supervisor.py stop` 1,5 giây, không còn tiến trình nào; cổng 8796 trên VPS được trả |
| opencv 5.0 so với 4.x | YuNet + SFace cho kết quả như nhau trên 28 khuôn mặt (cos ≥ 0,9997), nên ngưỡng 0,47 vẫn đúng |

#### Hiệu năng trên máy này (CPU)

| Bước | Thời gian |
|---|---|
| YuNet 1920×1080 | 81 ms/khung (Mac: ~155) |
| YOLOX-tiny 416 | 51 ms |
| ReID 3 ảnh | 146 ms |
| fast-alpr 1 vùng | 133 ms |
| ffmpeg 3 kênh (giải mã + kéo giãn lanczos) | ~94% của 1 nhân (~8% cả máy) |
| Lúc ít chuyển động: tổng CPU máy | ~20% (gồm cả ứng dụng khác); RAM ~1,3 GB |

**GPU (DirectML trên Iris Xe), đã thử nhưng không dùng:** YOLOX 51 → 21 ms, ReID 146 → 74 ms. Tuy vậy YOLOX trên DirectML **sai số học**: mất người ở 12/22 khung thử, kể cả người có điểm 0,6–0,7 trên CPU, đầu ra thô lệch tới 0,9, tắt tối ưu đồ thị cũng không hết. ReID trên DirectML thì khớp CPU tuyệt đối, nhưng chỉ chạy khi kết thúc track nên lợi ít. Vì vậy vẫn dùng `onnxruntime` CPU. Giải mã bằng GPU (`-hwaccel d3d11va`) cũng không giảm CPU (26% so với 27%/kênh), vì phần tốn là bước kéo giãn và đổi sang BGR.

#### Sự cố riêng của Windows

| Hiện tượng | Cách xử lý |
|---|---|
| Dịch vụ không chạy, Event Log 7038 "user name or password is incorrect" | Mật khẩu Windows đổi hoặc gõ sai. Chạy lại `install-service.ps1` (Admin), hoặc `E:\tools\nssm.exe set PeopleMonitor ObjectName .\USER "<mật khẩu>"` |
| Dịch vụ kẹt ở *StopPending* (mọi tiến trình con đã dừng, chỉ còn `nssm.exe`) | NSSM đang chuyển hướng stdout (`AppStdout`). (Admin) `taskkill /F /PID <pid nssm>`, `E:	ools
ssm.exe reset PeopleMonitor AppStdout`, `… reset PeopleMonitor AppStderr`, rồi `Start-Service PeopleMonitor` |
| `already running (pid …)` | Đang có một supervisor khác (dịch vụ hoặc chạy tay). `Stop-Service PeopleMonitor` hoặc `supervisor.py stop` |
| `WARNING: ffmpeg not found` trong `run.log` | Đặt `FFMPEG_DIR=C:\…\bin` trong `.env` |
| `rtunnel.log`: `Permission denied (publickey)` | Dịch vụ chạy sai tài khoản, hoặc key chưa có trên VPS: `ssh -o BatchMode=yes pc1@<VPS> echo ok` bằng tài khoản USER |
| `capture.out` có `[ WARN… ] setPreferableTarget Targets are not supported by the new graph engine` | Cảnh báo vô hại của opencv 5 khi nạp model, bỏ qua |


---

## 10. Cấu hình

### 10.1. Biến môi trường (`.env`)

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `DAHUA_SN`, `DAHUA_USER`, `DAHUA_PASS` | | Thông tin đầu ghi (**bí mật**) |
| `PM_USER`, `PM_PASS`, `PM_SECRET` | | Đăng nhập web và khoá ký cookie (**bí mật**) |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | | Telegram (**bí mật**) |
| `VPS`, `VPS_PORT` | `8796` | Đích của đường hầm SSH ngược (`user@host`) |
| `PUBLIC_URL` | | Link đưa vào tin Telegram |
| `CHANNELS` | `1,2,3` | Các kênh phân tích |
| `CHANNEL_URLS` | (trống) | Camera khác loại chạy cùng đầu ghi, mỗi kênh một địa chỉ, cách nhau dấu `;`: `10=http://127.0.0.1:8787/api/stream?fps=2;11=rtsp://127.0.0.1:8555/cam` (điện thoại qua BirdMonitor, Pi qua đường hầm SSH ngược). Kênh có trong đây tự được thêm vào `CHANNELS`; hình giữ nguyên tỉ lệ (viền đen) thay vì kéo giãn kiểu 1080N. Nhận cả `http(s)://` (MJPEG) |
| `CHANNEL_HEADERS` | (trống) | Header HTTP thêm cho kênh đọc qua `http(s)://`, ví dụ hình điện thoại từ BirdMonitor trên cùng VPS: `10=Authorization: Bearer <API_TOKEN>` |
| `CHANNEL_NAMES` | (trống) | Tên hiển thị của kênh trên web: `10=Phòng ngủ;11=Cửa nhà vệ sinh` |
| `ROOM_SAMPLE` | `0` | Bản ở nhà: cứ bấy nhiêu giây mỗi camera ghi một dòng `room_log` (độ sáng, chuyển động, số người, nằm, trong vùng giường, nằm sàn). 0 = tắt (toà nhà, công ty) |
| `BED_CHANNEL` / `BATH_CHANNEL` | `10` / `11` | Camera phòng ngủ (nằm trong vùng giường là bình thường) và camera nhìn cửa nhà vệ sinh |
| `FLOOR_SECONDS` | `30` | Nằm ngoài vùng giường bấy nhiêu giây thì Telegram "🚨 Có người nằm dưới sàn" |
| `LIE_RATIO` | `1.15` | Hộp người rộng hơn cao bấy nhiêu lần thì coi là đang nằm |
| `DARK` / `RESTLESS` | `35` / `0.01` | Độ sáng trung bình dưới mức này là tắt đèn; tỉ lệ điểm ảnh thay đổi trên mức này là có cử động khi nằm |
| `WAKE_BY` / `WAKE_GRACE_MIN` / `REPORT_AT` | `07:30` / `60` / `09:30` | Giờ dậy mặc định (sau 3 đêm thì tự học), báo "chưa dậy" sau bấy nhiêu phút, giờ gửi báo cáo sáng. Sửa được ở trang `/home` |
| `BATH_MAX_MIN` / `BATH_HOURS` / `BATH_LIGHT` | `40` / `20:00-08:00` / `0` | Luật nhà vệ sinh: đèn sáng quá bấy nhiêu phút, trong khung giờ này; ngưỡng độ sáng (0 = tự động: mức tối ban đêm + 30). Sửa được ở `/home` |
| `BIRD_URL` / `BIRD_TOKEN` | `http://127.0.0.1:8787` / (lấy từ `CHANNEL_HEADERS`) | Lấy báo cáo ngày của con vẹt từ BirdMonitor cho báo cáo sáng |
| `ROOM_KEEP_DAYS` | `30` | Giữ `room_log` bấy nhiêu ngày |
| `DETECT_FPS` | `5` | Số khung/giây phân tích |
| `MIN_FACE` | `36` | Bề rộng mặt tối thiểu (px, trên khung 1920) |
| `MIN_SCORE` / `TRACK_MIN_SCORE` | `0.75` / `0.88` | Ngưỡng phát hiện mặt / ngưỡng lưu track |
| `MATCH_THRESHOLD` | `0.47` | Ngưỡng tự gán vào người đã biết |
| `PLATES` | `1` | Bật đọc biển số |
| `BODIES` | `1` | Bật dáng người và xe máy |
| `PERSON_SCORE` / `BODY_SCORE` | `0.55` / `0.45` | Ngưỡng phát hiện người / xe máy |
| `YARD_CHANNELS` | `2` | Kênh ở ngoài sân (dùng khi xác định chủ xe) |
| `RETENTION_DAYS` | `7` | Số ngày giữ ảnh thô |
| `LOCK_CHANNEL`, `LOCK_INTERVAL`, `LOCK_ALERT_MINUTES`, `LOCK_REPEAT_MINUTES` | `3`, `120`, `5`, `30` | Theo dõi khoá |
| `HOST`, `PORT` | `127.0.0.1`, `8090` | Địa chỉ web server |

### 10.2. Cài đặt trong giao diện (bảng `settings`)

`ch1_toward`, `ch2_toward`, `ch3_toward` (in/out) · `stranger_days` · `quiet_hours` · `alert_stranger`, `alert_theft`, `alert_casing` · `lock_enabled`, `lock_alerts`, `lock_roi` · `alerts_initialized` (nội bộ).

### 10.3. Hằng số trong code

| Hằng số | File | Giá trị |
|---|---|---|
| `VISIT_GAP` | web.py, strangers.py, theft.py | 3 phút |
| `REF_LIMIT` | identity.py | 12 ảnh tham chiếu / người |
| `SUGGEST_THRESHOLD` / `GROUP_THRESHOLD` | identity.py | 0,30 / 0,38 |
| `WINDOW`, `MIN_GAP`, `REID_MIN`, `SPLIT_MIN_SIMILARITY` | theft.py | 20 phút, 45 giây, 0,70, 0,25 |
| `REID_MIN`, `INSIDE_MIN`, `MIN_SPAN`, `GAP` | casing.py | 0,55, 0,45, 3 phút, 10 phút |
| `NEW_HOURS`, `NIGHT`, `LINGER` | web.py | 48 giờ, 23:00–05:00, 5 phút |
| `PARKED_RADIUS`, `PARKED_WINDOW` | plates.py | 40 px, 12 giờ |
| `BIKE_MOVE_PX`, `MIN_TRAVEL_PX` | bodies.py | 60 px, 40 px |

---

## 11. Bảo mật và quyền riêng tư

- **Đăng nhập web**:
  - Cookie `HttpOnly`, `SameSite=Lax`, `Secure` khi chạy qua HTTPS, ký bằng HMAC-SHA256 với `PM_SECRET`, hết hạn sau 30 ngày.
  - Một IP sai 10 lần trong 10 phút thì bị khoá; mỗi lần sai chờ 1 giây. nginx giới hạn thêm 10 request/phút cho `/login`.
  - Trang có `X-Robots-Tag: noindex` và `X-Frame-Options: DENY`.
- **Bí mật** chỉ nằm trong `.env` trên máy xử lý (và `.env` của VPS), không bao giờ vào git. Trước mỗi lần push đều quét mật khẩu, SN, token và IP.
- **Repo GitHub là PRIVATE và phải luôn PRIVATE**: từ 03/10/2026 repo chứa cả `.env` (bí mật) và dữ liệu (`people.db`, `people/`, `plates/`, `captures/`, `bodies/`, `lock/`) để máy khác tiếp quản được. Trước mỗi lần push phải kiểm tra `gh repo view --json visibility` trả `PRIVATE`. Log, `venv/`, `models/`, file build không commit.
- **Đường hầm SSH ngược** chỉ mở cổng trên loopback của VPS; nginx là cửa vào duy nhất.
- **Ảnh tĩnh** chỉ phục vụ từ các thư mục cho phép, có kiểm tra để chặn truy cập vượt thư mục (path traversal). File `index.jsonl` và log không truy cập được qua web.
- **Pháp lý**: ảnh khuôn mặt là **dữ liệu cá nhân nhạy cảm** theo Nghị định 13/2023/NĐ-CP và Luật Bảo vệ dữ liệu cá nhân 2025. Nên:
  - thông báo cho cư dân về việc camera có nhận diện;
  - giới hạn người được xem;
  - giữ thời hạn lưu ngắn (ảnh thô hiện là 7 ngày);
  - xoá dữ liệu khi được yêu cầu (dùng chức năng xoá người).
- **Việc nên làm**:
  - Đổi mật khẩu đầu ghi (mật khẩu hiện tại yếu, mà ai có SN đều thử truy cập P2P được).
  - Đổi mật khẩu SSH của VPS (mật khẩu ban đầu đã từng được chia sẻ).
  - Đổi token bot Telegram bằng `/revoke` ở @BotFather (token đã từng được dán vào chat).

---

## 12. Hiệu năng

Đo trên MacBook Intel Core i7-9750H (6 nhân), chỉ dùng CPU. Số đo trên máy Windows hiện tại (nhanh hơn) và kết quả thử GPU: mục 9.8.

| Bước | Thời gian |
|---|---|
| YuNet trên 1920×1080 | ~155 ms/khung |
| YOLOX-tiny (416) | ~55 ms/khung |
| SFace (1 mặt) | vài ms |
| ReID (3 ảnh, khi kết thúc track) | ~150 ms |
| Biển số (1 vùng cắt) | 50–150 ms, luồng riêng |
| CPU lúc vắng người | ~2–5% |
| Băng thông 3 luồng chính (2048 kbps) | ~2–6 Mbps tải về |
| RAM | ~1 GB |

Khi đông người ở cả 3 camera, CPU tăng mạnh nhưng vẫn kịp xử lý, vì phân tích tối đa 5 khung/giây mỗi kênh và bỏ các khung không kịp xử lý.

---

## 13. Giới hạn đã biết

1. **Độ phân giải 1080N**: mặt chỉ rộng 40–100 px, nên nhận diện bị nhiễu. Cùng người chỉ giống 0,47–0,55, và người khác nhau đôi khi giống tới 0,43. Vì vậy hệ thống ưu tiên tách người và để bạn gộp tay.
2. **Ai che kín mặt** hoàn toàn thì không có hồ sơ khuôn mặt, chỉ có dáng người, mà dáng người chỉ đáng tin trong cùng một ngày (quần áo thay đổi).
3. **Đọc biển số** thường sai 1–2 ký tự vì OCR được huấn luyện chung nhiều nước, không riêng biển 2 dòng của Việt Nam. Cần sửa tay; bỏ phiếu nhiều khung giúp cải thiện một phần.
4. **Hướng đi theo dáng người** có thể sai khi người đang dắt xe xoay qua lại.
5. **Khẩu trang và mũ** chỉ nhận biết được trên ảnh màu.
6. **Theo dõi khoá** chưa dùng được với góc camera hiện tại.
7. **Phụ thuộc máy chủ P2P của Dahua**: khi relay chập chờn, có thể mất vài phút dữ liệu.
8. **Máy xử lý phải thức và cắm sạc.** Máy Windows hiện tại đã đặt: cắm sạc thì không ngủ, gập nắp không làm gì (mục 9.8). Chạy pin thì vẫn ngủ theo cài đặt cũ.
9. Các ngưỡng (ReID 0,55, gộp nhóm 0,38, chủ xe…) là **ước lượng ban đầu**, cần chỉnh sau vài ngày dữ liệu thật.

---

## 14. Lộ trình

| Việc | Ghi chú |
|---|---|
| ~~Chuyển sang máy Windows 24/7~~ | **Xong 03/10/2026** (mục 9.8). Còn lại: máy có GPU NVIDIA (GTX 1650 / RTX 3050) + `onnxruntime-gpu` nếu cần nhiều camera hơn |
| Chỉnh ngưỡng bằng dữ liệu thật | Dùng những người đã đặt tên và các lần gộp làm dữ liệu chuẩn; tăng ảnh tham chiếu lên 30–40, chấm điểm bằng trung bình 3 cặp giống nhất |
| Chỉnh góc camera kênh 3, bật lại theo dõi khoá | Gắn nhãn lại ảnh mẫu |
| Đọc biển số tốt hơn | Model OCR riêng cho biển Việt Nam; đọc biển ở cả những khung không thấy mặt (từ dáng người và xe) |
| App iOS (SwiftUI) | Dùng lại API của web; nhận thông báo đẩy |
| Báo cáo định kỳ | Tóm tắt ngày/tuần (lấy từ dashboard) gửi qua Telegram |
| Dashboard | Thêm bộ lọc theo người/căn hộ, xuất CSV, so sánh tuần này với tuần trước |

---

## 15. Phụ lục

### 15.1. Cấu trúc mã nguồn

| File | Dòng (≈) | Vai trò |
|---|---|---|
| `capture.py` | 340 | Đọc camera, phát hiện và theo dõi mặt, lưu lượt, điều phối dáng người, biển số, khoá |
| `identity.py` | 320 | Gán người, ảnh tham chiếu, gộp, tách, xoá, gợi ý nhóm |
| `bodies.py` | 270 | YOLOX, ReID, theo dõi dáng người, xe đi cùng |
| `plates.py` | 140 | Đọc, chuẩn hoá, bỏ phiếu biển số, lọc xe đỗ |
| `coverage.py` | 50 | Khẩu trang, mũ |
| `vehicles.py` | 100 | Chủ xe |
| `strangers.py` | 110 | Người lạ |
| `theft.py` | 210 | Nghi vấn trộm xe |
| `casing.py` | 180 | Nghi trộm: lảng vảng ngoài cửa |
| `alerts.py` | 150 | Báo cáo Telegram |
| `lockwatch.py` | 330 | Theo dõi khoá cửa, gửi Telegram |
| `db.py` | 115 | Schema SQLite, tiện ích |
| `web.py` | 1100 | Các trang HTML, CSS, popup ảnh |
| `dashboard.py` | 260 | Số liệu trang Tổng quan |
| `dashboard_page.py` | 370 | HTML + biểu đồ SVG trang Tổng quan |
| `serve.py` | 350 | HTTP server, đăng nhập, định tuyến, thao tác |
| `cleanup.py` | 60 | Dọn dữ liệu theo thời hạn |
| `supervisor.py` | 470 | Giám sát đa nền tảng (thay `run.sh` / `stop.sh`, vẫn giữ cho macOS) |
| `deploy/windows/` | | Script cài dịch vụ (NSSM) và chỉnh nguồn điện / Windows Update |
| `deploy/` | | systemd unit và cấu hình nginx cho VPS |
| `docs/` | | Tài liệu (Markdown + PDF) và `build_pdf.py` để dựng lại PDF |
| `dh-p2p/` | | Đường hầm P2P Dahua (Rust, fork có sửa) |

### 15.2. Model sử dụng

| Model | Nguồn | Giấy phép | Dùng cho |
|---|---|---|---|
| YuNet `face_detection_yunet_2023mar` | OpenCV Zoo | MIT | Phát hiện mặt và điểm mốc |
| SFace `face_recognition_sface_2021dec` | OpenCV Zoo | Apache-2.0 | Vector khuôn mặt |
| YOLOX-tiny | Megvii | Apache-2.0 | Người, xe máy |
| YouTu ReID `person_reid_youtu_2021nov` | OpenCV Zoo | Apache-2.0 | Dáng người |
| YOLOv9-t biển số + `cct-xs-v1-global-model` | fast-alpr / open-image-models / fast-plate-ocr | MIT | Biển số |

### 15.3. Lịch sử phát triển (02/10/2026)

1. Kết nối đầu ghi qua P2P relay: sửa dh-p2p để thêm xác thực, gửi lại gói mất, nhận theo thứ tự.
2. Chụp mặt người đi qua, trang xem ảnh, đưa lên VPS có đăng nhập.
3. Cơ sở dữ liệu người, gom người, hồ sơ, hướng ra/vào, thống kê, biển số.
4. Nhật ký ra vào đầy đủ; nâng ngưỡng nhận diện lên 0,47.
5. Gộp, huỷ, xoá ảnh ngay trong danh sách; popup xem ảnh.
6. Nâng bitrate đầu ghi lên 2048 kbps; đường hầm SSH ngược.
7. Theo dõi khoá cửa + Telegram + đoán người quên khoá (đang tắt).
8. Chủ xe theo hành vi chạy về/dắt ra.
9. Người lạ (≥ 10 ngày).
10. Nghi vấn trộm (khẩu trang vào rồi ra kèm xe) + báo cáo Telegram.
11. Dáng người và xe máy (YOLOX + ReID), mẫu nghi vấn "không thấy mặt".
12. Trang Tổng quan (dashboard) với 12 khối số liệu và biểu đồ; trang mặc định sau khi đăng nhập.
13. Nghi vấn trộm: vào và ra phải cách nhau ≥ 45 giây (sửa báo nhầm do track bị cắt khi xoay xe).
14. Nghi trộm: lảng vảng ngoài cửa, quay đi quay lại, không vào nhà, nhất là giờ vắng; có tab riêng và Telegram.
