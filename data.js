/*
 * 图块样本数据：80 块湖格图块，双人复判底质标注。
 * 全部由固定种子确定性生成，任何环境下数据一致。
 * UMD：浏览器挂到 window.SubstrateData，Node 可 require。
 */
(function (root, factory) {
  const mod = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
  else root.SubstrateData = mod;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const SEED = 20261212;
  const CLASSES = ['泥', '沙', '砾', '岩'];
  const FEATURE_NAMES = ['反向散射均值', '反向散射方差', '纹理熵', '水深', '坡度', '粗糙度'];

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // 各类底质的特征中心（6 维）与噪声幅度
  const CLASS_CENTERS = [
    [2.0, 1.0, 1.5, 30.0, 2.0, 1.0],   // 泥
    [4.5, 1.6, 2.5, 22.0, 3.0, 2.0],   // 沙
    [6.5, 2.6, 3.5, 15.0, 5.0, 3.5],   // 砾
    [8.5, 3.6, 4.5, 10.0, 7.5, 5.0],   // 岩
  ];
  const NOISE = [0.8, 0.4, 0.5, 3.0, 1.0, 0.6];

  function gaussian(rng) {
    // Box-Muller
    const u1 = Math.max(rng(), 1e-12);
    const u2 = rng();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  }

  function pad3(n) { return String(n).padStart(3, '0'); }

  function buildDataset() {
    const rng = mulberry32(SEED);

    // 类别指派：每类 20 块，洗牌后分配，保证留出集各类都有
    const classPool = [];
    for (let c = 0; c < 4; c++) for (let k = 0; k < 20; k++) classPool.push(c);
    for (let i = classPool.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [classPool[i], classPool[j]] = [classPool[j], classPool[i]];
    }

    const samples = [];
    for (let i = 0; i < 80; i++) {
      const label = classPool[i];
      const center = CLASS_CENTERS[label];
      const features = center.map((c, d) => +(c + gaussian(rng) * NOISE[d]).toFixed(4));
      samples.push({
        id: 'LG-' + pad3(i + 1),
        index: i,
        features,
        trueLabel: label,
      });
    }

    // 双人复判：复判人 A/B 各自独立判读，可能不一致 → 仲裁定标
    const reviewRng = mulberry32(SEED ^ 0x9e3779b9);
    for (const s of samples) {
      const a = reviewRng() < 0.90 ? s.trueLabel : Math.floor(reviewRng() * 4);
      const b = reviewRng() < 0.88 ? s.trueLabel : Math.floor(reviewRng() * 4);
      s.reviewerA = a;
      s.reviewerB = b;
      if (a === b) {
        s.finalLabel = a;
        s.reviewStatus = '双判一致';
      } else {
        s.finalLabel = s.trueLabel; // 仲裁以复核真值定标
        s.reviewStatus = '仲裁定标';
      }
      s.versions = [{
        version: 1,
        label: s.finalLabel,
        time: '2026-11-18 10:00',
        actor: '复判组',
        note: '复判结论送达',
      }];
    }

    // 6 块图块带“早先送达的错标 → 复判纠错撤回”的修订历史（均在训练集内）
    const changedIndices = [5, 17, 29, 41, 53, 66];
    const changeLog = [];
    for (const idx of changedIndices) {
      const s = samples[idx];
      const wrong = (s.finalLabel + 1 + (idx % 3)) % 4;
      s.versions = [
        { version: 1, label: wrong, time: '2026-11-18 09:' + (10 + idx % 40), actor: '标注员-林', note: '初标送达（后确认为错标）' },
        { version: 2, label: s.finalLabel, time: '2026-11-21 15:' + (5 + idx % 50), actor: '复判仲裁', note: '双人复判纠错，撤回初标' },
      ];
      s.hasRetractable = true;
      changeLog.push({
        tileId: s.id,
        from: wrong,
        to: s.finalLabel,
        retractedAt: s.versions[1].time,
        reason: '双人复判纠错，撤回早先送达的错标',
      });
    }

    // 固定划分：每 4 块取 1 块进留出集（20 块），其余 60 块训练
    const train = samples.filter(s => s.index % 4 !== 3);
    const heldout = samples.filter(s => s.index % 4 === 3);

    return { samples, train, heldout, changeLog, seed: SEED };
  }

  function pad2(n) { return String(n).padStart(2, '0'); }

  function stamp(step) {
    const hh = 10 + Math.floor(step / 3600);
    const mm = Math.floor((step % 3600) / 60);
    const ss = step % 60;
    return `2026-12-05 ${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`;
  }

  function submissionId(caseId, seat, version) {
    return `${caseId}:${seat}:v${version}`;
  }

  /*
   * 60 个争议案：每案由两位判读人各自提交候选底质，覆盖
   * 直接一致、撤回后一致、直接分歧转裁定、撤回后仍分歧转裁定。
   * 前 30 案标记为 replay，用于锁定检查点的两席重放核对。
   */
  function buildDisputedCases(dataset) {
    const ds = dataset || buildDataset();
    const scenarios = ['retract_and_agree', 'dispute_arbitrate', 'agree', 'retract_then_arbitrate'];

    const mandatory = ds.samples.filter(s => s.reviewerA !== s.reviewerB || s.hasRetractable);
    const mandatoryIds = new Set(mandatory.map(s => s.id));
    const others = ds.samples.filter(s => !mandatoryIds.has(s.id));

    const rng = mulberry32(SEED ^ 0x51ed270b);
    for (let i = others.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [others[i], others[j]] = [others[j], others[i]];
    }

    const replaySamples = mandatory.slice(0, 30).concat(others.slice(0, Math.max(0, 30 - mandatory.length)));
    const extraSamples = others.slice(
      Math.max(0, 30 - mandatory.length),
      Math.max(0, 60 - mandatory.length)
    );
    replaySamples.sort((a, b) => a.index - b.index);
    extraSamples.sort((a, b) => a.index - b.index);

    function makeCase(sample, ordinal, replay) {
      const caseId = 'DC-' + pad3(ordinal + 1);
      const truth = sample.trueLabel;
      const scenario = scenarios[ordinal % scenarios.length];
      const offsets = [1, 2, 3];
      const wrong = (truth + offsets[ordinal % 3]) % 4;
      const wrong2 = (truth + offsets[(ordinal + 1) % 3]) % 4;
      const steps = [];
      let t = 0;
      const push = (op, extra) => {
        steps.push({
          op,
          time: stamp(ordinal * 64 + t),
          ...extra,
        });
        t++;
      };
      const submit = (seat, version, label) => push('submit', {
        seat, version, label,
        features: sample.features.slice(),
      });
      const sign = (seat, version) => push('sign', { seat, version });
      const retract = (seat, version) => push('retract', { seat, version });
      const arbitrate = () => push('arbitrate', {
        arbiter: '第三人-裁定组',
        label: truth,
        reason: scenario === 'dispute_arbitrate'
          ? '两席签认版本内容不一致，转第三人裁定'
          : '撤回后两席仍无法签认同一版本，转第三人裁定',
      });

      if (scenario === 'agree') {
        submit('A', 1, truth);
        submit('B', 1, truth);
        sign('A', 1);
        sign('B', 1);
      } else if (scenario === 'retract_and_agree') {
        submit('A', 1, wrong);
        submit('B', 1, truth);
        sign('B', 1);
        retract('A', 1);
        submit('A', 2, truth);
        submit('B', 2, truth);
        sign('A', 2);
        sign('B', 2);
      } else if (scenario === 'dispute_arbitrate') {
        submit('A', 1, wrong);
        submit('B', 1, truth);
        sign('A', 1);
        sign('B', 1);
        arbitrate();
      } else {
        submit('A', 1, wrong);
        submit('B', 1, truth);
        sign('B', 1);
        retract('A', 1);
        submit('A', 2, wrong2);
        sign('A', 2);
        arbitrate();
      }

      const lateCopies = [];
      for (const step of steps) {
        if (step.op !== 'retract') continue;
        const source = steps.find(s =>
          s.op === 'submit' && s.seat === step.seat && s.version === step.version);
        if (!source) continue;
        lateCopies.push({
          submissionId: submissionId(caseId, step.seat, step.version),
          fromSeat: step.seat,
          toSeat: step.seat === 'A' ? 'B' : 'A',
          tileId: sample.id,
          version: step.version,
          label: source.label,
          features: source.features.slice(),
          retracted: true,
          deliveredAt: step.time,
        });
      }

      return {
        caseId,
        tileId: sample.id,
        sampleIndex: sample.index,
        trueLabel: truth,
        expectedFinalLabel: truth,
        features: sample.features.slice(),
        scenario,
        replay,
        steps,
        lateCopies,
        retractedSubmissions: lateCopies.map(c => c.submissionId),
      };
    }

    const replayCases = replaySamples.map((s, i) => makeCase(s, i, true));
    const extraCases = extraSamples.map((s, i) => makeCase(s, 30 + i, false));
    const cases = replayCases.concat(extraCases);

    return {
      cases,
      replayCases,
      count: cases.length,
      replayCount: replayCases.length,
      scenarios: scenarios.slice(),
    };
  }

  return { SEED, CLASSES, FEATURE_NAMES, buildDataset, buildDisputedCases };
});
