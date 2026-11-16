# UniveralMonitor

Một hệ thống quan sát ở nhà cho **cả người lẫn vẹt**: camera tự nhận ra ai là ai, chụp ảnh lại để bạn đặt tên, chọn **đối tượng cần quan sát nhất** (người hoặc vẹt), báo động khi có điều bất thường và gửi báo cáo mỗi sáng qua Telegram.

Gộp từ hai dự án cũ, mỗi phần vẫn là một dịch vụ riêng và chạy chung một VPS:

| Thư mục | Từ dự án | Làm gì | Ngôn ngữ |
|---|---|---|---|
| [`bird/`](bird/) | BirdMonitor | Điện thoại cạnh lồng (app Android BirdMonitor) phát hình và tiếng lên server. Server theo dõi vẹt: giờ ngủ, tiếng gọi, hoảng đêm, dạy nói, đèn Tapo, báo cáo ngày | Node.js / TypeScript, Kotlin |
| [`people/`](people/) | PeopleMonitor | Nhận mặt và dáng người, tự tạo "người lạ" để bạn đặt tên, theo dõi từng phòng 24/7, báo nằm dưới sàn / ở nhà vệ sinh quá lâu / quá giờ chưa dậy, báo cáo sáng | Python |

```
Điện thoại Samsung (app BirdMonitor) ──wss──> bird/ server :8787 ──MJPEG /api/stream──┐   ┌─ /api/report (ngày của vẹt)
Pi 4 + webcam USB ──SSH ngược──> VPS 127.0.0.1:8555 ──RTSP───────────────────────────┴─> people/ capture.py + homewatch ──> web :8798 /home + Telegram
```

Một camera nhìn toàn cảnh phòng: phần `bird/` lo con vẹt, phần `people/` lo người, cùng đọc một luồng hình nên điện thoại chỉ gửi hình một lần.

## Đối tượng: người và vẹt

- **Người:** camera tự chụp mặt mỗi lượt xuất hiện và gom thành "Chưa rõ #id". Vào trang **Người** để đặt tên, gộp các thẻ trùng, tải ảnh mẫu.
- **Vẹt:** đặt tên ở trang **Người cần quan sát** (`/home`), mục 🦜. Báo cáo ngày của vẹt lấy từ `bird/` và hiện dưới tên đó.
- **Cần quan sát nhất:** chọn một đối tượng ở `/home`, người hay vẹt đều được. Báo cáo sáng đưa đối tượng đó lên đầu; giờ dậy và luật "chưa dậy" áp cho người được chọn.
- **Thấy ai thì quan sát người đó.** Báo nguy hiểm (nằm dưới sàn, nhà vệ sinh sáng đèn quá lâu) áp cho bất kỳ ai. Không thấy ai thì không báo.

## Cài đặt

- `bird/`: xem [bird/README.md](bird/README.md) (server Node trên VPS, app Android trên điện thoại).
- `people/`: bản ở nhà xem mục "Bản ở nhà (HomeCam)" trong [people/README.md](people/README.md) và [`people/deploy/home/`](people/deploy/home/). Thiết lập đêm đầu: chọn đối tượng, đánh dấu giường, thử Telegram.

Repo chỉ chứa mã nguồn. Dữ liệu (CSDL, ảnh mặt, bản ghi), file `.env` và model nằm trên máy chạy dịch vụ, không đưa lên đây.
