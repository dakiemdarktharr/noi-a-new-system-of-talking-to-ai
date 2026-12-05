# Kho video riêng tư của Nối

Cập nhật 05/12/2026. Production dùng bốn Storage Bucket private trong tài khoản Koisee:

1. [noi-training-clips](https://huggingface.co/buckets/Koisee/noi-training-clips) — kho cũ và dữ liệu điều phối.
2. [noi-training-clips-02](https://huggingface.co/buckets/Koisee/noi-training-clips-02).
3. [noi-training-clips-03](https://huggingface.co/buckets/Koisee/noi-training-clips-03).
4. [noi-training-clips-04](https://huggingface.co/buckets/Koisee/noi-training-clips-04).

## Dung lượng và lưu giữ

[Hugging Face Storage Limits](https://huggingface.co/docs/hub/en/storage-limits) hiện cấp **100 GB private storage cho tài khoản Free**, dùng chung cho model, dataset và bucket. Bốn kho không thành 400 GB. Không bật thanh toán, CDN pre-warming hay tự nâng gói. Hết dung lượng/upload lỗi không kích hoạt xóa video cũ để nhường chỗ.

Video không có TTL hoặc tác vụ xóa theo tuổi. Đóng tab, tắt máy, hết phiên, ngắt kết nối và deploy không gọi xóa video cloud. Chỉ thao tác **Xóa video khỏi kho** đi qua API DELETE. Nút xóa mẫu/dataset trên máy chỉ ảnh hưởng trình duyệt. Không thể cam kết thay nhà cung cấp về chính sách miễn phí hay tính sẵn sàng vô thời hạn.

Mẫu còn **Chờ gửi / Chờ mạng / Chờ kết nối / Cần thử lại** chưa có xác nhận cloud. App ghi IndexedDB bằng transaction durability strict, yêu cầu persistent storage và giữ hàng chờ qua reload. Trình duyệt vẫn có thể mất bản cục bộ nếu người dùng xóa site data. Chờ **Đã lên kho** hoặc xuất ZIP trước khi xóa dữ liệu trình duyệt. Upload lớn không được bảo đảm hoàn tất khi tab đã đóng; mở lại để tiếp tục hàng chờ.

**30 video/nhãn là mục tiêu thu mẫu**, không phải giới hạn lưu hoặc ghi đè vòng. Gói ZIP tối đa 3,5 MB, request tối đa 4 MB để phù hợp serverless. Không suy ra 180.000 clip chắc chắn vừa 100 GB; phải đo kích thước thực tế.

## Giao thức bền vững

Mẫu được ghi cục bộ trước khi gửi. Server xác thực video/landmark, lưu vào kho rồi **tải lại, so kích thước và SHA-256** trước khi trả `verified: true`. Client chỉ ghi Đã lên kho khi ID và cờ xác minh đúng. Lời gọi upload trả thành công đơn thuần chưa đủ.

Mẫu mới dùng `clips/<label>/<id>~<content-digest>.zip`. Nhãn quyết định kho theo quy tắc ổn định; giữ nguyên thứ tự cấu hình. Mọi lần đọc tìm cả bốn kho và đường dẫn cũ `clips/<label>/<id>.zip`; không xóa hoặc di chuyển video cũ. Nội dung khác cùng ID bị từ chối thay vì ghi đè. Writer đồng thời tạo nội dung khác giữ cả hai file và báo xung đột, không chọn ngầm. Retry giống hệt kiểm tra nội dung trước xác nhận.

DELETE phải ghi và đọc lại tombstone trong kho điều phối trước khi xóa các bản video. Tombstone không có TTL, chặn tab cũ upload lại. Retry DELETE tiếp tục thao tác bị ngắt. Sửa nhãn trên máy và bản đã lưu ở kho là hai thao tác riêng; chưa tự đồng bộ sửa nhãn cloud.

## Graph và trạng thái theo thiết bị

Graph, vị trí block và từ riêng dùng workspace trong kho đầu tiên. Bản mới có nguồn bất biến tại `workspace/history/<id>.json`, được đọc lại trước xác nhận. Hệ thống có thể dọn bản sao thuộc chỉ mục đang hoạt động; nguồn history không có TTL hoặc dọn tự động. Hai máy sửa khác nhau vẫn cần chọn bản. Lịch sử bắt đầu từ bản nâng cấp này, không khôi phục các bản cũ đã bị dọn.

Model và lựa chọn kiểu ký hiệu vẫn được lưu trên thiết bị; xuất ZIP model để sao lưu/chuyển máy. Bốn kho không tự biến trọng số cục bộ thành model dùng chung.

## Cấu hình

`NOI_HF_BUCKET` giữ kho cũ. `NOI_HF_BUCKETS` là bốn tên kho theo thứ tự, phân cách dấu phẩy. `NOI_HF_ACCESS_TOKEN` và `NOI_CLOUD_KEY_SHA256` chỉ dùng ở server. Không đưa token vào frontend/Git/log. Cookie HTTPS HttpOnly giữ phiên 30 ngày; hết phiên không xóa dữ liệu. Mã kho chỉ dành cho người quản lý được phép đọc/ghi/xóa.

`GET /api/archive?action=storage` có xác thực kiểm tra quyền đọc từng kho. Unit test bao gồm mất/truncated write, xung đột ID, dữ liệu cũ, bốn kho và tombstone. `npm run test:sync` kiểm tra hàng chờ/reload/offline, graph hai thiết bị và response sai nhãn. Kiểm tra live dùng fixture riêng, không train/đánh giá bằng video người dùng.
