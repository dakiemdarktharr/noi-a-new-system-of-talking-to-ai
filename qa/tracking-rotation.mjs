import { chromium } from "@playwright/test";
import { writeFile } from "node:fs/promises";

const browser = await chromium.launch({ channel: "msedge", headless: true });
try {
  const page = await browser.newPage();
  await page.goto("http://127.0.0.1:5173", { waitUntil: "networkidle" });
  const report = await page.evaluate(async () => {
    const { extractHand, quaternionDistance } = await import("/src/lib/geometry.ts");
    const photo = await createImageBitmap(await (await fetch("/qa/right_hands.jpg")).blob());
    const results = [];
    for (const config of [{ variant: "lite", recovery: false }, { variant: "full", recovery: false }, { variant: "full", recovery: true }]) {
      const worker = new Worker("/src/workers/hand.worker.ts", { type: "module" });
      const wait = () => new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(Error("Tracker timeout")), 60000);
        worker.onmessage = ({ data }) => { clearTimeout(timeout); data.type.includes("error") ? reject(Error(data.message)) : resolve(data); };
        worker.onerror = event => { clearTimeout(timeout); reject(Error(event.message)); };
      });
      try {
        let response = wait(); worker.postMessage({ type: "init", base: location.origin, ...config }); const ready = await response;
        let reference;
        const frames = [];
        for (let step = 0; step < 24; step++) {
          const angle = step * 15, radians = angle * Math.PI / 180;
          const canvas = new OffscreenCanvas(800, 800), ctx = canvas.getContext("2d");
          ctx.fillStyle = "white"; ctx.fillRect(0, 0, 800, 800);
          ctx.translate(400, 400); ctx.rotate(radians); ctx.drawImage(photo, -360, -191);
          for (let repetition = 0; repetition < 3; repetition++) {
            const bitmap = await createImageBitmap(canvas); response = wait();
            worker.postMessage({ type: "frame", bitmap, t: performance.now() }, [bitmap]); const result = await response;
            if (!step && repetition === 2) reference = result.hands;
            const errors = [];
            if (reference && repetition === 2) {
              const expected = reference.map(hand => ({ ...hand,
                landmarks: hand.landmarks.map(point => ({ ...point,
                  x: .5 + (point.x - .5) * Math.cos(radians) - (point.y - .5) * Math.sin(radians),
                  y: .5 + (point.x - .5) * Math.sin(radians) + (point.y - .5) * Math.cos(radians) })),
                world: hand.world.map(point => ({ ...point,
                  x: point.x * Math.cos(radians) - point.y * Math.sin(radians),
                  y: point.x * Math.sin(radians) + point.y * Math.cos(radians) })),
              }));
              const candidates = result.hands.slice();
              for (const hand of expected) {
                if (!candidates.length) break;
                const distance = candidate => Math.hypot(hand.landmarks[0].x - candidate.landmarks[0].x, hand.landmarks[0].y - candidate.landmarks[0].y);
                candidates.sort((a, b) => distance(a) - distance(b));
                const match = candidates.shift();
                if (distance(match) > .15) continue;
                const first = extractHand(hand, 1), second = extractHand(match, 1);
                if (first && second) errors.push(quaternionDistance(first.quaternion, second.quaternion) * 180 / Math.PI);
              }
            }
            frames.push({ angle, repetition, hands: result.hands.length, ms: result.inferenceMs,
              recoveryRotation: result.recoveryRotation ?? 0, orientationErrorDegrees: errors });
          }
        }
        const times = frames.slice(1).map(frame => frame.ms).sort((a, b) => a - b);
        const angles = frames.filter(frame => frame.repetition === 2);
        const errors = angles.flatMap(frame => frame.orientationErrorDegrees).sort((a, b) => a - b);
        const quantile = (values, fraction) => values[Math.min(values.length - 1, Math.floor(values.length * fraction))] ?? null;
        results.push({ ...config, delegate: ready.delegate, coldMs: frames[0].ms,
          frames: frames.length, angleCases: angles.length, twoHandAngleCases: angles.filter(frame => frame.hands === 2).length,
          steadyMs: { p50: quantile(times, .5), p95: quantile(times, .95) },
          relativeRollErrorDegrees: { p50: quantile(errors, .5), p95: quantile(errors, .95), observations: errors.length }, observations: frames });
      } finally { worker.terminate(); }
    }
    photo.close();
    return { scope: "One public MediaPipe two-hand photograph, image-plane rotations 0..345 degrees in 15-degree steps. Relative orientation consistency against the model's own first frame; NOT absolute 3D accuracy, hidden-finger accuracy or live human signing.", results };
  });
  await writeFile("qa/tracking-rotation-report.json", JSON.stringify(report, null, 2));
  console.log("TRACKING_ROTATION_PASS", JSON.stringify(report.results.map(({ observations, ...summary }) => summary)));
} finally { await browser.close(); }
