import * as tf from "@tensorflow/tfjs";
import type { Frame, Recognition, Sample } from "../types";
import {
  clipUsable,
  describeClip,
  encodeClip,
  FEATURE_COUNT,
  FEATURE_VERSION,
  featureDistance,
  TIME_STEPS,
} from "./features";

import { buildMotionProfile, matchesMotion, motionExtent, prepareMotion, trimMotion, type MotionProfile } from "./motion";

const MODEL_URL = "indexeddb://noi-temporal-v1";
const NEGATIVES = new Set(["NO_SIGN", "__no_sign__"]);
export interface ModelLabel {
  labelId: string;
  label: string;
  samples: number;
  windowMs?: number;
}
export interface ModelSummary {
  recognitionVersion?: 2;
  trainedAt: string;
  labels: ModelLabel[];
  sampleCount: number;
  trainCount: number;
  validationCount: number;
  validationMode: "session" | "clip" | "none";
  validationAccuracy: number | null;
  epochs: number;
  parameters: number;
  backend: string;
  persisted: boolean;
}
export interface TrainProgress {
  epoch: number;
  epochs: number;
  loss: number;
  accuracy: number;
  validationAccuracy?: number;
}
export interface TrainOptions {
  epochs?: number;
  batchSize?: number;
  persist?: boolean;
  seed?: number;
  gestureKinds?: Record<string, "static" | "dynamic">;
}
interface Support {
  center: number[];
  radius: number;
}
export interface ModelMetadata {
  featureVersion: number;
  summary: ModelSummary;
  supports: Support[];
  motionProfiles?: MotionProfile[];
}
export interface DatasetSplit {
  train: Sample[];
  validation: Sample[];
  mode: ModelSummary["validationMode"];
}

/** Never split a clip into train/validation frames. Prefer an entire held-out session. */
export function splitSamples(samples: Sample[]): DatasetSplit {
  const labels = [...new Set(samples.map((s) => s.labelId))];
  const sessions = [
    ...new Set(samples.map((s) => s.sessionId || "__unknown__")),
  ];
  if (sessions.length > 1) {
    // Latest viable complete session is held out, even if it covers only some labels.
    for (const session of sessions.slice().reverse()) {
      const train = samples.filter(
        (s) => (s.sessionId || "__unknown__") !== session,
      );
      const validation = samples.filter(
        (s) => (s.sessionId || "__unknown__") === session,
      );
      if (
        validation.length &&
        labels.every(
          (label) => train.filter((s) => s.labelId === label).length >= 2,
        )
      ) {
        return { train, validation, mode: "session" };
      }
    }
    // If no session can be held out safely, do not pretend a clip split measures
    // cross-session generalization. Gather another session before evaluating.
    return { train: samples.slice(), validation: [], mode: "none" };
  }
  const validationIds = new Set<string>();
  for (const label of labels) {
    const group = samples
      .filter((s) => s.labelId === label)
      .slice()
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (group.length >= 5)
      group
        .slice(-Math.max(1, Math.floor(group.length * 0.2)))
        .forEach((s) => validationIds.add(s.id));
  }
  return {
    train: samples.filter((s) => !validationIds.has(s.id)),
    validation: samples.filter((s) => validationIds.has(s.id)),
    mode: validationIds.size ? "clip" : "none",
  };
}

