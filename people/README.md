# PeopleMonitor

Tự động chụp khuôn mặt người đi qua camera của toà nhà (đầu ghi Dahua, xem bằng DMSS / iDMSS Lite), để sau này đặt tên từng người và thống kê số lần ra/vào mỗi ngày.

Máy chạy phần mềm **không cần ở cùng mạng với đầu ghi**. Nó kết nối qua internet bằng P2P của Dahua (dùng số SN), giống app DMSS.


**Bộ tài liệu:**

| Tài liệu | Dành cho | File |
|---|---|---|
| Kiến trúc kỹ thuật | Vận hành, phát triển | [docs/PeopleMonitor.md](docs/PeopleMonitor.md) · [PDF](docs/PeopleMonitor.pdf) |
| Hướng dẫn sử dụng | Người quản lý toà nhà | [docs/HuongDanSuDung.md](docs/HuongDanSuDung.md) · [PDF](docs/HuongDanSuDung.pdf) |
| Slide giới thiệu (marketing) | Khách hàng | Bộ slide trên Claude (riêng tư; chia sẻ từ nút Share của trang, tải PDF/PPTX tại đó) |

## Kiến trúc

```
Đầu ghi Dahua ──P2P relay (Easy4IP cloud)──> dh-p2p (đường hầm, RTSP ở 127.0.0.1:1554)
                                                │
                                   capture.py (ffmpeg → YuNet → theo dõi → lưu ảnh mặt + SFace embedding)
                                                │
                                   captures/  ──>  serve.py (http://localhost:8090)
```

