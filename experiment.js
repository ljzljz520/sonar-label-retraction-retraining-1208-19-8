/*
 * 实验核心：锁死初始权重与更新批次的确定性训练，
 * 以及“两进程 + 撤回错标 → 回滚原初值重训”的对照模拟。
 * UMD：浏览器挂到 window.SubstrateExperiment，Node 可 require。
 */
(function (root, factory) {
  const mod = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
  else root.SubstrateExperiment = mod;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const FEATURE_DIM = 6;
  const NUM_CLASSES = 4;
  const LR = 0.5;              // 锁死的学习率
  const NUM_UPDATES = 10;      // 锁死的更新批次数
  const WRONG_LABEL_UPDATES = 4; // 错标生效的更新次数（随后撤回）
  const FEATURE_SCALE = [10, 5, 6, 40, 10, 6]; // 固定特征归一化常量

  function now() {
    return (typeof performance !== 'undefined' && performance.now)
      ? performance.now() : Date.now();
  }

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // 锁死的初始权重：固定种子生成，任何运行都一致
  function initWeights(seed) {
    const rng = mulberry32(seed);
    const W = [];
    for (let d = 0; d < FEATURE_DIM; d++) {
      W.push(Array.from({ length: NUM_CLASSES }, () => (rng() - 0.5) * 0.1));
    }
    return { W, b: [0, 0, 0, 0] };
  }

  function cloneWeights(m) {
    return { W: m.W.map(row => row.slice()), b: m.b.slice() };
  }

  function weightHash(m) {
    // FNV-1a，展示用短哈希，证明两组权重锁定一致
    let h = 0x811c9dc5;
    const s = m.W.flat().concat(m.b).map(v => v.toFixed(12)).join(',');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  function normalize(x) {
    return x.map((v, d) => v / FEATURE_SCALE[d]);
  }

  function forward(model, xRaw) {
    const x = normalize(xRaw);
    const logits = [0, 1, 2, 3].map(c => {
      let s = model.b[c];
      for (let d = 0; d < FEATURE_DIM; d++) s += x[d] * model.W[d][c];
      return s;
    });
    const mx = Math.max(...logits);
    const exps = logits.map(v => Math.exp(v - mx));
    const sum = exps.reduce((a, b) => a + b, 0);
    return exps.map(v => v / sum);
  }

  // 单样本梯度（交叉熵），labelOf 决定该样本本次参与训练的标注
  function sampleGradient(model, sample, labelIdx, gW, gb) {
    const x = normalize(sample.features);
    const p = forward(model, sample.features);
    for (let c = 0; c < NUM_CLASSES; c++) {
      const diff = p[c] - (c === labelIdx ? 1 : 0);
      gb[c] += diff;
      for (let d = 0; d < FEATURE_DIM; d++) gW[d][c] += x[d] * diff;
    }
  }

  function zeroGrad() {
    return {
      gW: Array.from({ length: FEATURE_DIM }, () => [0, 0, 0, 0]),
      gb: [0, 0, 0, 0],
    };
  }

  function applyUpdate(model, grad, n) {
    for (let d = 0; d < FEATURE_DIM; d++)
      for (let c = 0; c < NUM_CLASSES; c++)
        model.W[d][c] -= (LR * grad.gW[d][c]) / n;
    for (let c = 0; c < NUM_CLASSES; c++)
      model.b[c] -= (LR * grad.gb[c]) / n;
  }

  // 参考组：集中训练，直接使用最终有效标注
  function trainCentralized(trainSamples, finalLabelOf, seed) {
    const model = initWeights(seed);
    for (let u = 0; u < NUM_UPDATES; u++) {
      const g = zeroGrad();
      for (const s of trainSamples) sampleGradient(model, s, finalLabelOf(s), g.gW, g.gb);
      applyUpdate(model, g, trainSamples.length);
    }
    return model;
  }

  /*
   * 对照组：同一批样本拆进两个模拟进程（奇偶交错分片）。
   * 错标在训练早期已送达并生效 WRONG_LABEL_UPDATES 次更新；
   * 撤回到达后回滚到原初值 W0，按锁死的批次重算 NUM_UPDATES 次更新。
   * 聚合顺序固定（先进程A后进程B），保证确定性。
   */
  function simulateTwoProcessRetraction(trainSamples, finalLabelOf, wrongLabelOf, seed) {
    const shardA = trainSamples.filter((_, i) => i % 2 === 0);
    const shardB = trainSamples.filter((_, i) => i % 2 === 1);
    const W0 = initWeights(seed);
    const log = [];
    const n = trainSamples.length;

    log.push(`[锁定] 初始权重 W0 哈希 ${weightHash(W0)}，更新批次 ${NUM_UPDATES} 次，lr=${LR}`);
    log.push(`[分片] 进程A 收到 ${shardA.length} 块，进程B 收到 ${shardB.length} 块`);

    function oneUpdate(model, labelOf, tag) {
      const gA = zeroGrad(), gB = zeroGrad();
      for (const s of shardA) sampleGradient(model, s, labelOf(s), gA.gW, gA.gb);
      for (const s of shardB) sampleGradient(model, s, labelOf(s), gB.gW, gB.gb);
      const g = zeroGrad();
      for (let d = 0; d < FEATURE_DIM; d++)
        for (let c = 0; c < NUM_CLASSES; c++)
          g.gW[d][c] = gA.gW[d][c] + gB.gW[d][c];
      for (let c = 0; c < NUM_CLASSES; c++) g.gb[c] = gA.gb[c] + gB.gb[c];
      applyUpdate(model, g, n);
      if (tag) log.push(tag);
    }

    // 阶段一：错标生效，先跑 WRONG_LABEL_UPDATES 次更新
    let model = cloneWeights(W0);
    for (let u = 1; u <= WRONG_LABEL_UPDATES; u++) {
      oneUpdate(model, wrongLabelOf, `[更新 ${u}] 错标生效中：进程A/B 各算本分片梯度，固定顺序聚合`);
    }

    // 阶段二：撤回到达 → 回滚原初值 → 按最终有效标注重算 10 次更新（计时）
    log.push(`[撤回] 错标撤回送达，恢复最终有效标注，回滚至 W0（哈希 ${weightHash(W0)}）`);
    model = cloneWeights(W0);
    const t0 = now();
    for (let u = 1; u <= NUM_UPDATES; u++) {
      oneUpdate(model, finalLabelOf, null);
    }
    const recomputeMs = now() - t0;
    log.push(`[重算] ${NUM_UPDATES} 次更新重算完成，耗时 ${recomputeMs.toFixed(3)} ms`);

    return { model, log, recomputeMs, shardSizes: [shardA.length, shardB.length] };
  }

  function predict(model, sample) {
    const p = forward(model, sample.features);
    let best = 0;
    for (let c = 1; c < NUM_CLASSES; c++) if (p[c] > p[best]) best = c;
    return best;
  }

  // 留出湖格上的逐类 F1
  function perClassF1(model, heldout, finalLabelOf) {
    const tp = [0, 0, 0, 0], fp = [0, 0, 0, 0], fn = [0, 0, 0, 0];
    for (const s of heldout) {
      const pred = predict(model, s);
      const truth = finalLabelOf(s);
      for (let c = 0; c < NUM_CLASSES; c++) {
        if (pred === c && truth === c) tp[c]++;
        else if (pred === c) fp[c]++;
        else if (truth === c) fn[c]++;
      }
    }
    return tp.map((v, c) => {
      const denom = 2 * v + fp[c] + fn[c];
      return denom === 0 ? 1 : (2 * v) / denom;
    });
  }

  function runExperiment(dataset, retractTileId) {
    const finalLabelOf = s => s.finalLabel;
    const wrongLabelOf = s => (s.id === retractTileId
      ? s.versions[0].label   // 早先送达的错标
      : s.finalLabel);

    const reference = trainCentralized(dataset.train, finalLabelOf, dataset.seed);
    const sim = simulateTwoProcessRetraction(dataset.train, finalLabelOf, wrongLabelOf, dataset.seed);

    const refScores = perClassF1(reference, dataset.heldout, finalLabelOf);
    const simScores = perClassF1(sim.model, dataset.heldout, finalLabelOf);
    const diffs = refScores.map((v, c) => Math.abs(v - simScores[c]));
    const maxDiff = Math.max(...diffs);

    return {
      reference, retrained: sim.model,
      refScores, simScores, diffs, maxDiff,
      threshold: 0.0004,
      pass: maxDiff <= 0.0004,
      recomputeMs: sim.recomputeMs,
      recomputeUpdates: NUM_UPDATES,
      timeBudgetMs: 5000,
      timePass: sim.recomputeMs <= 5000,
      log: sim.log,
      refHash: weightHash(reference),
      retrainedHash: weightHash(sim.model),
      shardSizes: sim.shardSizes,
    };
  }

  return {
    FEATURE_DIM, NUM_CLASSES, LR, NUM_UPDATES, WRONG_LABEL_UPDATES,
    initWeights, cloneWeights, weightHash, normalize, forward,
    zeroGrad, sampleGradient, applyUpdate,
    trainCentralized, simulateTwoProcessRetraction,
    perClassF1, predict, runExperiment,
  };
});