function buildNetwork(classes: number, seed = 42): tf.Sequential {
  const init = (offset: number) =>
    tf.initializers.glorotUniform({ seed: seed + offset });
  const model = tf.sequential();
  model.add(
    tf.layers.conv1d({
      inputShape: [TIME_STEPS, FEATURE_COUNT],
      filters: 24,
      kernelSize: 5,
      padding: "same",
      activation: "relu",
      kernelInitializer: init(0),
    }),
  );
  model.add(
    tf.layers.conv1d({
      filters: 32,
      kernelSize: 5,
      padding: "same",
      activation: "relu",
      kernelInitializer: init(1),
    }),
  );
  model.add(tf.layers.averagePooling1d({ poolSize: 2, strides: 2 }));
  model.add(
    tf.layers.conv1d({
      filters: 48,
      kernelSize: 5,
      padding: "same",
      activation: "relu",
      kernelInitializer: init(2),
    }),
  );
  // Preserve temporal order. Global averaging alone can confuse reversed motion.
  model.add(tf.layers.flatten());
  model.add(
    tf.layers.dense({
      units: 32,
      activation: "relu",
      kernelInitializer: init(3),
      kernelRegularizer: tf.regularizers.l2({ l2: 0.0001 }),
    }),
  );
  model.add(tf.layers.dropout({ rate: 0.15, seed }));
  model.add(
    tf.layers.dense({
      units: classes,
      activation: "softmax",
      kernelInitializer: init(4),
    }),
  );
  // Passing the optimizer name makes LayersModel own/dispose Adam's slot
  // variables. Passing an external optimizer instance would leak them on retrain.
  model.compile({
    optimizer: "adam",
    loss: "categoricalCrossentropy",
    metrics: ["accuracy"],
  });
  return model;
}

function supportsFor(
  sequences: number[][][],
  samples: Sample[],
  labels: ModelLabel[],
): Support[] {
  const descriptors = sequences.map(describeClip);
  return labels.map((label) => {
    const rows = descriptors.filter(
      (_, i) => samples[i].labelId === label.labelId,
    );
    const center = rows[0].map(
      (_, j) => rows.reduce((sum, row) => sum + row[j], 0) / rows.length,
    );
    const distances = rows
      .map((row) => featureDistance(row, center))
      .sort((a, b) => a - b);
    return {
      center,
      radius: Math.min(
        0.25,
        Math.max(
          0.065,
          distances[Math.floor((distances.length - 1) * 0.9)] * 1.8 + 0.025,
        ),
      ),
    };
  });
}

async function ready() {
  try {
    await tf.ready();
  } catch {
    await tf.setBackend("cpu");
    await tf.ready();
  }
}

export class TemporalClassifier {
  private model: tf.LayersModel | null = null;
  private metadata: ModelMetadata | null = null;
  private training: tf.LayersModel | null = null;
  private importing = false;
  private generation = 0;

  getSummary(): ModelSummary | null {
    return this.metadata?.summary ?? null;
  }

  async load(): Promise<ModelSummary | null> {
    const generation = this.generation;
    await ready();
    let loaded: tf.LayersModel | null = null;
    try {
      loaded = await tf.loadLayersModel(MODEL_URL);
      const data =
        (await loaded.getUserDefinedMetadata()) as unknown as ModelMetadata;
      if (
        data?.featureVersion !== FEATURE_VERSION ||
        loaded.inputs[0].shape[1] !== TIME_STEPS ||
        loaded.inputs[0].shape[2] !== FEATURE_COUNT ||
        !data.summary?.labels?.length ||
        data.supports?.length !== data.summary.labels.length
      ) {
        loaded.dispose();
        return null;
      }
      if (generation !== this.generation) {
        loaded.dispose();
        return this.getSummary();
      }
      this.model?.dispose();
      this.model = loaded;
      this.metadata = data;
      this.metadata.summary.persisted = true;
      this.metadata.summary.backend = tf.getBackend();
      return this.metadata.summary;
    } catch {
      loaded?.dispose();
      return null;
    }
  }

  /** A portable inference-only ZIP, separate from hand-tracker assets and samples. */
  async exportModel(): Promise<Blob> {
    const model = this.model, metadata = this.metadata;
    if (!model || !metadata) throw new Error("Chưa có mô hình để xuất.");
    const { packModelArchive } = await import("./model-archive");
    let artifacts: tf.io.ModelArtifacts | undefined;
    await model.save(tf.io.withSaveHandler(async captured => {
      artifacts = captured;
      return { modelArtifactsInfo: tf.io.getModelArtifactsInfoForJSON(captured) };
    }), { includeOptimizer: false });
    if (!artifacts) throw new Error("Không đọc được trọng số mô hình.");
    return packModelArchive(artifacts, metadata);
  }

