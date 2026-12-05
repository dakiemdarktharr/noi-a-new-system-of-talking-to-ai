/// <reference lib="webworker" />
import { FilesetResolver, HandLandmarker } from "@mediapipe/tasks-vision";
import type { RawHand, Side } from "../types";
import { restoreRotatedHand, type RecoveryRotation } from "../lib/tracking-rotation";
let model: HandLandmarker | null = null;
let recovery: HandLandmarker | null = null;
let makeRecovery: (() => Promise<HandLandmarker>) | undefined;
let recoveryDisabled = false, missingFrames = 0, lastRecoveryAt = -Infinity, recoveryWasFound = false;
let recoveryEnabled = true;
let recoveryAngle: RecoveryRotation = 90;
const rawHands = (result: ReturnType<HandLandmarker["detect"]>): RawHand[] => result.landmarks.map((landmarks, i) => ({
  landmarks, world: result.worldLandmarks[i],
  side: result.handedness[i][0].categoryName as Side, score: result.handedness[i][0].score,
}));
self.onmessage = async (event: MessageEvent) => {
  const data = event.data;
  if (data.type === "init") {
    recoveryEnabled = data.recovery !== false;
    try {
      const files = await FilesetResolver.forVisionTasks(
        data.base + "/vendor/mediapipe",
        true,
      );
      let delegate: "GPU" | "CPU" = "GPU";
      const variant = data.variant === "lite" ? "lite" : "full";
      if (data.delegate === "CPU") delegate = "CPU";
      const options = {
        baseOptions: {
          modelAssetPath: data.base + (variant === "lite" ? "/models/hand_landmarker_lite.task" : "/models/hand_landmarker.task"),
          delegate,
        },
        runningMode: "VIDEO" as const,
        numHands: 2,
        minHandDetectionConfidence: 0.5,
        minHandPresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      };
      try {
        model = await HandLandmarker.createFromOptions(files, options);
      } catch {
        delegate = "CPU";
        model = await HandLandmarker.createFromOptions(files, {
          ...options,
          baseOptions: { ...options.baseOptions, delegate },
        });
      }
      makeRecovery = () => HandLandmarker.createFromOptions(files, {
        ...options, baseOptions: { ...options.baseOptions, delegate }, runningMode: "IMAGE",
      });
      self.postMessage({ type: "ready", delegate, variant, model: variant === "lite" ? "MediaPipe Hands Lite" : "MediaPipe Hands Full" });
    } catch (error) {
      self.postMessage({ type: "error", message: String(error) });
    }
  }
  if (data.type === "frame") {
    const bitmap: ImageBitmap = data.bitmap;
    try {
      if (!model) throw new Error("Model chưa sẵn sàng");
      const started = performance.now();
      let hands = rawHands(model.detectForVideo(bitmap, data.t));
      let recoveryRotation: RecoveryRotation | undefined;
      missingFrames = hands.length ? 0 : missingFrames + 1;
      if (hands.length) recoveryWasFound = false;
      // Bound the extra work while no hand is visible. A separate IMAGE task
      // cannot contaminate VIDEO tracking with rotated crops/timestamps.
      if (!hands.length && missingFrames >= 2 && recoveryEnabled && !recoveryDisabled && makeRecovery && (recoveryWasFound || data.t - lastRecoveryAt >= 180)) {
        lastRecoveryAt = data.t;
        try {
          recovery ??= await makeRecovery();
          const swap = recoveryAngle !== 180;
          const canvas = new OffscreenCanvas(swap ? bitmap.height : bitmap.width, swap ? bitmap.width : bitmap.height);
          const ctx = canvas.getContext("2d")!;
          if (recoveryAngle === 90) ctx.translate(bitmap.height, 0);
          else if (recoveryAngle === 180) ctx.translate(bitmap.width, bitmap.height);
          else ctx.translate(0, bitmap.width);
          ctx.rotate(recoveryAngle * Math.PI / 180); ctx.drawImage(bitmap, 0, 0);
          const recovered = rawHands(recovery.detect(canvas));
          recoveryWasFound = recovered.length > 0;
          if (recoveryWasFound) {
            hands = recovered.map(hand => restoreRotatedHand(hand, recoveryAngle, bitmap.width / bitmap.height));
            recoveryRotation = recoveryAngle;
          } else recoveryAngle = recoveryAngle === 270 ? 90 : (recoveryAngle + 90) as RecoveryRotation;
        } catch { recoveryDisabled = true; }
      }
      self.postMessage({
        type: "result",
        hands,
        recoveryRotation,
        t: data.t,
        inferenceMs: performance.now() - started,
        width: bitmap.width,
        height: bitmap.height,
      });
    } catch (error) {
      self.postMessage({ type: "frame-error", message: String(error) });
    } finally {
      bitmap.close();
    }
  }
};
