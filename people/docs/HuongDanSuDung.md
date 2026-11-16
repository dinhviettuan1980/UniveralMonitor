# PeopleMonitor: Hướng dẫn sử dụng

*Dành cho người quản lý toà nhà. Không cần kiến thức kỹ thuật.*

Phiên bản: 03/10/2026. Tài liệu kỹ thuật (kiến trúc, thuật toán, vận hành máy chủ): **[Kiến trúc kỹ thuật](PeopleMonitor.md)**.

> Trong tài liệu này, **mọi ảnh mặt, ảnh toàn cảnh và ảnh biển số đều được bôi đen**. Tên người, căn hộ và biển số là **dữ liệu giả**. Trên hệ thống thật bạn sẽ thấy ảnh và thông tin thật.

---

## Mục lục

1. [PeopleMonitor làm được gì](#1-peoplemonitor-làm-được-gì)
2. [Đăng nhập](#2-đăng-nhập)
3. [Tổng quan (dashboard)](#3-tổng-quan-dashboard)
4. [Hôm nay](#4-hôm-nay)
5. [Người: đặt tên, gộp, tách, huỷ](#5-người-đặt-tên-gộp-tách-huỷ)
6. [Xem ảnh to](#6-xem-ảnh-to)
7. [Thống kê ra vào](#7-thống-kê-ra-vào)
8. [Người lạ](#8-người-lạ)
9. [Nghi vấn trộm xe](#9-nghi-vấn-trộm-xe) · [Nghi trộm (lảng vảng)](#9b-nghi-trộm-lảng-vảng-ngoài-cửa)
10. [Xe](#10-xe)
11. [Cửa (khoá cửa chính)](#11-cửa-khoá-cửa-chính)
12. [Cài đặt](#12-cài-đặt)
13. [Thông báo Telegram](#13-thông-báo-telegram)
14. [Việc nên làm trong tuần đầu](#14-việc-nên-làm-trong-tuần-đầu)
15. [Câu hỏi thường gặp và khi gặp sự cố](#15-câu-hỏi-thường-gặp-và-khi-gặp-sự-cố)
16. [Quyền riêng tư](#16-quyền-riêng-tư)

---

## 1. PeopleMonitor làm được gì

Hệ thống tự xem 3 camera của toà nhà, 24/7:

- **Chụp mặt** mỗi người đi qua và **tự gom** các lần thấy cùng một người vào một hồ sơ.
- Bạn **đặt tên**, căn hộ, số điện thoại, ghi chú cho từng người.
- **Ghi lại mọi lượt vào và ra** kèm giờ, rồi tổng kết theo ngày, tuần, tháng, năm.
- **Đọc biển số xe máy** và xác định **xe nào của ai** (người chạy xe về rồi dắt vào, hoặc dắt ra rồi đi).
- Đánh dấu **người lạ**: người lần đầu xuất hiện, hoặc quay lại sau từ 10 ngày trở lên.
- Đánh dấu **nghi vấn trộm xe**: người che mặt từ ngoài vào, rồi dắt xe ra.
- **Gửi tin Telegram** kèm ảnh khi có người lạ hoặc nghi vấn.

Camera và hướng đi:

| Camera | Ở đâu | Đi **về phía** camera nghĩa là |
|---|---|---|
| Kênh 1 | Trong nhà, nhìn về cửa phía trong | **Ra** |
| Kênh 2 | Ngoài sân / ngõ | **Vào** |
| Kênh 3 | Trong nhà, nhìn ra cửa chính | **Vào** |

**Lượt** = một lần một người đi qua. Nếu cùng một người được nhiều camera thấy trong vòng 3 phút, đó vẫn là **một lượt**.

---

## 2. Đăng nhập

Mở trình duyệt (máy tính hoặc điện thoại) và vào **https://people.tuandv.id.vn**.

![Trang đăng nhập](img/login.png)

- Nhập **Tài khoản** và **Mật khẩu** do người quản trị cung cấp, rồi bấm **Đăng nhập**.
- Hệ thống nhớ đăng nhập **30 ngày** trên trình duyệt đó.
- Nhập sai 10 lần trong 10 phút thì bị khoá tạm 10 phút.
- Muốn thoát: bấm **Đăng xuất** ở góc phải thanh menu.

Thanh menu: **Tổng quan · Hôm nay · Người · Người lạ · Nghi vấn · Nghi trộm · Thống kê · Xe · Cửa · Cài đặt**.

---

## 3. Tổng quan (dashboard)

Trang mở ra ngay sau khi đăng nhập. Bức tranh chung về người ra vào toà nhà; **tự làm mới mỗi 2 phút**. Dùng ‹ › hoặc ô ngày ở góc phải để xem ngày khác.

![Tổng quan: thẻ số và biểu đồ nhịp ra vào](img/dashboard-top.png)

### 3.1. Hàng thẻ số

| Thẻ | Ý nghĩa |
|---|---|
| **người hôm nay** | Số người khác nhau xuất hiện trong ngày |
| **lượt vào / lượt ra** | Tổng số lượt vào, ra trong ngày |
| **đang ở nhà (ước tính)** | Số người mà lần gần nhất (trong 48 giờ) là đi **vào**. Chỉ là ước tính |
| **người lạ 24 giờ / nghi vấn 24 giờ** | Hiện màu đỏ nếu có, bấm sang trang Người lạ / Nghi vấn để xem |
| **người đã đặt tên** | Đã đặt tên bao nhiêu / tổng số hồ sơ. Càng nhiều người có tên, thống kê càng có ý nghĩa |
| **hệ thống** | Xanh = camera và Telegram đang hoạt động; đỏ = có vấn đề (xem mục 15) |

### 3.2. Nhịp ra vào của toà nhà

![Các biểu đồ nhịp ra vào](img/dashboard-rhythm.png)

- **Vào / ra theo giờ**: cột **xanh** = vào, cột **cam** = ra trong từng giờ. Đường nét đứt là mức trung bình 7 ngày trước, để so hôm nay đông hay vắng hơn bình thường.
- **Giờ đông người trong tuần**: mỗi ô là một giờ của một thứ trong tuần (4 tuần gần nhất), **ô càng đậm càng đông**. Dùng để biết giờ cao điểm.
- **Lượt ra vào mỗi ngày** và **Số người mỗi ngày**: xu hướng 30 ngày.

**Rê chuột lên biểu đồ** (hoặc chạm trên điện thoại) để xem con số cụ thể.

### 3.3. Thói quen từng người

![Dòng thời gian trong ngày và lịch sinh hoạt](img/dashboard-habits.png)

- **Ai ra / vào lúc nào trong ngày**: mỗi hàng là một người.
  - Chấm **xanh** = vào, chấm **cam** = ra.
  - **Vệt cam nhạt** = khoảng thời gian người đó **vắng nhà**.
  - Vạch xanh dương chấm chấm = thời điểm hiện tại.
  - Bấm tên để mở hồ sơ người đó.
- **Lịch sinh hoạt (14 ngày)**:
  - **Giờ đi**: giờ thường ra khỏi nhà lần đầu trong ngày.
  - **Giờ về**: giờ thường về lần cuối trong ngày.
  - **7 ngày qua**: ô xanh = ngày có mặt.

### 3.4. Bất thường, an ninh, xe máy

![Bất thường, an ninh và xe máy](img/dashboard-security.png)

- **Khác thói quen** (cần ≥ 3 ngày dữ liệu của người đó):
  - **Chưa về**: đã quá giờ về thường lệ 1,5 tiếng mà người đó vẫn chưa vào.
  - **Giờ lạ**: xuất hiện vào một giờ chưa từng thấy ở người này.
  - **Vắng lâu**: người hay có mặt mà 2 ngày nay không thấy.
- **Người lạ & nghi vấn (7 ngày)**: danh sách nhanh, bấm để xem chi tiết.
- **Hoạt động ban đêm (23h–5h)**: những ai hay ra vào ban đêm.
- **Độ phủ nhận diện**: xanh = lượt của người đã đặt tên; cam = người chưa đặt tên; xám = chỉ thấy dáng người, không thấy mặt. **Mục tiêu là phần xanh càng lớn càng tốt**: hãy gộp và đặt tên (mục 5).
- **Xe máy**: xe vào/ra theo giờ, xe chưa rõ chủ, xe lâu không thấy.

Chế độ tối tự bật theo cài đặt của máy hoặc điện thoại:

![Tổng quan ở chế độ tối](img/dashboard-dark.png)

---

## 4. Hôm nay

Danh sách từng lượt trong ngày, **mới nhất ở trên**.

![Trang Hôm nay](img/today.png)

Mỗi lượt có: **giờ**, nhãn **Vào** (xanh) / **Ra** (đỏ) / **Không rõ**, tên người (bấm để mở hồ sơ), căn hộ, các camera đã thấy, ảnh mặt, ảnh toàn cảnh, biển số (nếu đọc được). Dùng ‹ › hoặc ô ngày để xem ngày khác.

---

## 5. Người: đặt tên, gộp, tách, huỷ

### 5.1. Danh sách người

![Danh sách người, đang chọn 2 người](img/people.png)

- Mỗi thẻ: ảnh đại diện, vài ảnh mặt, xe của người đó, số lượt, lần gần nhất.
- Người chưa đặt tên hiện là **"Người lạ #số"** (chữ nghiêng, màu nhạt).
- **Nhãn**:

| Nhãn | Nghĩa |
|---|---|
| **Mới** | Lần đầu xuất hiện trong 48 giờ qua |
| **Lạ** | Có lần xuất hiện "lạ" trong 7 ngày (mục 8) |
| **Đêm** | Có ra vào trong khung 23:00–05:00 trong 7 ngày |
| **Quanh quẩn** | Có lượt kéo dài ≥ 5 phút hoặc qua lại camera nhiều lần |

- **Các tab lọc**: Tất cả · Chưa đặt tên · Đã đặt tên · **Giống nhau** · Mới xuất hiện · Cần chú ý (người chưa đặt tên có nhãn Đêm hoặc Quanh quẩn).
- **Tìm kiếm**: gõ tên, căn hộ, số điện thoại, ghi chú, hoặc mã người (ví dụ `#15`).
- Bấm vào **tên** để mở hồ sơ. Bấm vào **ảnh** để xem ảnh to (mục 6).

### 5.2. Đặt tên và thông tin

Mở hồ sơ một người (bấm tên), điền **Tên**, **Căn hộ / tầng**, **Số điện thoại**, **Ghi chú**, rồi bấm **Lưu thông tin**.

![Hồ sơ một người](img/person.png)

**Mẹo:** đặt tên cho người bạn chắc chắn nhận ra trước. Sau đó gộp các thẻ trùng của người đó vào (mục 5.3).

### 5.3. Gộp nhiều thẻ thành một người

Máy có thể tách **một người thành nhiều thẻ "Người lạ"**, nhất là trong những ngày đầu hoặc khi ảnh mờ. Cách gộp:

1. Ở trang **Người**, **tick ô vuông** bên trái các thẻ là cùng một người.
2. Thanh ở đáy màn hình hiện "Đã chọn N". Bấm **Gộp thành 1 người**.

Kết quả gộp:

| Bạn chọn | Kết quả |
|---|---|
| Toàn người lạ | Thành **một người lạ mới** (rồi bạn đặt tên) |
| Có **1 người đã có tên** | Mọi thẻ được gộp **vào người có tên** đó |
| Có **từ 2 người đã có tên** | Hiện hộp thoại **"Gộp vào ai?"** để chọn tên giữ lại. Tên của những người kia được ghi vào ghi chú, sửa lại được nếu chọn nhầm |

![Hộp thoại chọn tên khi gộp 2 người đã có tên](img/people-merge-dialog.png)

**Gộp nhanh bằng tab "Giống nhau":** tab này xếp các thẻ có khuôn mặt giống nhau cạnh nhau theo từng nhóm. Xem ảnh, tick những thẻ đúng là một người, rồi bấm Gộp. Đây chỉ là gợi ý của máy, **luôn xem ảnh trước khi gộp**.

**Gộp từ trang hồ sơ:** mục **"Có thể là cùng một người"** liệt kê các thẻ giống, có nút **Gộp vào người này**. Ngoài ra có ô chọn **"Gộp người này vào:"** để chọn một người bất kỳ.

### 5.4. Sửa khi máy nhận nhầm

Trong hồ sơ, phần **"Ảnh các lượt trong 7 ngày"**:

- **Không phải người này**: tách lượt đó ra thành một người mới (dùng khi máy gộp nhầm 2 người khác nhau).
- **Xoá: nhận nhầm**: xoá lượt đó (dùng khi đó không phải mặt người, ví dụ áo hay túi).

**Xoá ảnh không phù hợp:** ở **Ảnh nhận diện**, tick các ảnh sai (người khác, quá mờ, dính nhiều người), rồi bấm **Xoá ảnh đã chọn**. Ảnh đã xoá không còn được dùng để nhận ra người này, và ảnh tốt tiếp theo được đưa lên thay. Việc này giúp máy nhận diện người đó chính xác hơn về sau.

### 5.5. Huỷ người lạ để thu thập lại

- **Huỷ một người**: cuối trang hồ sơ, nút **Huỷ người lạ (thu thập lại)**.
- **Huỷ nhiều người**: tick ở trang Người rồi bấm **Huỷ người lạ** ở thanh đáy.
- **Làm lại từ đầu**: cuối trang Người có nút **Huỷ tất cả N người lạ**.

Huỷ thì **xoá hồ sơ, ảnh và các lượt** của người lạ đó. Lần sau người đó đi qua, hệ thống thu thập lại từ đầu. **Người đã đặt tên không bị huỷ** bởi các nút hàng loạt; muốn xoá thì dùng nút **Xoá người này** trong hồ sơ.

---

## 6. Xem ảnh to

**Bấm vào bất kỳ ảnh nào** để mở ảnh to:

![Xem ảnh to, có nút phóng to và nút chọn](img/lightbox.png)

| Thao tác | Cách làm |
|---|---|
| Phóng to / thu nhỏ | Nút **+** / **−**, lăn chuột, nháy đúp vào ảnh, hoặc chụm 2 ngón trên điện thoại |
| Về vừa màn hình | Nút **Vừa khung** (hoặc phím `0`) |
| Di chuyển ảnh | **Kéo chuột** hoặc kéo bằng ngón tay |
| Ảnh trước / sau | Nút ‹ › hoặc phím mũi tên trái/phải |
| Đóng | Phím **Esc**, nút **✕**, hoặc bấm vào vùng tối |
| Chọn ảnh để xoá | Nút **Chọn ảnh này** ở dưới (với ảnh có ô tick) |

Ảnh mặt chỉ là ảnh cắt nhỏ, nên phóng to nhiều sẽ thấy vỡ hạt. Đó là giới hạn của camera.

---

## 7. Thống kê ra vào

Chọn **Ngày / Tuần / Tháng / Năm**, rồi dùng ‹ › để lùi hoặc tiến.

**Xem theo ngày**: từng giờ vào (ô xanh) và giờ ra (ô đỏ) của mỗi người.

![Thống kê theo ngày](img/stats.png)

**Xem theo tuần / tháng / năm**: số lượt vào, ra, số ngày có mặt, giờ ra và giờ vào thường lệ.

![Thống kê theo tuần](img/stats-week.png)

Bấm vào tên để mở **Nhật ký ra vào** của người đó (trong hồ sơ, cuối trang). Nhật ký liệt kê **mọi giờ vào và giờ ra theo từng ngày**, kèm giờ đi và giờ về thường lệ. Di chuột lên một giờ để biết camera nào đã thấy.

---

## 8. Người lạ

Người bị coi là "lạ" khi:

- **Quay lại sau từ 10 ngày trở lên** không đến (kể cả người đã có tên), hoặc
- **Xuất hiện lần đầu**. Điều này chỉ tính sau **10 ngày đầu hệ thống chạy** (giai đoạn học), vì trong 10 ngày đó ai cũng là "lần đầu".

![Trang Người lạ trong giai đoạn học](img/strangers.png)

- Mỗi mục có lý do, giờ, hướng, camera và ảnh.
- Bấm **Đã xem** để ẩn mục đã kiểm tra; bấm **Hiện cả mục đã xem** để xem lại.
- Số ngày (mặc định 10) chỉnh trong **Cài đặt**.

---

## 9. Nghi vấn trộm xe

![Trang Nghi vấn](img/suspects.png)

**Không đáng ngờ:**
- Đeo khẩu trang đi xe về rồi lên nhà.
- Đeo khẩu trang từ trong nhà đi ra.

**Đáng ngờ** (được liệt kê):
1. Người **đeo khẩu trang từ ngoài đi VÀO**, rồi trong vòng 45 giây đến 20 phút lại **đi RA**, nhất là khi **dắt theo xe**.
2. Người **đi vào mà không thấy mặt** (mũ bảo hiểm kín, che kín), rồi một người **cùng dáng, cùng quần áo** dắt xe ra.

Mỗi mục có **điểm** (càng cao càng đáng chú ý), các dấu hiệu, ảnh và biển số kèm chủ xe. Nếu có đọc được xe dắt ra, hệ thống **gửi Telegram**.

**Đây là gợi ý để xem lại ảnh, không phải kết luận.** Hãy mở ảnh to, đối chiếu với camera trên app DMSS trước khi làm gì.

### 9b. Nghi trộm (lảng vảng ngoài cửa)

Phát hiện người **loanh quanh, quay đi quay lại ở ngõ/sân trước cửa (kênh 2) mà không vào nhà**. Đây là kiểu "dò đường" trước khi trộm, nhất là vào **giờ vắng**: ngủ trưa 12h–14h và ban đêm 23h–5h (chỉnh trong Cài đặt).

- Các lần đi qua được **ghép theo dáng người và quần áo**, nên vẫn nhận ra cả người không thấy mặt.
- **Không bị liệt kê:** người vào nhà, người từ trong nhà đi ra, và cư dân đã có tên (bị trừ điểm).
- Mỗi mục có: khoảng thời gian, **mức nghi** (Trung bình / Cao), điểm, dấu hiệu (số lần qua lại, số lần đổi hướng, giờ vắng, che mặt), ảnh dáng người.
- Chỉ liệt kê khi có **giờ vắng** hoặc **quay đi quay lại**; người đứng ở sân vào giờ đông (dắt xe, nói chuyện) không bị liệt kê.
- Mức **Cao**: khi người đó đã đi khỏi 5 phút, hệ thống **gửi tin Telegram "👀 NGHI TRỘM"** kèm ảnh. Mức Trung bình chỉ hiện trên trang để bạn xem lại.
- Đây là gợi ý để xem lại ảnh, không phải kết luận. Shipper hay người đợi bạn ở ngõ cũng có thể bị liệt kê.

---

## 10. Xe

![Trang Xe](img/vehicles.png)

- Danh sách biển số đọc được. Mặc định ẩn **xe đỗ** (xe đứng yên một chỗ và xuất hiện cùng nhiều người khác nhau); tick **gồm xe đỗ** để xem cả xe đỗ.
- **Chủ xe**: máy chỉ coi một người là chủ khi thấy họ **chạy xe về rồi dắt vào**, hoặc **dắt ra rồi đi**. Người chỉ dắt xe trong nhà (dọn chỗ) không được tính là chủ.
- **Đặt chủ xe**: chọn người trong ô rồi bấm **Đặt chủ xe**. Lựa chọn của bạn luôn được ưu tiên hơn máy.
- **Sửa biển số**: máy đọc biển hay sai 1–2 ký tự. Sửa trong ô cạnh ảnh rồi bấm **Sửa**. Nếu ảnh không phải biển số, bấm **Xoá**.
- Tìm theo biển: gõ một phần, ví dụ `29L5`.

---

## 11. Cửa (khoá cửa chính)

![Trang Cửa đang tắt](img/door.png)

Tính năng **đang tắt**, vì từ góc camera hiện tại không nhìn thấy chốt khoá ở khe giữa hai cánh cửa. Sau khi chỉnh lại góc camera:

1. Bấm **Bật theo dõi khoá**.
2. Kiểm tra **Vùng ổ khoá**: khung vàng trên ảnh phải bao quanh ổ khoá.
3. Ở **Gắn nhãn ảnh**, bấm đúng trạng thái cho vài ảnh mỗi loại: **Đã khoá / Khép, chưa khoá / Cửa đang mở / Bị che**, cả ban ngày lẫn ban đêm. Có thể gắn nhãn ngay trong popup ảnh to.
4. Khi cửa **khép mà chưa khoá từ 5 phút trở lên**, bạn nhận tin Telegram kèm ảnh và **danh sách người đi qua ngay trước đó** (có thể đã quên khoá).

---

## 12. Cài đặt

![Trang Cài đặt](img/settings.png)

- **Hướng ra / vào của từng camera**: người đi **về phía** camera nghĩa là VÀO hay RA. Đổi xong, mọi lượt cũ được tính lại.
- **Người lạ**: số ngày không đến để coi là người lạ (mặc định 10).
- **Giờ vắng**: các khoảng giờ dùng để chấm điểm Nghi trộm, ví dụ `12:00-14:00,23:00-05:00`.
- **Báo cáo Telegram**: bật/tắt tin người lạ, nghi vấn trộm xe và nghi trộm (lảng vảng).

Bấm **Lưu** sau khi đổi.

---

## 13. Thông báo Telegram

Bot Telegram riêng của toà nhà gửi tin vào chat của người quản lý:

| Tin | Khi nào |
|---|---|
| 🆕 **NGƯỜI LẠ** | Mỗi lần có người lạ (mục 8), kèm ảnh mặt và ảnh toàn cảnh |
| 🚨 **NGHI VẤN TRỘM XE** | Mỗi chuỗi nghi vấn có dắt xe ra (mục 9), kèm ảnh, biển số và chủ xe |
| 👀 **NGHI TRỘM** | Người lảng vảng ngoài cửa **mức Cao** (mục 9b), sau khi họ đi khỏi 5 phút, kèm ảnh dáng người |
| ⚠️ / ✅ **Khoá cửa** | Cửa khép chưa khoá ≥ 5 phút / đã khoá lại (khi tính năng Cửa được bật) |

- Mỗi lượt chỉ báo **một lần**, khoảng 3 phút sau khi lượt đó kết thúc (để có đủ ảnh).
- Mỗi tin có link mở thẳng trang chi tiết trên web.
- Kiểm tra bot: trang **Cửa** → **Gửi thử Telegram**.

---

## 14. Việc nên làm trong tuần đầu

Hệ thống học dần. Một tuần đầu chăm "dọn dữ liệu" thì về sau thống kê và cảnh báo sẽ chính xác:

- [ ] **Mỗi ngày 10–15 phút**: vào **Người**, tab **Chưa đặt tên**. Đặt tên cho người bạn nhận ra.
- [ ] Tab **Giống nhau**: gộp các thẻ trùng của cùng một người.
- [ ] Trong hồ sơ: **xoá ảnh sai** (người khác, mờ, nhiều người) và **tách** các lượt nhận nhầm.
- [ ] Trang **Xe**: sửa biển số đọc sai, **đặt chủ xe** cho xe bạn biết.
- [ ] Huỷ các thẻ rác (không phải người thật, hoặc khách qua một lần mà bạn không cần theo dõi).
- [ ] Theo dõi thẻ **người đã đặt tên** và **độ phủ nhận diện** trên trang Tổng quan: phần xanh càng lớn càng tốt.
- [ ] Sau ~1 tuần: xem **Lịch sinh hoạt** và **Khác thói quen** để nắm thói quen đi về của từng người.
- [ ] Sau 10 ngày: trang **Người lạ** bắt đầu có dữ liệu thật.

---

## 15. Câu hỏi thường gặp và khi gặp sự cố

**Trang web báo lỗi (502 hoặc 504) hoặc không vào được?**
Máy xử lý đang tắt, ngủ, mất mạng, hoặc vừa đổi mạng. Khi máy chạy lại, web tự hoạt động sau vài phút. Máy laptop: **không gập nắp**, cắm sạc. Nếu sau 5 phút vẫn lỗi, nhờ người quản trị khởi động lại hệ thống (lệnh ở cuối mục này).

**Ô "hệ thống" trên Tổng quan có màu đỏ?**
- *Kênh* đỏ: camera không cập nhật quá 3 phút (mất kết nối tới đầu ghi). Thường tự hồi phục; nếu kéo dài, báo người quản trị.
- *Telegram* đỏ: chưa cấu hình bot.

**Không có lượt mới trong khi có người đi qua?**
Kiểm tra trên app DMSS xem đầu ghi có "Trực tuyến" không. Người quay lưng hoặc che kín mặt có thể chỉ được ghi là dáng người, không có hồ sơ khuôn mặt.

**Một người bị tách thành nhiều thẻ?**
Bình thường trong những ngày đầu. Gộp lại theo mục 5.3. Càng gộp và đặt tên nhiều, máy càng nhận đúng.

**Hai người khác nhau bị gộp chung?**
Vào hồ sơ, bấm **Không phải người này** ở các lượt sai, và **xoá ảnh** của người kia trong Ảnh nhận diện.

**Biển số sai?**
Sửa ở trang **Xe**. Máy đọc biển 2 dòng của Việt Nam chưa chính xác, nhất là khi xe ở xa.

**Nhận tin nghi vấn nhưng thực ra là cư dân?**
Mở link trong tin để xem ảnh. Nếu là cư dân chưa có tên, hãy đặt tên cho họ, vì người quen ít bị nghi hơn. Báo người quản trị nếu một kiểu báo nhầm cứ lặp lại.

**Ảnh cũ đâu rồi?**
Ảnh từng lượt được giữ **7 ngày** rồi tự xoá. Ảnh nhận diện (≤ 12 ảnh mỗi người), ảnh biển số và toàn bộ lịch sử ra vào được **giữ lâu dài**.

**Khởi động lại toàn bộ hệ thống** (người quản trị, trên máy xử lý Windows): mở PowerShell bằng **Run as administrator** rồi chạy
```powershell
Restart-Service PeopleMonitor
```
Hoặc khởi động lại cả máy: hệ thống tự chạy lại sau khoảng 1–2 phút, không cần đăng nhập.

---

## 16. Quyền riêng tư

- Ảnh khuôn mặt là **dữ liệu cá nhân nhạy cảm** (Nghị định 13/2023/NĐ-CP, Luật Bảo vệ dữ liệu cá nhân 2025).
- **Không chia sẻ tài khoản** đăng nhập. Chỉ người có trách nhiệm mới được xem.
- **Thông báo cho cư dân** rằng camera của toà nhà có nhận diện khuôn mặt.
- Khi một cư dân yêu cầu xoá dữ liệu của họ: mở hồ sơ, bấm **Xoá người này**.
- Không chụp màn hình hoặc gửi ảnh người khác ra ngoài nếu không cần thiết.