  /** Validate a candidate completely before replacing the currently working model. */
  async importModel(file: Blob): Promise<ModelSummary> {
    if (this.training || this.importing) throw new Error("Chờ thao tác mô hình hiện tại hoàn tất.");
    this.importing = true;
    const generation = this.generation;
    let candidate: tf.LayersModel | null = null;
    try {
      const { unpackModelArchive } = await import("./model-archive");
      const { artifacts, metadata } = await unpackModelArchive(file);
      await ready();
      candidate = await tf.loadLayersModel(tf.io.fromMemory(artifacts));
      if (candidate.inputs.length !== 1 || candidate.outputs.length !== 1 ||
          candidate.inputs[0].shape.join(",") !== [null, TIME_STEPS, FEATURE_COUNT].join(",") ||
          candidate.outputs[0].shape.join(",") !== [null, metadata.summary.labels.length].join(",") ||
          candidate.countParams() !== metadata.summary.parameters) throw new Error("Kích thước mô hình không tương thích.");
      const probe = tf.zeros([1, TIME_STEPS, FEATURE_COUNT]);
      let prediction: tf.Tensor | null = null;
      try {
        prediction = candidate.predict(probe) as tf.Tensor;
        const values = Array.from(await prediction.data());
        if (values.length !== metadata.summary.labels.length || !values.every(value => Number.isFinite(value) && value >= 0 && value <= 1) || Math.abs(values.reduce((sum, value) => sum + value, 0) - 1) > .001)
          throw new Error("Mô hình không tạo được dự đoán hợp lệ.");
      } finally { probe.dispose(); prediction?.dispose(); }
      if (generation !== this.generation) throw new Error("Đã hủy nhập mô hình.");
      // Invalidate a pending startup load so it cannot overwrite this import.
      const commitGeneration = ++this.generation;
      metadata.summary.backend = tf.getBackend();
      metadata.summary.persisted = true;
      candidate.setUserDefinedMetadata(metadata as unknown as { [key: string]: object });
      try { await candidate.save(MODEL_URL, { includeOptimizer: false }); }
      catch { metadata.summary.persisted = false; }
      if (commitGeneration !== this.generation) throw new Error("Đã hủy nhập mô hình.");
      const previous = this.model;
      this.model = candidate; this.metadata = metadata; candidate = null;
      previous?.dispose();
      return metadata.summary;
    } finally { candidate?.dispose(); this.importing = false; }
  }

