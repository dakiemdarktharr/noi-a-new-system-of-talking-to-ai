# Tracker và bộ nhận diện Nối — 05/12/2026

## Quyết định triển khai

**Web miễn phí:** MediaPipe Hand Landmarker **Full** là mặc định để thu mẫu; Lite vẫn chọn được khi ưu tiên tốc độ. Tracker chạy trong Web Worker. Khi mất tay, detector IMAGE riêng thử ảnh xoay 90°/180°/270° với tần suất giới hạn. Kết quả được đổi ngược về hệ camera gốc, kể cả vector world và tỷ lệ Z của ảnh không vuông. Mỗi mẫu giữ phiên bản tracking và frame dùng recovery. Hình ngón và orientation vẫn là đặc trưng riêng, không chuẩn hóa mất những khác biệt có nghĩa.

**Chuyển động → từ cá nhân:** giữ Temporal CNN nhỏ + DTW, mẫu nền và bộ từ chối unknown. Đây là lựa chọn cho dữ liệu ít, train và infer tại trình duyệt. Trường hợp không lớp nào có thể vượt cổng khoảng cách đặc trưng nay bị loại trước khi gửi tensor lên GPU; điều kiện chấp nhận không được nới lỏng.

Không có bằng chứng một model RGB đơn mắt đo đúng mọi ngón ở mọi góc, nhất là khi ngón bị che hoàn toàn. Model mesh cũng phải dự đoán phần không nhìn thấy. PA-MPJPE sau căn chỉnh không chứng minh orientation tuyệt đối chính xác.

## So sánh tracker

| Model | Điểm phù hợp | Giới hạn quyết định |
|---|---|---|
| MediaPipe Full / Lite | Hai tay, 21 điểm/tay; runtime web chính thức, tọa độ ảnh và world. | Google nêu giới hạn với che khuất, blur và điều kiện khó. Full dùng cho thu mẫu; Lite là tùy chọn tốc độ. |
| WiLoR `--fast` | Detector + mesh, xuất pose/orientation 3D; ứng viên trích lại landmark từ video khó. | PyTorch/CUDA và tài sản MANO theo điều khoản riêng. Chưa có phép đo trên webcam Nối hoặc bản web đã được dự án kiểm chứng. |
| HaMeR / Fast-HaMeR | Mesh 3D; backbone nhỏ và distillation cho đối chứng tốc độ–chất lượng. | Cần MANO. Số đo paper không phải FPS trình duyệt, không có trọng số nghĩa Nối đi kèm. |
| EgoHand v1 / GEM-X | Model mới, xuất pose/shape/camera và hình học SOMA; có xử lý video, tracking và smoothing tùy chọn. | Model card ghi 883,5 triệu tham số, Linux/PyTorch/GPU; benchmark score chưa công bố. Chưa đủ cơ sở gọi là chính xác nhất cho webcam trước mặt hay nhanh nhất. Không chạy suy luận GPU này trên Vercel. |

