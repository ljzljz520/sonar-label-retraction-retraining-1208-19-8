/* 校验脚本：确定性、逐类差值阈值、重算耗时门槛。 */
'use strict';

const path = require('path');
const Data = require(path.join(__dirname, '..', 'data.js'));
const Exp = require(path.join(__dirname, '..', 'experiment.js'));

const dataset = Data.buildDataset();

// 留出集类别覆盖检查
const cover = [0, 0, 0, 0];
for (const s of dataset.heldout) cover[s.finalLabel]++;
console.log(`留出集 ${dataset.heldout.length} 块，逐类覆盖: ${cover.join('/')}`);
if (cover.some(v => v === 0)) {
  console.error('失败：留出集存在无样本类别');
  process.exit(1);
}

// 对每个可撤回目标跑对照实验
let worst = 0;
let slowest = 0;
for (const c of dataset.changeLog) {
  const r = Exp.runExperiment(dataset, c.tileId);
  worst = Math.max(worst, r.maxDiff);
  slowest = Math.max(slowest, r.recomputeMs);
  console.log(
    `撤回 ${c.tileId}: 最大差值 ${r.maxDiff.toFixed(8)} ` +
    `重算 ${r.recomputeUpdates} 次更新 ${r.recomputeMs.toFixed(3)} ms ` +
    `参考哈希 ${r.refHash} 重训哈希 ${r.retrainedHash}`
  );
  if (!r.pass) {
    console.error(`失败：${c.tileId} 逐类最大差值 ${r.maxDiff} 超过 0.0004`);
    process.exit(1);
  }
  if (!r.timePass) {
    console.error(`失败：${c.tileId} 重算耗时 ${r.recomputeMs} ms 超过 5000 ms`);
    process.exit(1);
  }
}

// 确定性：同一目标连跑两次，权重必须逐位一致
const target = dataset.changeLog[0].tileId;
const a = Exp.runExperiment(dataset, target);
const b = Exp.runExperiment(dataset, target);
const same = JSON.stringify(a.retrained) === JSON.stringify(b.retrained)
  && a.refHash === b.refHash;
console.log(`确定性复跑一致: ${same}`);
if (!same) {
  console.error('失败：两次运行结果不一致');
  process.exit(1);
}

// 耗时余量：连跑 200 次取最差值
let benchWorst = 0;
for (let i = 0; i < 200; i++) {
  const r = Exp.runExperiment(dataset, target);
  benchWorst = Math.max(benchWorst, r.recomputeMs);
}
console.log(`200 次重算最差耗时 ${benchWorst.toFixed(3)} ms（门槛 5000 ms）`);
if (benchWorst > 5000) {
  console.error('失败：重算耗时超门槛');
  process.exit(1);
}

console.log(`全部通过：最差逐类差值 ${worst.toFixed(8)} ≤ 0.0004，最重单次重算 ${slowest.toFixed(3)} ms ≤ 5000 ms`);