  async train(
    samples: Sample[],
    onProgress: (progress: TrainProgress) => void = () => {},
    options: TrainOptions = {},
  ): Promise<ModelSummary> {
    if (this.training || this.importing) throw new Error("Chờ thao tác mô hình hiện tại hoàn tất.");
    if (new Set(samples.map(s => s.id)).size !== samples.length)
      throw new Error("Dataset có mã mẫu trùng. Sửa dữ liệu trước khi huấn luyện.");
    const invalid = samples.filter(s => !clipUsable(s.frames));
    if (invalid.length) throw new Error(`${invalid.length} mẫu thiếu tracking. Chưa huấn luyện; không tự bỏ mẫu.`);
    const unique = samples;
    const labels: ModelLabel[] = [...new Set(unique.map((s) => s.labelId))]
      .sort()
      .map((labelId) => {
        const rows = unique.filter((s) => s.labelId === labelId);
        if (new Set(rows.map(s => s.label)).size > 1)
          throw new Error(`Nhãn ${labelId} có nhiều tên khác nhau.`);
        if (!options.gestureKinds?.[labelId] && new Set(rows.map(s => s.gestureKind).filter(Boolean)).size > 1)
          throw new Error(`Nhãn ${rows[0].label} có cả tĩnh và động. Chọn lại loại ký hiệu.`);
        return { labelId, label: rows[0].label, samples: rows.length };
      });
    if (labels.length < 2 || labels.some((label) => label.samples < 3))
      throw new Error("Cần ít nhất 2 nhãn, mỗi nhãn 3 video có bàn tay.");
    await ready();
    if (this.importing) throw new Error("Chờ nhập mô hình hoàn tất.");
    const token = ++this.generation;
    const split = splitSamples(unique);
    // Resolve automatic kinds from TRAIN clips before preprocessing. Otherwise
    // selecting Auto and selecting the inferred kind used different pipelines.
    const gestureKinds = Object.fromEntries(labels.map(label => {
      const frames = split.train.filter(s => s.labelId === label.labelId).map(s => trimMotion(s.frames));
      return [label.labelId, options.gestureKinds?.[label.labelId] ?? unique.find(s => s.labelId === label.labelId && s.gestureKind)?.gestureKind ??
        (frames.filter(clip => motionExtent(clip) >= .12).length >= frames.length / 2 ? "dynamic" : "static")];
    })) as Record<string, "static" | "dynamic">;
    const prepared = split.train.map(s => ({ ...s, frames: prepareMotion(s.frames, gestureKinds[s.labelId]) }));
    const trainSequences = prepared.map(s => encodeClip(s.frames));
    // Preserve the entire gesture while changing pace. Never label an unfinished
    // prefix as the complete dynamic word. Validation clips are never augmented.
    const augmented = prepared.flatMap(sample => [.75, 1, 1.25].map(pace => ({
      ...sample, frames: sample.frames.map(frame => ({ ...frame, t: sample.frames[0].t + (frame.t - sample.frames[0].t) * pace })),
    })));
    const labelIndex = (sample: Sample) =>
      labels.findIndex((label) => label.labelId === sample.labelId);
    const encodeLabels = (rows: Sample[]) =>
      rows.map((row) => labels.map((_, i) => Number(i === labelIndex(row))));
    const xs = tf.tensor3d(augmented.map(s => encodeClip(s.frames))),
      ys = tf.tensor2d(encodeLabels(augmented));
    const vx = split.validation.length
      ? tf.tensor3d(split.validation.map((s) => encodeClip(prepareMotion(s.frames, gestureKinds[s.labelId]))))
      : null;
    const vy = split.validation.length
      ? tf.tensor2d(encodeLabels(split.validation))
      : null;
    const model = buildNetwork(labels.length, options.seed);
    this.training = model;
    const epochs = Math.max(1, Math.min(150, Math.round(options.epochs ?? 48)));
    let actualEpochs = 0,
      bestLoss = Infinity,
      stale = 0;
    let bestWeights: tf.Tensor[] = [];
    try {
      await model.fit(xs, ys, {
        epochs,
        batchSize: Math.max(
          1,
          Math.min(32, options.batchSize ?? 8, split.train.length),
        ),
        shuffle: true,
        validationData: vx && vy ? [vx, vy] : undefined,
        callbacks: {
          onEpochEnd: async (epoch, logs) => {
            actualEpochs = epoch + 1;
            const loss = Number(logs?.loss ?? 0),
              valLoss = Number(logs?.val_loss ?? loss);
            if (valLoss < bestLoss - 0.0005) {
              bestLoss = valLoss;
              stale = 0;
              bestWeights.forEach((w) => w.dispose());
              bestWeights = model.getWeights().map((w) => w.clone());
            } else stale++;
            onProgress({
              epoch: actualEpochs,
              epochs,
              loss,
              accuracy: Number(logs?.acc ?? logs?.accuracy ?? 0),
              validationAccuracy:
                logs?.val_acc == null && logs?.val_accuracy == null
                  ? undefined
                  : Number(logs?.val_acc ?? logs?.val_accuracy),
            });
            if (this.generation !== token || (vx && stale >= 10 && epoch >= 15))
              model.stopTraining = true;
            await tf.nextFrame();
          },
        },
      });
      if (this.generation !== token) throw new Error("Đã dừng huấn luyện.");
      if (bestWeights.length) model.setWeights(bestWeights);
      let validationAccuracy: number | null = null;
      if (vx && vy) {
        const evaluated = model.evaluate(vx, vy) as tf.Tensor[];
        validationAccuracy = Number((await evaluated[1].data())[0]);
        evaluated.forEach((t) => t.dispose());
      }
      const summary: ModelSummary = {
        recognitionVersion: 2,
        trainedAt: new Date().toISOString(),
        labels,
        sampleCount: unique.length,
        trainCount: split.train.length,
        validationCount: split.validation.length,
        validationMode: split.mode,
        validationAccuracy,
        epochs: actualEpochs,
        parameters: model.countParams(),
        backend: tf.getBackend(),
        persisted: false,
      };
      const metadata: ModelMetadata = {
        featureVersion: FEATURE_VERSION,
        summary,
        supports: supportsFor(trainSequences, split.train, labels),
        motionProfiles: labels.map(label => buildMotionProfile(prepared.filter(s => s.labelId === label.labelId).map(s => s.frames), gestureKinds[label.labelId])),
      };
      model.setUserDefinedMetadata(
        metadata as unknown as { [key: string]: object },
      );
      if (options.persist !== false) {
        try {
          summary.persisted = true;
          await model.save(MODEL_URL);
        } catch {
          summary.persisted = false;
        }
      }
      this.model?.dispose();
      this.model = model;
      this.metadata = metadata;
      return summary;
    } catch (error) {
      model.dispose();
      throw error;
    } finally {
      this.training = null;
      xs.dispose();
      ys.dispose();
      vx?.dispose();
      vy?.dispose();
      bestWeights.forEach((w) => w.dispose());
    }
  }