Nguồn: [Google Hand Landmarker](https://developers.google.com/edge/mediapipe/solutions/vision/hand_landmarker), [model card và giới hạn](https://storage.googleapis.com/mediapipe-assets/Model%20Card%20Hand%20Tracking%20%28Lite_Full%29%20with%20Fairness%20Oct%202021.pdf), [WiLoR](https://github.com/rolpotamias/WiLoR), [HaMeR](https://github.com/geopavlakos/hamer), [Fast-HaMeR](https://github.com/hunainahmedj/Fast-HaMeR), [EgoHand model card](https://huggingface.co/nvidia/EgoHand-v1/raw/main/README.md), [GEM-X](https://github.com/NVlabs/GEM-X).

## Model học chuyển động

| Lựa chọn | Bằng chứng tham khảo | Vai trò cho Nối |
|---|---|---|
| Temporal CNN + DTW hiện tại | TFJS train/infer thật, giữ thứ tự và orientation, kiểm tra đường đi và điểm cuối. | Pilot cá nhân; phải đo trên phiên mới trước khi mở rộng. Không gọi là model tốt nhất mọi dataset. |
| Siformer | Feature isolation, inference thích ứng; paper báo WLASL100 86,50%, LSA64 99,84%. | Đối chứng khi có tập đủ lớn. Mã PyTorch không phải trọng số TFJS đã học nhãn Nối. |
| DSLNet | Paper báo WLASL100 93,70%, WLASL300 89,97%, 46,3 triệu tham số. | Ứng viên độ chính xác; cần xác minh dữ liệu, checkpoint, chia tập và độ trễ. |
| LA-Sign | Paper 2026 báo WLASL2000 64,73% per-instance. Layer dùng chung vẫn chạy qua nhiều vòng. | Ứng viên từ vựng lớn; ít layer riêng không tự đồng nghĩa suy luận nhanh. |
| DSTA-SLR | Đồ thị không gian kết hợp tích chập theo thời gian. | Baseline nghiên cứu khi mở rộng tập dữ liệu. |

Các số thuộc dataset/protocol khác nhau, không phải bảng xếp hạng trên Nối. Chưa có tập test mới để xác định model nhanh nhất và chính xác nhất cho chính người dùng.

Nguồn: [Siformer paper](https://arxiv.org/abs/2503.20436), [mã Siformer](https://github.com/mpuu00001/Siformer), [DSLNet](https://arxiv.org/html/2509.08661v1), [LA-Sign](https://arxiv.org/html/2603.29057v2), [DSTA-SLR](https://aclanthology.org/2024.lrec-main.484/).

## Phép đo đã chạy trên máy phát triển

`node qa/tracking-rotation.mjs`: Windows, Edge, WebGL/GPU, ảnh hai bàn tay công khai của MediaPipe. Xoay ảnh 0–345° mỗi 15°, ba frame/góc, 72 frame/cấu hình. Lite và Full đều có hai tay ở 24/24 góc sau bước ổn định.

| Cấu hình | Frame p50 / p95 | Sai khác orientation tương đối p50 / p95 |
|---|---:|---:|
| Lite, không recovery | 18,7 / 25,8 ms | 2,96 / 6,62° |
| Full, không recovery | 19,6 / 36,6 ms | 3,11 / 4,35° |
| Full, bật recovery | 21,7 / 25,7 ms | 3,11 / 4,35° |

Orientation tham chiếu được tạo từ **dự đoán frame đầu** và phép xoay ảnh đã biết. Đây là độ nhất quán khi xoay trong mặt ảnh, **không phải sai số 3D tuyệt đối**, độ chính xác ngón bị che hoặc người ký nhanh. Recovery không cần kích hoạt trên các frame đã thấy tay; ánh xạ ngược 90/180/270° và ảnh không vuông có unit test riêng. Cold inference khoảng 3,5–4,8 giây trong lần chạy này: chờ camera/model sẵn sàng trước khi thu.

`node qa/motion-recognition.mjs`: ba lớp tổng hợp, ba tốc độ 0,7×/1×/1,3×, 9/9 trường hợp nhận đúng; nửa vòng bị từ chối. Jitter/dropout vẫn phát một từ đúng. Classifier WebGL sau warm-up p50 **12,2 ms**, p95 **13,9 ms**, 30 lượt; replay phát từ sau điểm cuối 280 ms. Phép đo này không gồm camera/tracker và không phải độ chính xác người thật. Model 56.971 tham số; ZIP 214.219 byte. Các lượt benchmark có thể chịu ảnh hưởng tải hệ thống, không dùng để tuyên bố tăng tốc so với lần đo khác.

## Điều kiện trước khi thay model bằng ứng viên lớn

Giữ video gốc và phiên bản tracker. Thu nhiều phiên với các cặp cùng hình ngón/khác hướng, lật lòng–mu, hai tay giao nhau, chuyển động nhanh và động tác ngoài danh mục. Landmark dự đoán không là ground truth cho ngón bị che. Tách toàn bộ phiên hoặc người trước tăng cường dữ liệu; validation chọn model, test riêng để kết luận.

So bằng recall từng lớp, macro-F1, độ đúng trong kết quả được chấp nhận, tỷ lệ chấp nhận, false positive khi nghỉ, độ trễ p50/p95 từ đầu/cuối ký đến chữ và tốc độ nội dung đúng sau sửa lỗi. Chỉ thay model khi cải thiện trên cùng tập giữ riêng và cùng thiết bị. Chưa có bằng chứng Nối nhanh gấp đôi đánh máy.

Colab CLI đã được cân nhắc nhưng host Windows không hỗ trợ native CLI và không có WSL. Đợt này dùng nguồn gốc và kiểm thử trình duyệt; không cấp runtime, không gửi video riêng sang dịch vụ suy luận và không train lại model từ dataset cá nhân.