| File | Vai trò |
|---|---|
| `dh-p2p/` | Đường hầm TCP qua giao thức P2P của Dahua (Rust). Fork của [khoanguyen-3fc/dh-p2p](https://github.com/khoanguyen-3fc/dh-p2p) (MIT), có thêm: xác thực khi mở kênh (`src/auth.rs`), gửi lại gói mất và nhận gói theo thứ tự (`src/ptcp.rs`). Thiếu hai phần này thì không chạy được ở chế độ relay. |
| `capture.py` | Đọc luồng chính của từng kênh và chỉ phát hiện mặt khi có chuyển động. Mỗi lượt người đi qua lưu 3 ảnh mặt tốt nhất, 1 ảnh toàn cảnh và vector nhận diện 128 chiều. |
| `db.py` | SQLite `people.db`: người, lượt (event), khuôn mặt + vector, biển số, cài đặt. |
| `identity.py` | Gán khuôn mặt vào người (SFace, ngưỡng `MATCH_THRESHOLD`=0.47), giữ 12 ảnh tham chiếu/người trong `people/`, gộp/tách/xoá. |
| `plates.py` | Đọc biển số quanh người (fast-alpr), chuẩn hoá theo định dạng biển VN, bỏ phiếu nhiều khung, loại xe đỗ. |
| `lockwatch.py` | Theo dõi khoá cửa chính (kênh 3, đang tắt — bật/tắt ở trang Cửa): 2 phút cắt ảnh vùng ổ khoá, phân loại theo ảnh mẫu do người dùng gắn nhãn; khép mà chưa khoá ≥ 5 phút thì gửi Telegram kèm ảnh. |
| `vehicles.py` | Chủ xe: chỉ tính khi xe đi cùng người qua sân và trong nhà trong một lượt (chạy về dắt vào / dắt ra rồi đi) hoặc ≥ 2 lần ở sân; dắt xe trong nhà không tính; chỉ định tay được ưu tiên. |
| `strangers.py` | Người lạ: xuất hiện sau ≥ 10 ngày không đến, hoặc lần đầu (sau 10 ngày học); trang Người lạ, nhãn Lạ, đánh dấu đã xem. |
| `bodies.py` | Dáng người + xe máy: YOLOX-tiny (người, xe máy) và YouTu ReID (quần áo, vóc dáng), theo dõi từng người kể cả không thấy mặt, biết xe có đi cùng không, nối với lượt khuôn mặt. |
| `coverage.py` | Nhận biết đeo khẩu trang / đội mũ theo tỉ lệ da quanh mắt, miệng, trán (cần ảnh màu). |
| `theft.py` | Nghi vấn trộm xe: đeo khẩu trang từ ngoài VÀO rồi trong 20 phút RA dắt theo xe; điểm cộng: xe của người khác, người lạ, ban đêm, đội mũ. |
| `alerts.py` | Gửi Telegram kèm ảnh cho người lạ và nghi vấn trộm (mỗi lượt một lần, chạy nền trong web server). |
| `dashboard.py` / `dashboard_page.py` | Trang Tổng quan: thẻ số hôm nay, vào/ra theo giờ, bản đồ nhiệt thứ × giờ, xu hướng 30 ngày, dòng thời gian vắng nhà từng người, lịch sinh hoạt, bất thường, an ninh, ban đêm, độ phủ nhận diện, xe máy. |
| `cleanup.py` | Xoá ảnh thô quá 7 ngày; giữ ảnh tham chiếu, ảnh biển số và toàn bộ lịch sử. |
| `web.py` / `serve.py` | Web: Hôm nay, Người (nhãn Mới/Đêm/Quanh quẩn), chi tiết người (sửa thông tin, gộp, thống kê ngày/tuần/tháng/năm), Xe, Cài đặt hướng ra/vào. |
| `supervisor.py` | Giám sát đa nền tảng: chạy và tự khởi động lại đường hầm P2P, chụp, web, đường hầm SSH ngược; kiểm tra đường hầm mỗi ~2 phút; dọn dữ liệu mỗi giờ. Trên Windows chạy thành dịch vụ `PeopleMonitor`. |
| `run.sh` / `stop.sh` | Bản giám sát cũ cho macOS (bash + `caffeinate`), vẫn dùng được. |
| `deploy/windows/` | `install-service.ps1` (đăng ký dịch vụ NSSM), `power-24x7.ps1` (không ngủ khi cắm sạc, giờ Windows Update). |

## Máy chạy hiện tại: Windows 24/7

Từ 03/10/2026 hệ thống chạy trên một laptop Windows 11 ở `E:\PeopleMonitor`, dưới dạng dịch vụ **`PeopleMonitor`**: tự chạy khi bật máy (kể cả chưa đăng nhập) và tự chạy lại khi chết. Cách cài và vận hành chi tiết nằm ở **[mục 9.8 của tài liệu kỹ thuật](docs/PeopleMonitor.md#98-cài-đặt-và-vận-hành-trên-windows)**.

```powershell
# Cài (cần Python 3.11+, ffmpeg, Rust MSVC + VS Build Tools, OpenSSH, SSH key lên VPS)
venv\Scripts\pip install -r requirements.txt
venv\Scripts\python download_models.py
cd dh-p2p; cargo build --release; cd ..
# PowerShell (Admin), một lần:
powershell -ExecutionPolicy Bypass -File deploy\windows\power-24x7.ps1
powershell -ExecutionPolicy Bypass -File deploy\windows\install-service.ps1

# Vận hành
Get-Service PeopleMonitor              # trạng thái
Restart-Service PeopleMonitor          # (Admin) sau git pull
Get-Content capture.log -Wait -Tail 20
```

Chạy tay (không qua dịch vụ): `venv\Scripts\python supervisor.py`, dừng bằng Ctrl+C hoặc `venv\Scripts\python supervisor.py stop`.

## macOS / Linux

```bash
python3 -m venv venv && venv/bin/pip install -r requirements.txt
venv/bin/python download_models.py     # YuNet, SFace, YOLOX-tiny, person ReID
(cd dh-p2p && cargo build --release)
nohup caffeinate -is venv/bin/python supervisor.py > /dev/null 2>&1 &   # hoặc: ./run.sh như trước
venv/bin/python supervisor.py stop
```

`.env` đã có trong repo (repo **private**); mẫu ở `.env.example`. Lấy SN và tài khoản đầu ghi trong app DMSS: ở thẻ thiết bị, bấm `…` rồi vào màn hình sửa thiết bị.

Ảnh được lưu trong `captures/<ngày>/ch<kênh>/`, thông tin từng lượt nằm trong `captures/index.jsonl`.

## Lưu ý

- Đầu ghi đang ghi ở chế độ 1080N (960×1080). `capture.py` kéo giãn về 1920×1080 trước khi phát hiện mặt. Nếu đầu ghi hỗ trợ 1080P thì nên chuyển sang, nhận diện sẽ tốt hơn.
- Đầu ghi DH-XVR1B04-I chỉ hỗ trợ tối đa 1080N; bitrate mặc định 512 kbps làm ảnh nhoè — nên tăng lên 4096 kbps (CBR, mức tối đa của đầu ghi).
- Ảnh khuôn mặt là dữ liệu cá nhân nhạy cảm (Nghị định 13/2023, Luật Bảo vệ dữ liệu cá nhân 2025).
- **Repo phải luôn PRIVATE**: nó chứa `.env` (mật khẩu đầu ghi, đăng nhập web, token Telegram) và dữ liệu (`people.db`, `people/`, `plates/`, `captures/`, `bodies/`, `lock/`) để máy khác tiếp quản được. Kiểm tra trước mỗi lần push: `gh repo view --json visibility`.
- Không để hai máy cùng chạy (tranh cổng 8796 trên VPS, gửi Telegram trùng).

## Lộ trình

1. ✅ Kết nối từ xa và chụp mặt người đi qua
2. ✅ Gom nhóm khuôn mặt, đặt tên, gộp/tách người
3. ✅ Hướng ra/vào theo kênh, thống kê ngày/tuần/tháng/năm, biển số xe đi cùng (thử nghiệm)
4. App iOS (SwiftUI) và web
5. Nhận diện xe máy và biển số

## Xem từ xa (VPS)

VPS chỉ chuyển tiếp trang web; mọi xử lý và dữ liệu nằm trên máy chạy. nginx trên VPS phục vụ `https://people.tuandv.id.vn` và chuyển tiếp về `127.0.0.1:8796` của VPS, là đầu bên kia của đường hầm SSH ngược do `supervisor.py` mở (`ssh -N -R 127.0.0.1:8796:127.0.0.1:8090`, đăng nhập bằng key). Cấu hình nginx mẫu: `deploy/nginx-people.conf`. Chi tiết: mục 3.4 của tài liệu kỹ thuật.

## Bản ở nhà (HomeCam): quan sát 24/7, nhất là một người

Cùng mã nguồn, chạy trên VPS ở `~/homecam` với CSDL riêng, cổng 8798. Không dùng Tailscale:

```
Điện thoại Samsung (app BirdMonitor) ──wss──> BirdMonitor trên VPS ──MJPEG 127.0.0.1:8787/api/stream──┐
Pi 4 + webcam USB (mediamtx 127.0.0.1:8554) ──SSH ngược──> VPS 127.0.0.1:8555 ──RTSP──────────────────┴─> capture.py → identity + homewatch → serve.py :8798 + Telegram
```

**Nguyên tắc: thấy ai thì quan sát người đó.** Ai xuất hiện cũng được nhận diện và ghi lại. Báo nguy hiểm áp dụng cho bất kỳ ai; giờ dậy và báo cáo sáng là của **người cần quan sát** (chọn ở trang `/home`). Không thấy ai thì không báo.

`homewatch.py`: cứ `ROOM_SAMPLE` giây (10), mỗi camera ghi một dòng vào bảng `room_log`, kể cả khi đứng yên hay tối: độ sáng, chuyển động, số người, số người đang nằm, có ai trong vùng giường, có ai nằm ngoài vùng giường. Hình mới nhất lưu đè ở `snaps/ch<N>.jpg` (có vẽ khung người và vùng giường). Dữ liệu giữ `ROOM_KEEP_DAYS` (30) ngày.

| Cảnh báo Telegram | Khi nào | Áp cho |
|---|---|---|
| 🚨 Có người nằm dưới sàn | Hộp người nằm ngang (rộng hơn cao 1,15 lần) ngoài vùng giường ≥ `FLOOR_SECONDS` (30 giây); nhắc lại sau 5 phút | Bất kỳ ai, mọi camera. Phòng ngủ phải đánh dấu giường trước |
| ⚠️ Nhà vệ sinh sáng đèn lâu | Độ sáng ở camera cửa nhà vệ sinh trên ngưỡng liên tục quá 40 phút, trong khung giờ 20:00–08:00 | Bất kỳ ai |
| ⏰ Quá giờ mà chưa dậy | Giờ dậy thường ngày + 60 phút mà vẫn nằm trên giường. Giờ dậy học từ các đêm trước (trung vị, cần 3 đêm), trước đó dùng ô cài đặt | Người cần quan sát |
| 🌙 Báo cáo sáng | 09:30: lên giường, dậy, rời giường giữa đêm, đèn nhà vệ sinh, cử động khi nằm, ai xuất hiện trong đêm, kèm báo cáo ngày của con vẹt từ BirdMonitor (`/api/report`) | Người cần quan sát |

Trang `/home`: chọn người cần quan sát, hình mới nhất từng phòng và trạng thái, dải 24 giờ (trên giường, có người, nằm sàn, đèn nhà vệ sinh, tối), báo cáo đêm qua, ai được nhận ra hôm nay, cảnh báo gần đây, cài đặt giờ dậy / giờ báo cáo / luật nhà vệ sinh. Nút **Đánh dấu giường**: bấm hai góc giường trên hình.

Camera không thấy trong tối: khi tắt đèn mà không nhận ra ai, coi như người vẫn nằm chỗ cũ, giấc ngủ được ước tính theo ánh sáng và chuyển động. Đèn hồng ngoại 850 nm giúp nhận ra tư thế ban đêm.

- Cài trên VPS: copy mã nguồn vào `~/homecam`, tạo venv như OfficeCam, copy `models/` từ `~/officecam`, `.env` từ `deploy/home/home.env.example`, rồi cài `deploy/home/homecam-*.service` (giới hạn 80% một lõi, 650 MB).
- BirdMonitor: hạ `PHONE_VIDEO_FPS` (mặc định 10) xuống 3, vì HomeCam xem 24/7 nên app trên điện thoại luôn gửi hình.
- Cài trên Pi: `deploy/home/pi/setup-pi-camera.sh` (mediamtx + webcam USB + đường hầm SSH ngược); thêm khoá mà script in ra vào `~/.ssh/authorized_keys` của pc1 trên VPS (chỉ được mở cổng 8555).
- Biến mới: `CHANNEL_URLS`, `CHANNEL_HEADERS`, `CHANNEL_NAMES`, `ROOM_SAMPLE`, `BED_CHANNEL`, `BATH_CHANNEL`, `FLOOR_SECONDS`, `DARK`, `RESTLESS`, `WAKE_BY`, `REPORT_AT`, `BATH_MAX_MIN`, `BATH_HOURS`, `BATH_LIGHT`, `BIRD_URL` (xem `deploy/home/home.env.example` và `docs/PeopleMonitor.md`).
- VPS yếu: `DETECT_FPS=2`; chậm quá thì `BODIES=0` (khi đó chỉ còn ánh sáng và chuyển động, không biết nằm hay đứng).

## Bản công ty (OfficeCam): báo "đã có mặt"

Cùng mã nguồn, chạy riêng trên VPS ở `~/officecam` với CSDL riêng; camera là Luckfox Pico Plus (SC3336) ở công ty.

```
Luckfox (rkipc, RTSP :554, 10 fps) ──SSH ngược (S99officetunnel)──> VPS 127.0.0.1:8554
        └─ capture.py (chỉ nhận mặt, BODIES=0) → identity → serve.py :8797 + Telegram "✅ X đã có mặt lúc HH:MM"
```

| Biến `.env` | Giá trị | Ý nghĩa |
|---|---|---|
| `RTSP_URL` | `rtsp://127.0.0.1:8554/live/0` | Camera không phải Dahua |
| `CHANNELS` / `PLATES` / `BODIES` | `1` / `0` / `0` | Một camera, không đọc biển số, không nhận dáng (VPS 2 vCPU) |
| `DETECT_FPS` | `3` | Khoảng 1 lõi CPU |
| `TRACK_MAX` | `300` | Người ngồi yên trong khung hình vẫn được lưu lượt mỗi 5 phút |
| `ACTIVE_HOURS` | *(trống)* | Phân tích 24/7; đặt khung giờ (vd `06:00-20:00`) để chỉ phân tích trong giờ đó |
| `WORK_HOURS` | `06:00-20:00` | Giờ làm việc: thứ tự đến tính từ 06:00; ai bị thấy ngoài khung này thì Telegram "🌙 Có người ở văn phòng ngoài giờ" (tối đa 1 tin/10 phút) |
| `MOTION_WIDTH` | `480` | Độ phân giải so chuyển động. Mặc định 192 hợp với camera cửa gần; ở góc rộng văn phòng, người đi ở xa bị coi là "đứng yên" và bỏ qua |
| `NAV_PAGES` | `/attendance,/live,/watch,/,/people,/stats,/settings` | Menu web của bản công ty (trang "Đến / về": thứ tự đến, người về muộn nhất, xếp hạng tuần/tháng; "Trực tiếp": xem camera khoảng 3 hình/giây, chỉ ghi hình khi có người đang xem; "Theo dõi riêng": thêm/bỏ người được báo Telegram mỗi lần xuất hiện) |
| `ALERT_KINDS` | `presence,afterhours,watch` | Chỉ người đã đặt tên, lúc vừa đến (trong 30 phút), 1 ảnh, theo thứ tự: "🥇 … đến sớm nhất", "✅ #2 … đã có mặt". Người chưa đặt tên chỉ hiện trên web |
| `PERSON_FLAGS` | `new,night,stranger` | Nhãn hiện cạnh tên người (mặc định `new,night,linger,stranger`). Văn phòng bỏ `linger` ("Quanh quẩn") vì ai cũng ngồi cả ngày trước camera |
| `WATCH_PEOPLE` | `5` | Danh sách ban đầu; sau khi dùng trang **Theo dõi riêng** (`/watch`) thì danh sách lưu trong DB và giá trị này bị bỏ qua. Id người cần theo dõi riêng (cách nhau dấu phẩy): mỗi lần xuất hiện đều báo Telegram "🔔 … vừa xuất hiện" (lượt nối tiếp khi vẫn ngồi trong khung hình, cách nhau dưới 3 phút, không báo lặp) |
| `UNNAMED_LABEL` | `Chưa rõ` | Ở công ty người chưa đặt tên là đồng nghiệp, không phải "Người lạ" |
| `NEW_PERSON_MIN_FACE` | `60` | Mặt nhỏ hơn 60 px mà không khớp ai thì bỏ, không tạo người mới |
| `MATCH_ALL_FACES` | `1` | So mặt mới với mọi ảnh đã biết của mỗi người, không chỉ 12 ảnh mẫu nhìn thẳng (người ngồi chống cằm trước camera vẫn được nhận ra) |
| `EMBED_MODEL` | `arcface` | Model nhận diện ArcFace w600k_mbf (`models/w600k_mbf.onnx`, lấy từ gói buffalo_s của InsightFace: https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_s.zip; giấy phép chỉ cho phi thương mại/nghiên cứu). Ngưỡng 0,45: mặt nghiêng của hai người khác nhau từng giống nhau tới 0,42 (hai cặp đồng nghiệp), trong khi 1104/1135 lượt đúng đạt từ 0,5 trở lên. Đổi model thì chạy `reembed.py` (dừng capture và sao lưu `people.db` trước) |
| `CONTINUE_SECONDS` | `60` | Mặt mới ở đúng chỗ một người vừa rời đi (hoặc lượt dài bị cắt) được coi là người đó |
| `MAX_FACES_PER_PERSON` | `1000` | Dọn mỗi giờ (`cleanup.py`): bỏ ảnh gần trùng hệt (≥ 0,95) rồi ảnh kém nhất; luôn giữ ảnh mẫu và ảnh tốt nhất của mỗi lượt còn hiện trên web |
| `PORT` / `TZ` | `8797` / `Asia/Ho_Chi_Minh` | VPS chạy giờ UTC |

File cài đặt ở `deploy/office/`: `S99officetunnel` (board), `officecam-capture.service`, `officecam-web.service`, `office.tuandv.id.vn.nginx`.
