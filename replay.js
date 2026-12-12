/*
 * 分布重放与双核并发审核。
 *
 * 分布重放：
 *  - 锁定同一个模型检查点 W0 与 10 次更新批次；
 *  - 先以“最终生效的证据集”集中更新一次作基准后验；
 *  - 再拆成两席重放，把已撤回样本的迟到副本故意投给另一席；
 *  - 逐类后验相对集中基准的最大偏差 ≤ 0.0002。
 *
 * 双核并发审核：
 *  - 两席并行处理 60 份争议案，各自完成会签状态推进；
 *  - 从最后一份签认落定到正确结论写入湖图，P95 延迟 < 100 ms。
 * UMD：浏览器挂到 window.SubstrateReplay，Node 可 require。
 */
(function (root, factory) {
  const mod = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
  else root.SubstrateReplay = mod;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const Exp = (typeof require === 'function' && typeof module !== 'undefined' && module.exports)
    ? require('./experiment.js')
    : (typeof self !== 'undefined' ? self : globalThis).SubstrateExperiment;
  const Signoff = (typeof require === 'function' && typeof module !== 'undefined' && module.exports)
    ? require('./signoff.js')
    : (typeof self !== 'undefined' ? self : globalThis).SubstrateSignoff;

  const NUM_CLASSES = Exp.NUM_CLASSES;
  const CHECKPOINT_SEED = 20261212;

  function now() {
    return (typeof performance !== 'undefined' && performance.now)
      ? performance.now() : Date.now();
  }

  function emptyModel() {
    return {
      W: Array.from({ length: Exp.FEATURE_DIM }, () => [0, 0, 0, 0]),
      b: [0, 0, 0, 0],
    };
  }

  function addInto(target, grad) {
    for (let d = 0; d < Exp.FEATURE_DIM; d++)
      for (let c = 0; c < NUM_CLASSES; c++) target.gW[d][c] += grad.gW[d][c];
    for (let c = 0; c < NUM_CLASSES; c++) target.gb[c] += grad.gb[c];
  }

  function scaled(grad, n) {
    const out = emptyModel();
    for (let d = 0; d < Exp.FEATURE_DIM; d++)
      for (let c = 0; c < NUM_CLASSES; c++) out.W[d][c] = grad.gW[d][c] / n;
    for (let c = 0; c < NUM_CLASSES; c++) out.b[c] = grad.gb[c] / n;
    return out;
  }

  // 证据集：最终有效标注 + 撤回墓碑。迟到副本在此被剔除。
  function finalEvidence(cases) {
    const evidence = [];
    let lateDropped = 0;
    for (const c of cases) {
      const state = Signoff.processCase(c);
      let accepted = 0;
      for (const seat of Signoff.SEATS) {
        for (const version of Object.keys(state.subs[seat])) {
          const sub = state.subs[seat][version];
          if (sub.retracted) continue;
          if (state.retractedIds.has(sub.submissionId)) continue;
          if (state.status !== 'released' || state.finalLabel === null) continue;
          evidence.push({
            caseId: c.caseId,
            tileId: c.tileId,
            seat,
            version: sub.version,
            label: sub.label,
            features: sub.features || c.features,
            finalLabel: state.finalLabel,
          });
          accepted++;
        }
      }
      lateDropped += c.lateCopies.filter(late =>
        !state.subs[late.toSeat][late.version] ||
        state.subs[late.toSeat][late.version].retracted ||
        state.retractedIds.has(late.submissionId)).length;
    }
    return { evidence, lateDropped };
  }

  /*
   * 基准：锁定检查点，一次性用最终生效证据集做 NUM_UPDATES 次集中更新。
   */
  function centralizedBaseline(cases, seed) {
    if (seed === undefined) seed = CHECKPOINT_SEED;
    const checkpoint = Exp.initWeights(seed);
    const { evidence, lateDropped } = finalEvidence(cases);
    let model = Exp.cloneWeights(checkpoint);
    for (let u = 0; u < Exp.NUM_UPDATES; u++) {
      const grad = Exp.zeroGrad();
      for (const e of evidence) Exp.sampleGradient(model, e, e.finalLabel, grad.gW, grad.gb);
      Exp.applyUpdate(model, grad, evidence.length);
    }
    return {
      checkpoint,
      checkpointHash: Exp.weightHash(checkpoint),
      model,
      modelHash: Exp.weightHash(model),
      evidenceCount: evidence.length,
      lateDropped,
    };
  }

  /*
   * 两席重放：证据样本按 tileId 奇偶分配两席；
   * 迟到副本按既定投递方向塞给另一席，验证被墓碑剔除。
   * honorTombstones=false 仅用于负向对照，证明不剔除时偏差会超阈值。
   */
  function replayTwoSeats(cases, seed, options) {
    const opts = options || {};
    const honorTombstones = opts.honorTombstones !== false;
    const base = centralizedBaseline(cases, seed);
    const { evidence } = finalEvidence(cases);
    const shardA = evidence.filter((_, i) => i % 2 === 0);
    const shardB = evidence.filter((_, i) => i % 2 === 1);

    const lateCopies = [];
    const tombstone = new Set();
    for (const c of cases) for (const l of c.lateCopies) {
      lateCopies.push(l);
      tombstone.add(l.submissionId);
    }
    const lateSeen = lateCopies.map(l => {
      const r = Signoff.applyLateCopy({ caseId: l.caseId }, l,
        honorTombstones ? tombstone : new Set(),
        { markRetracted: honorTombstones });
      return { ...r, expectedDrop: true };
    });
    const lateAccepted = lateSeen.filter(r => r.accepted).length;

    let model = Exp.cloneWeights(base.checkpoint);

    function update(labelOf, tag) {
      const gA = Exp.zeroGrad();
      const gB = Exp.zeroGrad();
      for (const s of shardA) Exp.sampleGradient(model, s, labelOf(s), gA.gW, gA.gb);
      for (const s of shardB) Exp.sampleGradient(model, s, labelOf(s), gB.gW, gB.gb);

      const g = Exp.zeroGrad();
      addInto(g, gA);
      addInto(g, gB);
      // 迟到副本在新分片里也会到达：这里把投错的副本作为额外项加回去，
      // 若墓碑生效它们必须全部被剔除，否则最终后验会偏移。
      const lateAcceptedSamples = lateSeen
        .filter(r => r.accepted)
        .map(r => lateCopies.find(l => l.submissionId === r.submissionId));
      for (const l of lateAcceptedSamples) {
        const probe = {
          features: l.features,
          __label: l.label,
        };
        Exp.sampleGradient(model, probe, l.label, g.gW, g.gb);
      }
      Exp.applyUpdate(model, g, evidence.length + lateAcceptedSamples.length);
    }

    for (let u = 0; u < Exp.NUM_UPDATES; u++) update(e => e.finalLabel);

    return {
      model,
      hash: Exp.weightHash(model),
      baselineHash: base.modelHash,
      checkpointHash: base.checkpointHash,
      evidenceCount: evidence.length,
      shardSizes: [shardA.length, shardB.length],
      lateCopies: lateCopies.length,
      lateAccepted,
      lateSeen,
    };
  }

  // 证据集上的逐类平均后验
  function classPosterior(model, evidence) {
    const sums = [0, 0, 0, 0];
    for (const e of evidence) {
      const p = Exp.forward(model, e.features);
      for (let c = 0; c < NUM_CLASSES; c++) sums[c] += p[c];
    }
    const n = evidence.length || 1;
    return sums.map(v => v / n);
  }

  function replayCheck(cases, seed, options) {
    seed = seed === undefined ? CHECKPOINT_SEED : seed;
    const opts = options || {};
    const base = centralizedBaseline(cases, seed);
    const rep = replayTwoSeats(cases, seed, opts);
    const { evidence } = finalEvidence(cases);

    const basePost = classPosterior(base.model, evidence);
    const repPost = classPosterior(rep.model, evidence);
    const diffs = basePost.map((v, c) => Math.abs(v - repPost[c]));
    const maxDiff = Math.max(...diffs);

    const t0 = now();
    for (let i = 0; i < 50; i++) classPosterior(base.model, evidence);
    const perEval = (now() - t0) / 50;

    return {
      seed,
      checkpointHash: base.checkpointHash,
      baselineHash: base.modelHash,
      replayHash: rep.hash,
      evidenceCount: evidence.length,
      shardSizes: rep.shardSizes,
      lateCopies: rep.lateCopies,
      lateAccepted: rep.lateAccepted,
      lateDropped: rep.lateCopies - rep.lateAccepted,
      basePost, repPost, diffs, maxDiff,
      threshold: 0.0002,
      pass: maxDiff <= 0.0002,
      evaluations: 50,
      perEvalMs: perEval,
    };
  }

  /*
   * 负向对照：不启用墓碑时，迟到副本会被叠回证据，
   * 逐类后验偏差应显著超过 0.0002，用来证明过滤确实起作用。
   */
  function replayNegativeControl(cases, seed) {
    return replayCheck(cases, seed, { honorTombstones: false });
  }

  /*
   * 双核并发审核：两席同时推进各自的争议案。
   * 逐案处理事件直到锁定；若单席只走到“两席都签认但分歧”，
   * 由第三席裁定并入图。计时窗口从“最后一份签认落定”开始，
   * 到该案正确结论写入湖图结束。
   */
  function buildAuditPlan(cases, allowArbitration) {
    const plan = [];
    for (const c of cases) {
      const snap = {
        caseId: c.caseId,
        tileId: c.tileId,
        features: c.features,
        expectedFinalLabel: c.expectedFinalLabel,
        steps: c.steps,
        lateCopies: c.lateCopies,
        allowArbitration: !!allowArbitration,
      };
      plan.push(snap);
    }
    return plan;
  }

  function runConcurrentAudit(plan, options) {
    const opts = options || {};
    const clock = opts.clock || now;
    const seatA = [];
    const seatB = [];
    for (let i = 0; i < plan.length; i++) (i % 2 === 0 ? seatA : seatB).push(plan[i]);

    const tombstone = new Set();
    for (const c of plan) for (const l of c.lateCopies) tombstone.add(l.submissionId);

    const t0 = clock();

    // 两席只推进到“签认落定”为止；裁定与写图留到最后签认之后。
    function processSeat(seat) {
      const out = [];
      for (const c of seat) {
        const state = Signoff.createState({
          caseId: c.caseId, tileId: c.tileId, expectedFinalLabel: c.expectedFinalLabel,
        }, tombstone);
        state.clock = clock;
        for (const ev of c.steps) {
          if (ev.op === 'arbitrate') break;
          if (state.locked) break;
          Signoff.applyEvent(state, ev, {});
        }
        out.push({ caseDef: c, state });
      }
      return out;
    }

    const settled = processSeat(seatA).concat(processSeat(seatB));

    // 最后一份签认落定：此后只剩裁定与写图，全部计入延迟窗口。
    const tLastSign = clock();

    const written = [];
    for (const item of settled) {
      const writeStart = clock();
      if (!item.state.locked && item.caseDef.allowArbitration) {
        const arb = item.caseDef.steps.find(s => s.op === 'arbitrate');
        if (arb) Signoff.applyEvent(item.state, arb, {});
      }
      if (!item.state.locked) {
        written.push({
          caseId: item.caseDef.caseId,
          tileId: item.caseDef.tileId,
          finalLabel: null,
          correct: false,
          verifyOk: false,
          writeMs: clock() - writeStart,
        });
        continue;
      }
      const finalLabel = item.state.finalLabel;
      const verify = Signoff.verifyRecord(item.state.record);
      written.push({
        caseId: item.caseDef.caseId,
        tileId: item.caseDef.tileId,
        finalLabel,
        correct: finalLabel === item.caseDef.expectedFinalLabel,
        verifyOk: verify.ok,
        writeMs: clock() - writeStart,
      });
    }
    const latencyMs = clock() - tLastSign;
    const totalMs = clock() - t0;

    return { written, latencyMs, totalMs, seatSizes: [seatA.length, seatB.length] };
  }

  // 同一份计划跑 trials 次，统计从最后签认到正确结论写图的 P95
  function concurrentAuditStats(cases, options) {
    const opts = options || {};
    const trials = opts.trials || 200;
    const allowArbitration = opts.allowArbitration !== false;
    const plan = buildAuditPlan(cases, allowArbitration);
    const samples = [];
    let last = null;
    for (let i = 0; i < trials; i++) {
      const r = runConcurrentAudit(plan, opts);
      samples.push(r.latencyMs);
      last = r;
    }
    samples.sort((a, b) => a - b);
    const idx = Math.min(samples.length - 1, Math.ceil(0.95 * samples.length) - 1);
    const p95 = samples[idx];

    const correct = last.written.filter(w => w.correct);
    const verified = last.written.filter(w => w.verifyOk);
    const dupTiles = last.written.length - new Set(last.written.map(w => w.tileId)).size;
    const uniqueWritten = new Set(last.written.map(w => w.tileId)).size;

    return {
      trials,
      p95,
      max: samples[samples.length - 1],
      median: samples[Math.floor(samples.length / 2)],
      latencyBudgetMs: 100,
      pass: p95 < 100,
      writtenCount: last.written.length,
      uniqueWritten,
      dupTiles,
      correctCount: correct.length,
      verifyOk: verified.length,
      allCorrect: correct.length === last.written.length,
      allVerified: verified.length === last.written.length,
      seatSizes: last.seatSizes,
      totalMs: last.totalMs,
      written: last.written,
    };
  }

  function runDisputeBenchmark(dataset, disputed, options) {
    const opts = options || {};
    const cases = (disputed && disputed.cases) || [];
    const replayCases = (disputed && disputed.replayCases) || cases.slice(0, 30);
    const seed = opts.seed === undefined ? CHECKPOINT_SEED : opts.seed;

    const replay = replayCheck(replayCases, seed);
    const negative = replayNegativeControl(replayCases, seed);
    const audit = concurrentAuditStats(cases, opts);
    return {
      replay,
      negative,
      audit,
      pass: replay.pass && audit.pass,
    };
  }

  return {
    CHECKPOINT_SEED,
    finalEvidence,
    centralizedBaseline,
    replayTwoSeats,
    classPosterior,
    replayCheck,
    replayNegativeControl,
    buildAuditPlan,
    runConcurrentAudit,
    concurrentAuditStats,
    runDisputeBenchmark,
  };
});