  async predict(frames: Frame[], options: { allowStatic?: boolean } = {}): Promise<Recognition> {
    // A concurrent successful import may replace class labels while data() is
    // awaited. Keep this prediction paired with the model's original metadata.
    const model = this.model, metadata = this.metadata;
    if (!model || !metadata)
      return {
        accepted: false,
        reason: "Chưa có mô hình đã huấn luyện.",
        matches: [],
      };
    if (!clipUsable(frames) || !frames.at(-1)?.hands.length)
      return {
        accepted: false,
        reason: "Chưa đủ chuyển động có bàn tay.",
        matches: [],
      };
    const prepared = metadata.motionProfiles ? trimMotion(frames) : frames;
    const sequence = encodeClip(prepared),
      descriptor = describeClip(sequence);
    const distances = metadata.supports.map(support => featureDistance(descriptor, support.center));
    // This is the same support rejection used after classification. If no
    // class can pass it, skip a GPU upload/readback without changing acceptance.
    if (distances.every((distance, i) => distance > metadata.supports[i].radius))
      return { accepted: false, reason: "Khác dữ liệu đã học.", matches: [] };
    const input = tf.tensor3d([sequence]);
    let output: tf.Tensor | null = null;
    try {
      output = model.predict(input) as tf.Tensor;
      const scores = Array.from(await output.data());
      const ranked = metadata.summary.labels
        .map((label, i) => ({
          ...label,
          index: i,
          distance: distances[i],
          score: Math.round(scores[i] * 100),
        }))
        .sort((a, b) => b.score - a.score);
      const top = ranked[0],
        runner = ranked[1];
      let reason = "";
      if (NEGATIVES.has(top.labelId)) reason = "Không có ký hiệu.";
      else if (options.allowStatic === false && metadata.motionProfiles?.[top.index].kind === "static") reason = "Chờ tay ổn định";
      else if (scores[top.index] < .68) reason = "Độ tin cậy thấp.";
      else if (scores[top.index] - scores[runner.index] < .18) reason = "Hai nhãn còn giống nhau.";
      else if (top.distance > metadata.supports[top.index].radius) reason = "Khác dữ liệu đã học.";
      else if (metadata.motionProfiles && !matchesMotion(prepared, metadata.motionProfiles[top.index])) reason = "Chưa khớp chuyển động đầy đủ.";
      const accepted = reason === "";
      return {
        accepted,
        reason: reason || "Dự đoán từ mô hình cá nhân.",
        matches: ranked.slice(0, 3).map(({ index: _index, ...match }) => match),
      };
    } finally {
      input.dispose();
      output?.dispose();
    }
  }

  dispose(): void {
    ++this.generation;
    if (this.training) this.training.stopTraining = true;
    this.model?.dispose();
    this.model = null;
    this.metadata = null;
  }
  async clear(): Promise<void> {
    if (this.training || this.importing) throw new Error("Chờ thao tác model hoàn tất trước khi xóa.");
    this.dispose();
    await ready();
    const models = await tf.io.listModels();
    if (models[MODEL_URL]) await tf.io.removeModel(MODEL_URL);
  }
}
