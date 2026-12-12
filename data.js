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

  return { SEED, CLASSES, FEATURE_NAMES, buildDataset };
});
