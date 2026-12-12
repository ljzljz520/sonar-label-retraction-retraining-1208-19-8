/*
 * 释疑会签状态机。
 * 规则：
 *  - 两位判读人各自提交候选底质样本（标签 + 特征指纹）；
 *  - 会签敲定前允许撤回，撤回后同版本提交的迟到副本一律丢弃；
 *  - 两席签认同一版本（版本号与标签一致）才放行入图；
 *  - 两席都已签认但版本/标签不一致 → 转第三人裁定，裁定后锁定放行；
 *  - 每份记录保存敲定时的候选底质快照与事件前缀，可事后逐位复算。
 * UMD：浏览器挂到 window.SubstrateSignoff，Node 可 require。
 */
(function (root, factory) {
  const mod = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
  else root.SubstrateSignoff = mod;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const SEATS = ['A', 'B'];

  function makeSubmissionId(caseId, seat, version) {
    return `${caseId}:${seat}:v${version}`;
  }

  function clone(v) {
    return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  }

  function stableStringify(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
    const keys = Object.keys(v).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
  }

  function hash(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  function digest(v) {
    return hash(stableStringify(v));
  }

  function now() {
    return (typeof performance !== 'undefined' && performance.now)
      ? performance.now() : Date.now();
  }

  function createState(caseDef, tombstones) {
    return {
      caseId: caseDef.caseId,
      tileId: caseDef.tileId,
      expectedFinalLabel: caseDef.expectedFinalLabel,
      subs: { A: {}, B: {} },
      signatures: { A: null, B: null },
      retractedIds: new Set(tombstones || []),
      applied: [],
      rejected: [],
      status: 'collecting',
      locked: false,
      finalLabel: null,
      path: null,
      record: null,
      clock: null,
    };
  }

  function reject(state, op, reason, extra) {
    state.rejected.push({ op, reason, ...(extra || {}) });
    return { accepted: false, reason, ...(extra || {}) };
  }

  function onSubmit(state, ev) {
    if (SEATS.indexOf(ev.seat) < 0) return reject(state, 'submit', '未知席位');
    const id = ev.submissionId || makeSubmissionId(state.caseId, ev.seat, ev.version);
    const existing = state.subs[ev.seat][ev.version];

    // 已撤回提交的迟到副本：按 submissionId 墓碑直接丢弃，不论投递给哪一席
    if (state.retractedIds.has(id) || ev.retracted === true ||
        (existing && existing.retracted)) {
      return reject(state, 'submit', '已撤回样本的迟到副本，丢弃', {
        late: true, submissionId: id,
      });
    }
    if (existing && existing.label !== ev.label) {
      return reject(state, 'submit', '同版本内容冲突', { submissionId: id });
    }

    state.subs[ev.seat][ev.version] = {
      submissionId: id,
      seat: ev.seat,
      version: ev.version,
      label: ev.label,
      features: clone(ev.features || null),
      deliveredAt: ev.time || null,
      retracted: false,
    };
    return { accepted: true, submissionId: id };
  }

  function onSign(state, ev) {
    if (SEATS.indexOf(ev.seat) < 0) return reject(state, 'sign', '未知席位');
    const sub = state.subs[ev.seat][ev.version];
    if (!sub || sub.retracted || state.retractedIds.has(sub.submissionId)) {
      return reject(state, 'sign', '签认的提交不存在或已撤回', {
        submissionId: sub ? sub.submissionId : null,
      });
    }
    state.signatures[ev.seat] = {
      seat: ev.seat,
      version: ev.version,
      label: sub.label,
      submissionId: sub.submissionId,
      signedAt: ev.time || null,
    };
    evaluate(state, ev);
    return { accepted: true, signature: clone(state.signatures[ev.seat]) };
  }

  function onRetract(state, ev) {
    const id = ev.submissionId || makeSubmissionId(state.caseId, ev.seat, ev.version);
    state.retractedIds.add(id);
    const sub = state.subs[ev.seat] && state.subs[ev.seat][ev.version];
    if (sub) sub.retracted = true;

    // 撤回会作废任何一席对该提交的签认
    for (const seat of SEATS) {
      if (state.signatures[seat] && state.signatures[seat].submissionId === id) {
        state.signatures[seat] = null;
      }
    }
    evaluate(state, ev);
    return { accepted: true, submissionId: id };
  }

  function onArbitrate(state, ev) {
    if (state.status !== 'disputed') {
      return reject(state, 'arbitrate', '两席未出现分歧，无需第三人裁定');
    }
    finalize(state, ev.label, 'arbitrated', ev);
    return { accepted: true, finalLabel: ev.label };
  }

  // 每次签认/撤回后重算会签状态
  function evaluate(state, ev) {
    if (state.locked) return;
    const A = state.signatures.A;
    const B = state.signatures.B;
    if (A && B) {
      if (A.version === B.version && A.label === B.label) {
        finalize(state, A.label, 'dual-sign', ev);
        return;
      }
      state.status = 'disputed';
      return;
    }
    state.status = 'collecting';
  }

  function computeCandidates(state) {
    const out = {};
    for (const seat of SEATS) {
      out[seat] = Object.keys(state.subs[seat])
        .map(v => state.subs[seat][v])
        .filter(s => !s.retracted && !state.retractedIds.has(s.submissionId))
        .sort((a, b) => a.version - b.version)
        .map(s => ({
          version: s.version,
          label: s.label,
          submissionId: s.submissionId,
          featureDigest: digest(s.features),
        }));
    }
    return out;
  }

  function finalize(state, label, path, ev) {
    state.locked = true;
    state.status = 'released';
    state.path = path;
    state.finalLabel = label;
    const candidates = computeCandidates(state);
    state.record = {
      caseId: state.caseId,
      tileId: state.tileId,
      finalLabel: label,
      path,
      status: 'locked',
      settledAt: ev && ev.time ? ev.time : null,
      settledClock: state.clock ? state.clock() : null,
      candidates,
      candidateDigest: digest(candidates),
      signatures: { A: clone(state.signatures.A), B: clone(state.signatures.B) },
      events: clone(state.applied),
      eventCount: state.applied.length,
    };
  }

  function applyEvent(state, event, options) {
    if (state.locked) return { accepted: false, locked: true };
    const ev = event || {};
    state.applied.push(clone(ev));
    switch (ev.op) {
      case 'submit': return onSubmit(state, ev);
      case 'sign': return onSign(state, ev);
      case 'retract': return onRetract(state, ev);
      case 'arbitrate': return onArbitrate(state, ev);
      default:
        return reject(state, ev.op, '未知事件');
    }
  }

  /*
   * 处理一个争议案的事件流。tombstones 模拟共享撤回登记表：
   * 即使撤回到达晚于迟到副本，也能按 submissionId 拒绝。
   */
  function processCase(caseDef, options) {
    const opts = options || {};
    const tombstones = new Set(opts.tombstones || caseDef.retractedSubmissions || []);
    for (const ev of caseDef.steps || []) {
      if (ev.op === 'retract') {
        tombstones.add(ev.submissionId || makeSubmissionId(caseDef.caseId, ev.seat, ev.version));
      }
    }
    const state = createState(caseDef, tombstones);
    state.clock = opts.clock || null;
    for (const ev of caseDef.steps || []) {
      if (state.locked) break;
      applyEvent(state, ev, opts);
    }
    return state;
  }

  // 把已撤回样本的迟到副本投给另一席：走同一套墓碑检查
  function applyLateCopy(caseDef, lateCopy, tombstones, options) {
    const opts = options || {};
    const state = createState(caseDef, tombstones);
    const res = applyEvent(state, {
      op: 'submit',
      submissionId: lateCopy.submissionId,
      seat: lateCopy.toSeat,
      version: lateCopy.version,
      label: lateCopy.label,
      features: lateCopy.features,
      retracted: opts.markRetracted !== false,
      time: lateCopy.deliveredAt,
    }, {});
    return {
      accepted: !!res.accepted,
      late: !!res.late,
      submissionId: lateCopy.submissionId,
      toSeat: lateCopy.toSeat,
    };
  }

  // 事后复算：仅凭记录里的事件前缀重放，得到当时的候选底质
  function verifyRecord(record) {
    if (!record) return { ok: false, reason: '无会签记录' };
    const state = createState({
      caseId: record.caseId,
      tileId: record.tileId,
      expectedFinalLabel: record.finalLabel,
    }, null);
    for (const ev of record.events || []) {
      applyEvent(state, ev, {});
      if (state.locked) break;
    }
    if (!state.locked) return { ok: false, reason: '记录无法复现敲定时刻' };
    const candidates = computeCandidates(state);
    const digestOk = digest(candidates) === record.candidateDigest;
    const finalOk = state.finalLabel === record.finalLabel;
    return {
      ok: digestOk && finalOk,
      candidates,
      digest: digest(candidates),
      finalLabel: state.finalLabel,
      digestOk,
      finalOk,
    };
  }

  return {
    SEATS,
    makeSubmissionId,
    digest,
    stableStringify,
    createState,
    processCase,
    applyEvent,
    applyLateCopy,
    computeCandidates,
    verifyRecord,
    now,
  };
});
