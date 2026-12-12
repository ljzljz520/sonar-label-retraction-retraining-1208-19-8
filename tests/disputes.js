/* 会签机制校验：状态机规则、撤回/迟到副本、可复算记录、分布重放、并发审核 P95。 */
'use strict';

const path = require('path');
const Data = require(path.join(__dirname, '..', 'data.js'));
const Signoff = require(path.join(__dirname, '..', 'signoff.js'));
const Replay = require(path.join(__dirname, '..', 'replay.js'));

const dataset = Data.buildDataset();
const disputed = Data.buildDisputedCases(dataset);
const failures = [];
function check(cond, msg) { if (!cond) failures.push(msg); }

// ---- 1. 争议案规模 ----
check(disputed.count === 60, `争议案应为 60 份，实际 ${disputed.count}`);
check(disputed.replayCount === 30, `重放核对应为 30 格，实际 ${disputed.replayCount}`);
check(new Set(disputed.cases.map(c => c.tileId)).size === 60, '争议案湖格不应重复');

// ---- 2. 会签状态机与可复算记录 ----
let released = 0, arbitrated = 0, lateDropped = 0, verifyOk = 0;
for (const c of disputed.cases) {
  const state = Signoff.processCase(c);
  check(state.locked, `${c.caseId} 未敲定`);
  check(state.finalLabel === c.expectedFinalLabel,
    `${c.caseId} 结论 ${state.finalLabel} 应为 ${c.expectedFinalLabel}`);
  if (!state.locked) continue;
  released++;
  if (state.path === 'arbitrated') arbitrated++;

  const v = Signoff.verifyRecord(state.record);
  check(v.ok, `${c.caseId} 会签记录无法复算`);
  if (v.ok) verifyOk++;

  // 每份记录的敲定事件必须已经发生，记录可独立重放
  check(state.record.events.length === state.applied.length,
    `${c.caseId} 记录事件数与已应用事件数不一致`);

  // 迟到副本必须全部被墓碑挡掉
  for (const l of c.lateCopies) {
    const r = Signoff.applyLateCopy(c, l, new Set(c.retractedSubmissions));
    check(!r.accepted && r.late, `${c.caseId} 迟到副本 ${l.submissionId} 未被剔除`);
    if (!r.accepted) lateDropped++;
  }
}
check(released === 60, `应敲定 60 案，实际 ${released}`);
check(verifyOk === 60, `应复算通过 60 案，实际 ${verifyOk}`);
check(lateDropped === disputed.cases.reduce((a, c) => a + c.lateCopies.length, 0),
  '迟到副本未全部剔除');

// 裁定案应确实走过第三人
check(arbitrated >= 20, `第三人裁定案应 ≥20，实际 ${arbitrated}`);

// ---- 3. 撤回后必须重新签认同一版本 ----
{
  const c = disputed.cases.find(x => x.scenario === 'retract_and_agree');
  const s = Signoff.createState({ caseId: c.caseId, tileId: c.tileId, expectedFinalLabel: c.trueLabel }, c.retractedSubmissions);
  // 手动重放：B 签 v1 后 A 撤回 v1，此时不应放行
  const evs = c.steps.filter(e => !(e.op === 'submit' && e.version === 2) && e.op !== 'sign' || (e.op === 'sign' && e.version === 1));
  for (const e of evs) { if (s.locked) break; Signoff.applyEvent(s, e, {}); }
  check(!s.locked || s.record.path === 'arbitrated', '撤回后未重新签认却放行');
}

// ---- 4. 两席签认不同版本 → 转第三人 ----
{
  const c = disputed.cases.find(x => x.scenario === 'dispute_arbitrate');
  const noArb = { ...c, steps: c.steps.filter(e => e.op !== 'arbitrate') };
  const s = Signoff.processCase(noArb);
  check(!s.locked && s.status === 'disputed', '两席分歧未转裁定状态');
  check(s.record === null, '未裁定前不应生成会签记录');
}

// ---- 5. 分布重放：30 个争议格，逐类后验偏差 ≤ 0.0002 ----
const replay = Replay.replayCheck(disputed.replayCases);
check(replay.lateCopies > 0 && replay.lateAccepted === 0, '重放中迟到副本应全部被剔除');
check(replay.checkpointHash === Replay.centralizedBaseline(disputed.replayCases).checkpointHash,
  '重放未锁定同一检查点');
check(replay.maxDiff <= 0.0002,
  `重放逐类最大偏差 ${replay.maxDiff.toFixed(8)} 超过 0.0002`);

const negative = Replay.replayNegativeControl(disputed.replayCases);
check(negative.lateAccepted === replay.lateCopies, '负向对照应接收全部迟到副本');
check(negative.maxDiff > 0.0002, '负向对照偏差应超阈值，证明过滤是关键');

// ---- 6. 双核并发审核 60 案，P95 < 100 ms ----
const audit = Replay.concurrentAuditStats(disputed.cases, { trials: 500 });
check(audit.writtenCount === 60, `审核应写入 60 案，实际 ${audit.writtenCount}`);
check(audit.uniqueWritten === 60, `写入不应重复，实际唯一 ${audit.uniqueWritten}`);
check(audit.allCorrect, '存在结论写入错误');
check(audit.allVerified, '存在写入时会签记录复算失败');
check(audit.p95 < 100, `并发审核 P95 ${audit.p95.toFixed(3)} ms 超过 100 ms`);

// ---- 7. 确定性 ----
{
  const a = Replay.replayCheck(disputed.replayCases);
  const b = Replay.replayCheck(disputed.replayCases);
  check(a.replayHash === b.replayHash && a.maxDiff === b.maxDiff, '重放结果不确定');
  const sa = Signoff.processCase(disputed.cases[0]);
  const sb = Signoff.processCase(disputed.cases[0]);
  check(sa.record.candidateDigest === sb.record.candidateDigest, '会签记录不确定');
}

// ---- 汇总 ----
console.log(`争议案 ${disputed.count} 份（重放核对 ${disputed.replayCount} 格），` +
  `敲定 ${released} 份，其中第三人裁定 ${arbitrated} 份，迟到副本剔除 ${lateDropped} 份`);
console.log(`会签记录事后复算通过 ${verifyOk}/${released}`);
console.log(`分布重放：锁定检查点 ${replay.checkpointHash}，证据 ${replay.evidenceCount} 条，` +
  `分片 ${replay.shardSizes.join('/')}`);
console.log(`  逐类后验偏差 ${replay.diffs.map(d => d.toFixed(8)).join(' / ')}，` +
  `最大 ${replay.maxDiff.toFixed(8)} ≤ 0.0002 → ${replay.pass ? '通过' : '不通过'}`);
console.log(`  负向对照（不剔除迟到副本）最大偏差 ${negative.maxDiff.toFixed(8)} → 证明过滤有效`);
console.log(`双核并发审核 60 案 × ${audit.trials} 轮：P95 ${audit.p95.toFixed(3)} ms ` +
  `(< 100 ms)，中位 ${audit.median.toFixed(3)} ms，最大 ${audit.max.toFixed(3)} ms，` +
  `结论正确 ${audit.correctCount}/${audit.writtenCount}，复算通过 ${audit.verifyOk}/${audit.writtenCount}`);

if (failures.length) {
  for (const f of failures) console.error('失败：' + f);
  process.exit(1);
}
console.log('全部通过');
