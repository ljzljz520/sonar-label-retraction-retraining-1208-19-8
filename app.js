/* 页面装配：渲染样本表、改动回查、运行对照实验并展示结果。 */
(function () {
  'use strict';

  const { CLASSES, buildDataset } = window.SubstrateData;
  const Exp = window.SubstrateExperiment;

  const dataset = buildDataset();
  const $ = sel => document.querySelector(sel);

  function fmt(v, digits = 6) { return Number(v).toFixed(digits); }

  function renderLockedParams() {
    const w0 = Exp.initWeights(dataset.seed);
    const chips = [
      `初始权重种子 ${dataset.seed}`,
      `W0 哈希 ${Exp.weightHash(w0)}（锁定）`,
      `更新批次 ${Exp.NUM_UPDATES} 次（锁定）`,
      `学习率 ${Exp.LR}`,
      `进程分片 30 / 30（奇偶交错）`,
      `留出湖格 20 块（固定）`,
      `逐类差值阈值 0.0004`,
    ];
    $('#lockedParams').innerHTML = chips.map(c => `<span class="chip">${c}</span>`).join('');
  }

  function renderRetractOptions() {
    const sel = $('#retractTarget');
    sel.innerHTML = dataset.changeLog
      .map(c => `<option value="${c.tileId}">${c.tileId}（${CLASSES[c.from]} → ${CLASSES[c.to]}）</option>`)
      .join('');
  }

  function renderChangeTable() {
    $('#changeTable tbody').innerHTML = dataset.changeLog.map(c => `
      <tr>
        <td>${c.tileId}</td>
        <td>${CLASSES[c.from]}</td>
        <td>${CLASSES[c.to]}</td>
        <td>${c.retractedAt}</td>
        <td>${c.reason}</td>
      </tr>`).join('');
  }

  function renderSamples() {
    const agree = dataset.samples.filter(s => s.reviewStatus === '双判一致').length;
    const stats = [
      `共 80 块`,
      `双判一致 ${agree} 块`,
      `仲裁定标 ${80 - agree} 块`,
      `标注修订 ${dataset.changeLog.length} 块`,
      `训练集 60 / 留出集 20`,
    ];
    $('#sampleStats').innerHTML = stats.map(s => `<span class="stat">${s}</span>`).join('');

    const holdoutIds = new Set(dataset.heldout.map(s => s.id));
    $('#sampleTable tbody').innerHTML = dataset.samples.map(s => {
      const changed = s.hasRetractable;
      const versionText = s.versions
        .map(v => `v${v.version} ${CLASSES[v.label]}`)
        .join(' → ');
      const split = holdoutIds.has(s.id)
        ? '<span class="tag holdout">留出</span>'
        : '<span class="tag train">训练</span>';
      const status = changed
        ? `<span class="tag changed">已修订</span>`
        : `<span class="tag ok">${s.reviewStatus}</span>`;
      const action = changed
        ? `<button class="small" data-retract="${s.id}">撤回错标并重训</button>`
        : '—';
      return `<tr>
        <td>${s.id}</td>
        <td>${CLASSES[s.reviewerA]}</td>
        <td>${CLASSES[s.reviewerB]}</td>
        <td><strong>${CLASSES[s.finalLabel]}</strong></td>
        <td>${status}</td>
        <td>${split}</td>
        <td>${versionText}</td>
        <td>${action}</td>
      </tr>`;
    }).join('');

    document.querySelectorAll('[data-retract]').forEach(btn => {
      btn.addEventListener('click', () => {
        $('#retractTarget').value = btn.dataset.retract;
        runExperiment();
        $('#experiment').scrollIntoView({ behavior: 'smooth' });
      });
    });
  }

  function renderLookup() {
    const input = $('#lookupInput');
    const out = $('#lookupResult');
    function show() {
      const q = input.value.trim().toUpperCase();
      if (!q) { out.innerHTML = ''; return; }
      const s = dataset.samples.find(x => x.id === q);
      if (!s) { out.innerHTML = `<div class="none">未找到湖格 ${q}</div>`; return; }
      const rows = s.versions.map(v =>
        `<li>v${v.version} · ${CLASSES[v.label]} · ${v.time} · ${v.actor} · ${v.note}</li>`).join('');
      const changed = s.hasRetractable ? '（有撤回记录）' : '（无改动）';
      out.innerHTML = `<div><strong>${s.id}</strong> ${changed} 最终有效标注：<strong>${CLASSES[s.finalLabel]}</strong></div>
        <ul class="versions">${rows}</ul>`;
    }
    input.addEventListener('input', show);
  }

  function runExperiment() {
    const retractTileId = $('#retractTarget').value;
    const r = Exp.runExperiment(dataset, retractTileId);

    $('#scoreTable tbody').innerHTML = CLASSES.map((name, c) => `
      <tr>
        <td>${name}</td>
        <td class="num">${fmt(r.refScores[c])}</td>
        <td class="num">${fmt(r.simScores[c])}</td>
        <td class="num">${fmt(r.diffs[c])}</td>
      </tr>`).join('') + `
      <tr>
        <td><strong>最大差值</strong></td><td></td><td></td>
        <td class="num"><strong>${fmt(r.maxDiff)}</strong></td>
      </tr>`;

    const cores = (navigator.hardwareConcurrency || '未知');
    $('#resultSummary').innerHTML = `
      <span class="badge ${r.pass ? 'pass' : 'fail'}">
        逐类最大差值 ${fmt(r.maxDiff)} / 阈值 0.0004 · ${r.pass ? '通过' : '不通过'}</span>
      <span class="badge ${r.timePass ? 'pass' : 'fail'}">
        重算 ${r.recomputeUpdates} 次更新 ${r.recomputeMs.toFixed(3)} ms / 上限 ${r.timeBudgetMs} ms · ${r.timePass ? '通过' : '超时'}</span>
      <span class="badge neutral">撤回目标 ${retractTileId}</span>
      <span class="badge neutral">参考组权重哈希 ${r.refHash}</span>
      <span class="badge neutral">重训权重哈希 ${r.retrainedHash}</span>
      <span class="badge neutral">本机逻辑核数 ${cores}</span>`;

    $('#simLog').textContent =
      [`[撤回目标] ${retractTileId}`, ...r.log,
       `[校验] 参考组权重哈希 ${r.refHash}，重训权重哈希 ${r.retrainedHash}`].join('\n');
  }

  function renderEnv() {
    const cores = (navigator.hardwareConcurrency || '未知');
    $('#envInfo').textContent =
      `运行环境：逻辑核数 ${cores}（性能门槛按 4 核设定：重算 10 次更新 ≤ 5000 ms） · 数据与初始权重由固定种子 ${dataset.seed} 确定性生成`;
  }

  renderLockedParams();
  renderRetractOptions();
  renderChangeTable();
  renderSamples();
  renderLookup();
  renderEnv();
  $('#runBtn').addEventListener('click', runExperiment);
  runExperiment();
})();
