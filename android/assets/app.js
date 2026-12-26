(function () {
  'use strict';

  var STORE_KEY = 'pankscan.v3';
  // 主存储 + 镜像备份 + 未落盘记录日志（三层，详见 load/save）
  var BAK_KEY = 'pankscan.v3.bak';
  var JOURNAL_KEY = 'pankscan.v3.journal';
  var HELP_KEY = 'pankscan.helpSeen';
  var DEFAULT_STATUSES = ['良品', '不良品', '待检'];
  var APP_INFO = {
    name: '盘库助手',
    version: '1.21',
    build: '2026-12-26',
    author: '雨过',
    pkg: 'com.pankscan.app',
    engine: 'ZXing 3.5.3'
  };
  var $ = function (id) { return document.getElementById(id); };

  // 装在 Android APK 里时，保存/分享走原生桥，浏览器里走 Web API
  var bridge = (window.AndroidBridge && typeof window.AndroidBridge.saveFile === 'function')
    ? window.AndroidBridge : null;
  // APK 提供了原生扫码接口时，扫码头改用原生相机
  var nativeScan = !!(bridge && typeof bridge.startScan === 'function');
  var resumeScan = false;

  function fileToBase64(file) {
    return new Promise(function (resolve, reject) {
      var rd = new FileReader();
      rd.onload = function () {
        var s = String(rd.result);
        resolve(s.slice(s.indexOf(',') + 1));
      };
      rd.onerror = reject;
      rd.readAsDataURL(file);
    });
  }

  function seedParts() {
    var src = window.PARTS_DEFAULT || [];
    return src.map(function (p) { return { code: p.code, name: p.name }; });
  }

  function partKey(p) { return (p.code || '') + '\u0001' + (p.name || ''); }

  function defaults() {
    return {
      parts: seedParts(),
      statuses: DEFAULT_STATUSES.slice(),
      records: [],
      current: { warehouse: '', pallet: '', part: '', name: '', status: '良品' },
      opts: { qr: false, dedupe: true, sound: true, vibe: true, stripPrefix: true, keepAwake: true }
    };
  }

  function parseStore(raw) {
    if (!raw) return null;
    try {
      var s = JSON.parse(raw);
      return (s && typeof s === 'object') ? s : null;
    } catch (e) { return null; }
  }

  function shapeStore(s, d) {
    return {
      parts: Array.isArray(s.parts) ? s.parts : d.parts,
      statuses: (Array.isArray(s.statuses) && s.statuses.length) ? s.statuses : d.statuses,
      records: Array.isArray(s.records) ? s.records.filter(function (r) { return r && r.sn; }).map(function (r) {
        if (typeof r.warehouse !== 'string') r.warehouse = '';
        return r;
      }) : [],
      current: (function () {
        var cur = Object.assign({}, d.current, s.current || {});
        if (typeof cur.warehouse !== 'string') cur.warehouse = '';
        return cur;
      })(),
      opts: Object.assign({}, d.opts, s.opts || {})
    };
  }

  /** 启动时恢复出来的数据量，界面起来后提示一句 */
  var bootRecovery = { backup: 0, journal: 0 };

  /**
   * 载入本机数据，三层兜底：
   *   1) 主存储 pankscan.v3
   *   2) 主存储被截断 / 不是合法 JSON / 读不出 → 退回镜像备份 pankscan.v3.bak
   *   3) 上次写主存储失败时留下的日志 pankscan.v3.journal → 把漏掉的记录补回来
   */
  function load() {
    var d = defaults();
    var mainObj = null;
    try { mainObj = parseStore(localStorage.getItem(STORE_KEY)); } catch (e) {}
    var st;
    if (mainObj) {
      st = shapeStore(mainObj, d);
    } else {
      var bakObj = null;
      try { bakObj = parseStore(localStorage.getItem(BAK_KEY)); } catch (e) {}
      if (bakObj) {
        st = shapeStore(bakObj, d);
        bootRecovery.backup = st.records.length;
      } else {
        st = d;
      }
    }
    try {
      var j = parseStore(localStorage.getItem(JOURNAL_KEY));
      if (j && Array.isArray(j.records) && j.records.length) {
        var ids = {}, sns = {};
        st.records.forEach(function (r) {
          if (r.id) ids[r.id] = 1;
          sns[(r.warehouse || '') + '\u0001' + (r.pallet || '') + '\u0001' + r.sn] = 1;
        });
        var added = 0;
        j.records.forEach(function (r) {
          if (!r || !r.sn) return;
          if (r.id && ids[r.id]) return;
          if (sns[(r.warehouse || '') + '\u0001' + (r.pallet || '') + '\u0001' + r.sn]) return;
          st.records.push(r);
          added++;
        });
        bootRecovery.journal = added;
      }
    } catch (e) {}
    return st;
  }

  var state = load();
  var uid = 1;

  // 名称里通常自带料号前缀（DSK05台式机5代），显示/导出时可按需去掉
  function shortName(code, name) {
    name = name || '';
    if (!state.opts || state.opts.stripPrefix === false) return name;
    if (code && name.indexOf(code) === 0) return name.slice(code.length).trim();
    return name;
  }

  /** 已经确认写进主存储的记录 id；主存储写失败时靠它算出还没落盘的记录 */
  var lastGoodIds = {};
  var saveBroken = false;

  function writeVerified(key, val) {
    try {
      localStorage.setItem(key, val);
      // 写完立刻读回来核对：写入被截断、静默失败都能当场发现
      return localStorage.getItem(key) === val;
    } catch (e) {
      return false;
    }
  }

  function idMapOf(json) {
    var m = {};
    try {
      var o = JSON.parse(json);
      (o.records || []).forEach(function (r) { if (r && r.id) m[r.id] = 1; });
    } catch (e) {}
    return m;
  }

  /** 保存状态显示：计数卡片里的「已自动保存 时:分:秒」+ 失败时的常驻红色横幅 */
  function markSaved(ok, pending, journalOk) {
    var st = $('saveState');
    if (st) {
      if (ok) {
        var d = new Date();
        st.textContent = '已自动保存 ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
        st.className = 'cc-save ok';
      } else {
        st.textContent = journalOk === false
          ? '保存失败，内存里暂存 ' + pending + ' 条'
          : '保存失败，已暂存 ' + pending + ' 条';
        st.className = 'cc-save bad';
      }
    }
    var w = $('saveWarn');
    if (w) {
      if (ok) {
        w.hidden = true;
      } else {
        w.hidden = false;
        var t = $('saveWarnText');
        if (t) {
          t.textContent = journalOk === false
            ? '本机存储已满，最新记录没保存下来！请立即导出备份并清理空间。'
            : '本机存储已满，最新 ' + pending + ' 条暂存在日志里，请尽快导出备份并清理空间。';
        }
      }
    }
  }

  /**
   * 落盘。每次改动立即写、写完读回核对，不设延迟保存的窗口：
   *  - 成功：主存储 + 镜像备份都写，清掉未落盘日志，界面显示保存时间
   *  - 失败（多为配额满）：把还没进主存储的记录写进日志，常驻红色横幅提醒，
   *    下次启动自动补回；绝不静默丢数据
   */
  function save() {
    var json = null;
    try { json = JSON.stringify(state); } catch (e) {}
    var ok = false;
    if (json != null) {
      ok = writeVerified(STORE_KEY, json);
      if (!ok) {
        // 空间挤爆时先腾出旧备份再试一次
        try { localStorage.removeItem(BAK_KEY); } catch (e) {}
        ok = writeVerified(STORE_KEY, json);
      }
    }
    if (ok) {
      writeVerified(BAK_KEY, json);
      try { localStorage.removeItem(JOURNAL_KEY); } catch (e) {}
      lastGoodIds = idMapOf(json);
      saveBroken = false;
      markSaved(true);
    } else {
      var orphans = [];
      state.records.forEach(function (r) { if (!lastGoodIds[r.id]) orphans.push(r); });
      var journalOk = true;
      if (orphans.length) {
        var jj = JSON.stringify({ rev: Date.now(), records: orphans });
        journalOk = writeVerified(JOURNAL_KEY, jj);
        if (!journalOk) {
          try { localStorage.removeItem(BAK_KEY); } catch (e) {}
          try { localStorage.removeItem(JOURNAL_KEY); } catch (e) {}
          journalOk = writeVerified(JOURNAL_KEY, jj);
        }
      } else {
        try { localStorage.removeItem(JOURNAL_KEY); } catch (e) {}
      }
      saveBroken = true;
      markSaved(false, orphans.length, journalOk);
    }
    syncSnHint();
    return ok;
  }

  /* ---------- 通用 UI ---------- */

  var toastTimer = null;
  function toast(msg, ms) {
    var el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, ms || 1600);
  }

  /** 带一个按钮的 toast，用于「刚刚删掉的那条还能捡回来」 */
  function toastAction(msg, label, fn, ms) {
    var el = $('toast');
    el.innerHTML = '';
    var t = document.createElement('span');
    t.textContent = msg;
    el.appendChild(t);
    var b = document.createElement('button');
    b.className = 'undo';
    b.textContent = label;
    b.addEventListener('click', function () {
      el.classList.remove('show');
      clearTimeout(toastTimer);
      fn();
    });
    el.appendChild(b);
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.classList.remove('show');
      toastTimer = setTimeout(function () { el.innerHTML = ''; }, 400);
    }, ms || 5000);
  }

  /* 弹窗栈：返回键先收最上面一层。原生那边据此决定是关弹窗还是问「退出」，
     不然只是打开「操作说明」看一眼，按返回就把程序退掉了。 */
  var modalStack = [];
  function syncModalFlag() {
    try {
      if (bridge && typeof bridge.setModalOpen === 'function') {
        bridge.setModalOpen(modalStack.length > 0);
      }
    } catch (e) {}
  }
  window.__backToClose = function () {
    var fn = modalStack[modalStack.length - 1];
    if (!fn) return false;
    fn();
    return true;
  };

  function dialog(opts) {
    var mask = document.createElement('div');
    mask.className = 'modal-mask';
    var box = document.createElement('div');
    box.className = 'modal';
    if (opts.title) {
      var h = document.createElement('h3');
      h.textContent = opts.title;
      box.appendChild(h);
    }
    if (opts.sub) {
      var s = document.createElement('p');
      s.className = 'sub';
      s.textContent = opts.sub;
      box.appendChild(s);
    }
    var body = document.createElement('div');
    body.className = 'body';
    if (typeof opts.body === 'string') body.innerHTML = opts.body;
    else if (opts.body) body.appendChild(opts.body);
    box.appendChild(body);
    var foot = document.createElement('div');
    foot.className = 'foot';
    var closed = false;
    function close(val) {
      if (closed) return;
      closed = true;
      var i = modalStack.indexOf(close);
      if (i >= 0) modalStack.splice(i, 1);
      syncModalFlag();
      mask.remove();
      if (opts.onClose) opts.onClose(val);
    }
    (opts.buttons || []).forEach(function (b) {
      var btn = document.createElement('button');
      btn.className = 'btn ' + (b.cls || '');
      btn.textContent = b.label;
      if (b.disabled) btn.disabled = true;
      btn.addEventListener('click', function () {
        if (b.onClick && b.onClick() === false) return;
        close(b.value === undefined ? null : b.value);
      });
      foot.appendChild(btn);
    });
    box.appendChild(foot);
    mask.appendChild(box);
    mask.addEventListener('click', function (e) { if (e.target === mask) close(null); });
    $('modalRoot').appendChild(mask);
    modalStack.push(close);
    syncModalFlag();
    return { mask: mask, box: box, body: body, close: close };
  }

  function textDialog(cfg) {
    return new Promise(function (resolve) {
      var wrap = document.createElement('div');
      var input = document.createElement('input');
      input.type = 'text';
      input.value = cfg.value || '';
      input.placeholder = cfg.placeholder || '';
      if (cfg.upper) input.setAttribute('autocapitalize', 'characters');
      wrap.appendChild(input);
      if (cfg.suggestions && cfg.suggestions.length) {
        var box = document.createElement('div');
        box.className = 'sugg';
        cfg.suggestions.slice(-10).forEach(function (v) {
          var c = document.createElement('button');
          c.className = 'chip';
          c.type = 'button';
          c.textContent = v;
          c.addEventListener('click', function () { input.value = v; });
          box.appendChild(c);
        });
        wrap.appendChild(box);
      }
      dialog({
        title: cfg.title,
        sub: cfg.sub,
        body: wrap,
        buttons: [
          { label: '取消', value: null },
          {
            label: '确定', cls: 'primary', value: 'ok',
            onClick: function () { if (!input.value.trim()) { input.focus(); return false; } }
          }
        ],
        onClose: function (v) {
          resolve(v === 'ok' ? input.value.trim() : null);
        }
      });
      setTimeout(function () { input.focus(); try { input.select(); } catch (e) {} }, 150);
    });
  }

  function confirmDialog(title, sub, okLabel, danger) {
    return new Promise(function (resolve) {
      dialog({
        title: title,
        sub: sub,
        buttons: [
          { label: '取消', value: null },
          { label: okLabel || '确定', cls: danger ? 'danger' : 'primary', value: 'ok' }
        ],
        onClose: function (v) { resolve(v === 'ok'); }
      });
    });
  }

  /* ---------- 操作说明 / 关于 ---------- */

  var HELP_HTML = ''
    + '<div class="help">'
    + '<p class="lead">盘库按「库房 + 栈板 + 料号」记，作业分五步。</p>'
    + '<ol class="steps">'
    + '<li><b>开始扫描</b><span>点「开始扫描」先选：<b>继续扫描</b>沿用上次的库房、栈板、料号，在原有记录上追加；<b>新建扫描</b>重新填写库房、栈板、料号和名称，确认后直接开始扫。</span></li>'
    + '<li><b>核对库房 / 栈板 / 料号</b><span>首页顶部三栏显示当前库房、栈板、料号，可随时点击切换或新建。同一栈板编码在不同库房下互不影响。</span></li>'
    + '<li><b>连续扫码</b><span>把条码放进取景框中央，对准即出码，不用反复点击。默认只记录同一库房、同一栈板下不重复的 SN。扫码界面顶部同时显示当前栈板和当前料号的已扫条数，点库房、栈板或料号卡片能当场切换或新建；网页版扫到一半点「暂停扫码」会停住，再点「继续扫码」恢复。</span></li>'
    + '<li><b>核对明细</b><span>到「明细」页，记录按「库房 + 栈板」分组。点某条 SN 可以改库房/料号/名称/状态；右侧 × 删除后 5 秒内可撤销；每个卡片右上角能改名、单独导出、整板删除。</span></li>'
    + '<li><b>导出表格</b><span>到「设置」→「导出 Excel」，得到与模板同列序的表格（库房编码 / 栈板编码 / 状态 / 料号 / 名称 / SN），可保存到手机或直接分享。</span></li>'
    + '</ol>'
    + '<h4>提示音</h4>'
    + '<ul class="dots">'
    + '<li><b>单声短响</b>：记录成功，可接着扫下一个</li>'
    + '<li><b>连续三声</b>：重复 SN 被跳过，或还没设置库房 / 栈板 / 料号</li>'
    + '<li>扫描过程中，取景框下方的文字同步显示上一次的结果与码制</li>'
    + '</ul>'
    + '<h4>扫码要点</h4>'
    + '<ul class="dots">'
    + '<li>距离 10~25cm，条码占取景框一半宽度时最稳</li>'
    + '<li>塑封、亚银标签反光时，稍微侧一点角度避开灯管直射</li>'
    + '<li>现场以 Code 128 为主，其他码制会自动尝试</li>'
    + '</ul>'
    + '<h4>数据安全</h4>'
    + '<ul class="dots">'
    + '<li>记录只存在本机，不上传服务器</li>'
    + '<li>换手机、清理数据前，先在「导出与备份」里保存一份</li>'
    + '</ul>'
    + '</div>';

  function showHelp() {
    dialog({
      title: '操作说明',
      sub: '简版流程，约一分钟看完',
      body: HELP_HTML,
      buttons: [{ label: '知道了', cls: 'primary', value: 'ok' }]
    });
    try { localStorage.setItem(HELP_KEY, '1'); } catch (e) {}
  }

  function showAbout() {
    var rows = [
      ['版本', 'V' + APP_INFO.version + '（build ' + APP_INFO.build + '）'],
      ['作者', APP_INFO.author],
      ['形态', bridge ? 'Android 应用' : '网页版（可加到桌面）'],
      ['扫码引擎', APP_INFO.engine]
    ];
    if (bridge) rows.splice(2, 0, ['包名', APP_INFO.pkg]);
    var kv = rows.map(function (r) {
      return '<li><span>' + r[0] + '</span><b>' + r[1] + '</b></li>';
    }).join('');
    var body = ''
      + '<div class="about">'
      + '<div class="logo">'
      + '<svg width="36" height="26" viewBox="0 0 36 26" fill="none" aria-hidden="true">'
      + '<rect x="0" y="0" width="3" height="26" fill="#fff"/>'
      + '<rect x="5" y="0" width="1.6" height="26" fill="#fff"/>'
      + '<rect x="8.6" y="0" width="3.6" height="26" fill="#fff"/>'
      + '<rect x="14.2" y="0" width="1.4" height="26" fill="#fff"/>'
      + '<rect x="17.4" y="0" width="2.4" height="26" fill="#fff"/>'
      + '<rect x="21.6" y="0" width="1.4" height="26" fill="#fff"/>'
      + '<rect x="24.8" y="0" width="3.4" height="26" fill="#fff"/>'
      + '<rect x="30" y="0" width="1.4" height="26" fill="#fff"/>'
      + '<rect x="33" y="0" width="3" height="26" fill="#fff"/>'
      + '</svg>'
      + '</div>'
      + '<div class="aname">' + APP_INFO.name + '</div>'
      + '<div class="aver">扫码盘库 · 离线可用 · 一键导出 Excel</div>'
      + '<ul class="kv">' + kv + '</ul>'
      + '<p class="copy">数据仅保存在本机，不上传任何服务器。<br>© 2026 ' + APP_INFO.author + '　保留所有权利</p>'
      + '</div>';
    dialog({
      title: '关于',
      body: body,
      buttons: [{ label: '关闭', value: null }]
    });
  }

  /* ---------- 提示音 / 震动 ---------- */

  /* ---------- 更新与识别画像 ---------- */

  function checkUpdate() {
    if (!bridge || typeof bridge.checkUpdate !== 'function') {
      dialog({
        title: '检查更新',
        sub: '网页版没有安装包，刷新页面就是最新版。',
        buttons: [{ label: '知道了', cls: 'primary', value: 'ok' }]
      });
      return;
    }
    toast('正在检查更新…', 2500);
    try { bridge.checkUpdate(); } catch (e) { toast('检查失败：' + e.message); }
  }

  // 原生层回调：查到新版本 / 已是最新 / 出错
  window.__updateInfo = function (json) {
    var info = null;
    try { info = JSON.parse(json); } catch (e) {}
    if (!info || info.error) {
      dialog({
        title: '检查更新失败',
        sub: info && info.error ? String(info.error) : '网络不可用，稍后再试',
        buttons: [{ label: '知道了', value: 'ok' }]
      });
      return;
    }
    if (!info.hasUpdate) {
      dialog({
        title: '已是最新版本',
        sub: '当前 V' + APP_INFO.version + (info.versionName ? '（最新 V' + info.versionName + '）' : ''),
        buttons: [{ label: '好', cls: 'primary', value: 'ok' }]
      });
      return;
    }
    var note = String(info.notes || '稳定性与识别率改进').replace(/</g, '&lt;').replace(/\n/g, '<br>');
    dialog({
      title: '发现新版本 V' + info.versionName,
      sub: info.size ? ('安装包约 ' + info.size) : '',
      body: '<div class="help"><p class="lead">更新内容</p><p>' + note + '</p></div>',
      buttons: [
        { label: '以后再说', value: null },
        {
          label: '下载并安装', cls: 'primary', value: 'go',
          onClick: function () {
            toast('开始下载…', 2500);
            try { bridge.downloadUpdate(); } catch (e) { toast('下载失败：' + e.message); }
          }
        }
      ]
    });
  };

  window.__updateProgress = function (pct) {
    var el = $('toast');
    el.textContent = '下载中 ' + pct + '%';
    el.classList.add('show');
  };

  window.__updateDone = function (msg) {
    toast(msg || '下载完成', 3000);
  };

  function showScanProfile() {
    if (!bridge || typeof bridge.getScanProfile !== 'function') {
      dialog({
        title: '本机识别画像',
        sub: '网页版不经过原生解码，没有画像数据。',
        buttons: [{ label: '知道了', cls: 'primary', value: 'ok' }]
      });
      return;
    }
    var p = {};
    try { p = JSON.parse(bridge.getScanProfile() || '{}'); } catch (e) {}
    var rows = [
      ['机型', p.device || '-'],
      ['预览分辨率', p.preview || '-'],
      ['当前变焦', p.zoom || '-'],
      ['累计处理帧', p.frames || 0],
      ['快速通道命中', p.fast || 0],
      ['扫描带命中', p.band || 0],
      ['自动定位命中', p.located || 0],
      ['全幅兜底命中', p.multi || 0],
      ['平均出码耗时', (p.avgMs || 0) + ' ms']
    ];
    var html = '<div class="help"><ul class="kvl">' + rows.map(function (r) {
      return '<li><span>' + r[0] + '</span><b>' + r[1] + '</b></li>';
    }).join('') + '</ul>'
      + '<p class="lead">这些数字只存在这台手机上，用来决定下次先扫哪里——'
      + '每台手机各学各的，不会互相干扰。</p></div>';
    dialog({
      title: '本机识别画像',
      body: html,
      buttons: [
        { label: '重置', value: 'reset' },
        { label: '好', cls: 'primary', value: 'ok' }
      ],
      onClose: function (v) {
        if (v === 'reset' && typeof bridge.resetScanProfile === 'function') {
          try { bridge.resetScanProfile(); } catch (e) {}
          toast('已重置本机画像');
        }
      }
    });
  }

  /**
   * 从已有记录里学 SN 的「长度 + 前缀」，交给原生层放宽/收紧格式校验。
   * 只作为白名单的补充，不会把已经能读的码挡掉。
   */
  function syncSnHint() {
    if (!nativeScan || !bridge || typeof bridge.setSnHint !== 'function') return;
    var recent = state.records.slice(-60).filter(function (r) { return r.sn && r.sn.length >= 10; });
    if (recent.length < 5) return;
    var cnt = {}, best = '', bestN = 0;
    recent.forEach(function (r) {
      var k = r.sn.slice(0, 3);
      cnt[k] = (cnt[k] || 0) + 1;
      if (cnt[k] > bestN) { bestN = cnt[k]; best = k; }
    });
    var lenN = {}, len = 0, lenMax = 0;
    recent.forEach(function (r) {
      lenN[r.sn.length] = (lenN[r.sn.length] || 0) + 1;
      if (lenN[r.sn.length] > lenMax) { lenMax = lenN[r.sn.length]; len = r.sn.length; }
    });
    if (bestN < recent.length * 0.6) return;
    try { bridge.setSnHint(best, len); } catch (e) {}
  }

  var audioCtx = null;
  function beep(ok) {
    if (!state.opts.sound) return;
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      var o = audioCtx.createOscillator();
      var g = audioCtx.createGain();
      o.type = 'square';
      o.frequency.value = ok ? 1180 : 320;
      g.gain.value = 0.3;
      o.connect(g); g.connect(audioCtx.destination);
      o.start();
      setTimeout(function () { o.stop(); }, ok ? 70 : 180);
    } catch (e) {}
  }

  function vibrate(pattern) {
    if (!state.opts.vibe) return;
    if (navigator.vibrate) { try { navigator.vibrate(pattern); } catch (e) {} }
  }

  /* ---------- 渲染 ---------- */

  function renderFields() {
    var c = state.current;
    var vw = $('valWarehouse');
    if (vw) {
      vw.textContent = c.warehouse || '点击选择';
      vw.className = 'val' + (c.warehouse ? '' : ' empty');
    }
    var vp = $('valPallet');
    vp.textContent = c.pallet || '点击设置';
    vp.className = 'val' + (c.pallet ? '' : ' empty');
    var vt = $('valPart');
    vt.textContent = c.part ? (c.part + (c.name ? ' · ' + shortName(c.part, c.name) : '')) : '点击选择';
    vt.className = 'val' + (c.part ? '' : ' empty');
  }

  function renderStatusChips() {
    var box = $('statusChips');
    box.innerHTML = '';
    state.statuses.forEach(function (s) {
      var b = document.createElement('button');
      b.className = 'chip' + (state.current.status === s ? ' on' : '');
      b.textContent = s;
      b.addEventListener('click', function () {
        state.current.status = s;
        save();
        renderStatusChips();
        renderStatusEditor();
      });
      box.appendChild(b);
    });
  }

  function renderStatusEditor() {
    var box = $('statusEditor');
    box.innerHTML = '';
    state.statuses.forEach(function (s) {
      var b = document.createElement('button');
      b.className = 'chip';
      b.textContent = s + ' ×';
      b.title = '点击删除该状态';
      b.addEventListener('click', function () {
        if (state.statuses.length <= 1) { toast('至少保留一个状态'); return; }
        confirmDialog('删除状态', '确定删除「' + s + '」？已记录的历史数据不会改动。', '删除', true).then(function (ok) {
          if (!ok) return;
          state.statuses = state.statuses.filter(function (x) { return x !== s; });
          if (state.current.status === s) state.current.status = state.statuses[0];
          save(); renderStatusChips(); renderStatusEditor();
        });
      });
      box.appendChild(b);
    });
  }

  function emptyLi(text) {
    var li = document.createElement('li');
    li.style.cssText = 'display:block;padding:0;background:transparent;border-bottom:none;animation:none';
    var d = document.createElement('div');
    d.className = 'empty';
    d.textContent = text;
    li.appendChild(d);
    return li;
  }

  function fmtTime(ts) {
    if (!ts) return '';
    var d = new Date(ts);
    return (d.getMonth() + 1) + '-' + d.getDate() + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  /**
   * 删一条就记进撤销缓冲：扫错了手快点两下不至于丢数据。
   * 缓冲只留最近一次，5 秒内可撤销。
   */
  var undoBuf = null;

  function deleteRecord(r) {
    var i = -1;
    for (var k = 0; k < state.records.length; k++) {
      if (state.records[k].id === r.id) { i = k; break; }
    }
    if (i < 0) return;
    undoBuf = { rec: r, at: i };
    state.records.splice(i, 1);
    save(); renderAll();
    toastAction('已删除 ' + r.sn, '撤销', function () {
      if (!undoBuf || undoBuf.rec.id !== r.id) return;
      state.records.splice(Math.min(undoBuf.at, state.records.length), 0, undoBuf.rec);
      undoBuf = null;
      save(); renderAll();
      toast('已恢复 ' + r.sn);
    });
  }

  function recRow(r, idx, showMeta, editable) {
    var li = document.createElement('li');
    var n = document.createElement('span');
    n.className = 'idx';
    n.textContent = idx;
    var sn = document.createElement('span');
    sn.className = 'sn';
    sn.textContent = r.sn;
    if (showMeta) {
      var small = document.createElement('small');
      small.textContent = [r.pallet, r.part, shortName(r.part, r.name), r.status, fmtTime(r.ts)]
        .filter(Boolean).join(' · ');
      sn.appendChild(small);
    }
    if (editable) {
      li.classList.add('tappable');
      sn.addEventListener('click', function () { editRecord(r); });
    }
    var x = document.createElement('button');
    x.className = 'x';
    x.textContent = '×';
    x.addEventListener('click', function () { deleteRecord(r); });
    li.appendChild(n); li.appendChild(sn);
    if (editable) {
      var e = document.createElement('button');
      e.className = 'pen';
      e.textContent = '✎';
      e.addEventListener('click', function () { editRecord(r); });
      li.appendChild(e);
    }
    li.appendChild(x);
    return li;
  }

  function renderScanList() {
    var cur = state.current;
    var w = cur.warehouse || '';
    var p = cur.pallet;
    var ul = $('scanList');
    ul.innerHTML = '';
    var recs = state.records.filter(function (r) {
      return (r.warehouse || '') === w && r.pallet === p;
    }).sort(function (a, b) { return a.ts - b.ts; });
    // 醒目计数：大数字是本栈板（当前库房+栈板）已扫，右边写库房/栈板、料号及本料号/本机总数
    $('bigCount').textContent = recs.length;
    $('bigPallet').textContent = (w ? w + ' · ' : '') + (p || '未设置栈板');
    $('bigPart').textContent = cur.part
      ? ('料号 ' + cur.part + (cur.name ? ' · ' + shortName(cur.part, cur.name) : ''))
      : '未选料号';
    $('bigPartCount').textContent = partCount();
    if (!w || !p) { ul.appendChild(emptyLi('点「开始扫描」→「新建扫描」，设置库房、栈板和料号')); return; }
    if (!recs.length) { ul.appendChild(emptyLi('还没有记录，对准条码开始扫描')); return; }
    for (var i = recs.length - 1; i >= 0; i--) {
      ul.appendChild(recRow(recs[i], i + 1, false));
    }
  }

  function renderTopCount() {
    $('topCount').textContent = state.records.length;
    $('bigTotal').textContent = state.records.length;
    syncNativeCount();
  }

  /* ---------- 明细：按 库房 + 栈板 分组的管理 ---------- */

  /** 打开了哪些卡片；默认只展开当前卡片（key = 库房 + 分隔符 + 栈板） */
  var palletOpen = {};

  function groupKey(warehouse, pallet) {
    return (warehouse || '') + '\u0001' + (pallet || '');
  }

  function groupLabel(warehouse, pallet) {
    return (warehouse || '未设库房') + ' · ' + (pallet || '空栈板');
  }

  /** 已有记录按 库房+栈板 分组，带条数，按库房/栈板自然排序 */
  function usedGroups() {
    var map = {}, list = [];
    state.records.forEach(function (r) {
      var k = groupKey(r.warehouse, r.pallet);
      if (!map[k]) {
        map[k] = { key: k, warehouse: r.warehouse || '', pallet: r.pallet || '', count: 0 };
        list.push(map[k]);
      }
      map[k].count++;
    });
    list.sort(function (a, b) {
      return String(a.warehouse).localeCompare(String(b.warehouse), 'zh', { numeric: true })
        || String(a.pallet).localeCompare(String(b.pallet), 'zh', { numeric: true });
    });
    return list;
  }

  function recsOfGroup(g) {
    return state.records.filter(function (r) {
      return groupKey(r.warehouse, r.pallet) === g.key;
    });
  }

  function groupByPallet(list) {
    var map = {}, order = [];
    list.forEach(function (r) {
      var k = groupKey(r.warehouse, r.pallet);
      if (!map[k]) {
        map[k] = { key: k, warehouse: r.warehouse || '', pallet: r.pallet || '', recs: [] };
        order.push(k);
      }
      map[k].recs.push(r);
    });
    order.sort(function (a, b) {
      var ga = map[a], gb = map[b];
      return String(ga.warehouse).localeCompare(String(gb.warehouse), 'zh', { numeric: true })
        || String(ga.pallet).localeCompare(String(gb.pallet), 'zh', { numeric: true });
    });
    return order.map(function (k) { return map[k]; });
  }

  function statusSummary(recs) {
    var m = {}, order = [];
    recs.forEach(function (r) {
      var s = r.status || '未标';
      if (m[s] == null) { m[s] = 0; order.push(s); }
      m[s]++;
    });
    return order.map(function (s) { return s + ' ' + m[s]; }).join(' / ');
  }

  /** 改名：同一库房下这一整板一起改，重名则问是否合并 */
  function renamePallet(g) {
    var recs = recsOfGroup(g);
    var others = usedGroups().filter(function (x) {
      return x.warehouse === g.warehouse && x.pallet !== g.pallet;
    }).map(function (x) { return x.pallet; });
    textDialog({
      title: '修改栈板编码',
      sub: groupLabel(g.warehouse, g.pallet) + ' 的 ' + recs.length + ' 条记录会一起改',
      value: g.pallet,
      placeholder: '例如：栈板 1 / PLT-001',
      suggestions: others
    }).then(function (v) {
      if (v === null || v === g.pallet) return;
      var exist = state.records.some(function (r) {
        return (r.warehouse || '') === g.warehouse && (r.pallet || '') === v;
      });
      var doIt = function () {
        recs.forEach(function (r) { r.pallet = v; });
        if ((state.current.warehouse || '') === g.warehouse && state.current.pallet === g.pallet) {
          state.current.pallet = v;
          palletOpen[groupKey(g.warehouse, v)] = true;
        }
        delete palletOpen[g.key];
        save(); renderAll(); renderFields();
        toast('已改为 ' + (v || '(空)'));
      };
      if (exist) {
        confirmDialog('合并栈板', '库房「' + (g.warehouse || '未设库房') + '」下已经有一个叫「' + v + '」的栈板，改完两板会合并在一起。', '合并', true)
          .then(function (ok) { if (ok) doIt(); });
      } else doIt();
    });
  }

  function deletePallet(g) {
    var recs = recsOfGroup(g);
    if (!recs.length) return;
    confirmDialog('删除整个栈板',
      '「' + groupLabel(g.warehouse, g.pallet) + '」下的 ' + recs.length + ' 条记录会全部删除，无法恢复。建议先导出这一板。',
      '确认删除', true).then(function (ok) {
      if (!ok) return;
      state.records = state.records.filter(function (r) {
        return groupKey(r.warehouse, r.pallet) !== g.key;
      });
      delete palletOpen[g.key];
      save(); renderAll();
      toast('已删除 ' + groupLabel(g.warehouse, g.pallet) + '（' + recs.length + ' 条）');
    });
  }

  function exportPallet(g) {
    var recs = recsOfGroup(g).sort(function (a, b) { return a.ts - b.ts; });
    if (!recs.length) { toast('这一板还没有记录'); return; }
    var tag = (g.warehouse ? g.warehouse + '_' : '') + (g.pallet || '空栈板');
    var file = makeXlsx(recs, '盘库_' + tag + '_' + stamp() + '.xlsx');
    exportDialog(file, recs.length);
  }

  function editRecord(r) {
    var wrap = document.createElement('div');
    var inputs = {};
    [['sn', 'SN', true], ['warehouse', '库房', true], ['part', '料号', true], ['name', '名称']].forEach(function (f) {
      var lab = document.createElement('label');
      lab.className = 'fld';
      var s = document.createElement('span');
      s.textContent = f[1];
      var i = document.createElement('input');
      i.type = 'text';
      i.value = r[f[0]] || '';
      i.placeholder = f[1];
      if (f[2]) i.setAttribute('autocapitalize', 'characters');
      lab.appendChild(s);
      lab.appendChild(i);
      wrap.appendChild(lab);
      inputs[f[0]] = i;
    });

    var chips = document.createElement('div');
    chips.className = 'chips';
    chips.style.marginTop = '10px';
    state.statuses.forEach(function (st) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip' + (r.status === st ? ' on' : '');
      b.textContent = st;
      b.addEventListener('click', function () {
        Array.prototype.forEach.call(chips.children, function (c) { c.classList.remove('on'); });
        b.classList.add('on');
        inputs.status.value = st;
      });
      chips.appendChild(b);
    });
    var stInput = document.createElement('input');
    stInput.type = 'hidden';
    stInput.value = r.status || '';
    inputs.status = stInput;
    wrap.appendChild(chips);
    wrap.appendChild(stInput);

    dialog({
      title: '修改记录',
      sub: '库房 ' + (r.warehouse || '(空)') + ' · 栈板 ' + (r.pallet || '(空)') + ' · 扫于 ' + fmtTime(r.ts),
      body: wrap,
      buttons: [
        { label: '取消', value: null },
        {
          label: '保存', cls: 'primary', value: 'ok',
          onClick: function () {
            var sn = inputs.sn.value.trim();
            if (!sn) { inputs.sn.focus(); return false; }
            r.sn = sn;
            r.warehouse = inputs.warehouse.value.trim();
            r.part = inputs.part.value.trim();
            r.name = inputs.name.value.trim();
            r.status = inputs.status.value.trim() || r.status;
            save(); renderAll();
            toast('已保存');
          }
        }
      ]
    });
  }

  function palletCard(g, searching) {
    var recs = g.recs.slice().sort(function (a, b) { return b.ts - a.ts; });
    var isCur = (g.warehouse === (state.current.warehouse || '')) && (g.pallet === state.current.pallet);
    var open = searching ? true
      : (palletOpen[g.key] !== undefined ? palletOpen[g.key] : isCur);

    var card = document.createElement('div');
    card.className = 'pcard' + (isCur ? ' cur' : '');

    var head = document.createElement('div');
    head.className = 'phead';

    var main = document.createElement('button');
    main.className = 'pmain';
    main.innerHTML = '';
    var t = document.createElement('div');
    t.className = 'ptitle';
    t.textContent = groupLabel(g.warehouse, g.pallet) + '  ·  ' + recs.length + ' 条';
    var sub = document.createElement('div');
    sub.className = 'psub';
    sub.textContent = statusSummary(recs);
    main.appendChild(t);
    main.appendChild(sub);
    main.addEventListener('click', function () {
      palletOpen[g.key] = !open;
      renderAllList();
    });

    var acts = document.createElement('div');
    acts.className = 'pact';
    [['改名', function () { renamePallet(g); }],
      ['导出', function () { exportPallet(g); }],
      ['删除', function () { deletePallet(g); }, 'danger']].forEach(function (a) {
      var b = document.createElement('button');
      b.className = 'mini' + (a[2] ? ' ' + a[2] : '');
      b.textContent = a[0];
      b.addEventListener('click', function (e) { e.stopPropagation(); a[1](); });
      acts.appendChild(b);
    });

    head.appendChild(main);
    head.appendChild(acts);
    card.appendChild(head);

    if (open) {
      var ul = document.createElement('ul');
      ul.className = 'rec-list';
      recs.forEach(function (r, i) { ul.appendChild(recRow(r, recs.length - i, false, true)); });
      card.appendChild(ul);
    }
    return card;
  }

  function renderAllList() {
    var sel = $('filterPallet');
    var cur = sel.value;
    var groups = usedGroups();
    sel.innerHTML = '';
    var optAll = document.createElement('option');
    optAll.value = '__all';
    optAll.textContent = '全部栈板（' + state.records.length + ' 条）';
    sel.appendChild(optAll);
    groups.forEach(function (g) {
      var o = document.createElement('option');
      o.value = g.key;
      o.textContent = groupLabel(g.warehouse, g.pallet) + '（' + g.count + ' 条）';
      sel.appendChild(o);
    });
    if (cur && cur !== '__all' && groups.some(function (g) { return g.key === cur; })) sel.value = cur;
    else sel.value = '__all';

    var filter = sel.value;
    var q = (($('searchBox') && $('searchBox').value) || '').trim().toLowerCase();
    var recs = state.records.filter(function (r) {
      var gk = groupKey(r.warehouse, r.pallet);
      if (filter !== '__all' && gk !== filter) return false;
      if (!q) return true;
      return (r.sn || '').toLowerCase().indexOf(q) >= 0
        || (r.part || '').toLowerCase().indexOf(q) >= 0
        || (r.name || '').toLowerCase().indexOf(q) >= 0
        || (r.pallet || '').toLowerCase().indexOf(q) >= 0
        || (r.warehouse || '').toLowerCase().indexOf(q) >= 0;
    });

    $('statTotal').textContent = state.records.length;
    $('statPallet').textContent = groups.length;
    var kb = Math.round(JSON.stringify(state.records).length / 1024);
    $('statSize').textContent = kb + ' KB';

    var box = $('palletCards');
    box.innerHTML = '';
    if (!recs.length) {
      box.appendChild(emptyLi(state.records.length ? '没有匹配的记录' : '暂无记录'));
      return;
    }
    groupByPallet(recs).forEach(function (g) { box.appendChild(palletCard(g, !!q)); });
  }

  function renderParts() {
    $('partCount').textContent = state.parts.length + ' 项';
    var ul = $('partList');
    ul.innerHTML = '';
    if (!state.parts.length) {
      var li = document.createElement('li');
      li.innerHTML = '<span style="color:#A6AEBA;font-size:13px">还没有料号，点「导入表格」上传你的料号对照表</span>';
      ul.appendChild(li);
      return;
    }
    state.parts.slice().sort(function (a, b) {
      return a.code.localeCompare(b.code) || String(a.name).localeCompare(String(b.name), 'zh', { numeric: true });
    }).forEach(function (p) {
      var li = document.createElement('li');
      var c = document.createElement('span');
      c.className = 'code';
      c.textContent = p.code;
      var n = document.createElement('span');
      n.className = 'name';
      n.textContent = shortName(p.code, p.name);
      var x = document.createElement('button');
      x.className = 'x';
      x.textContent = '×';
      var k = partKey(p);
      x.addEventListener('click', function () {
        state.parts = state.parts.filter(function (it) { return partKey(it) !== k; });
        save(); renderParts();
      });
      li.appendChild(c); li.appendChild(n); li.appendChild(x);
      ul.appendChild(li);
    });
  }

  function renderOpts() {
    $('chkQr').checked = !!state.opts.qr;
    $('chkDedupe').checked = !!state.opts.dedupe;
    $('chkSound').checked = !!state.opts.sound;
    $('chkVibe').checked = !!state.opts.vibe;
    $('chkAwake').checked = state.opts.keepAwake !== false;
    $('chkStrip').checked = state.opts.stripPrefix !== false;
  }

  /* ---------- 使用中防止锁屏 ---------- */

  var wakeSentinel = null;
  var wakeWanted = false;

  function requestWake() {
    wakeWanted = true;
    if (bridge) return; // APK 里走原生窗口常亮标志
    if (document.hidden || wakeSentinel) return;
    if (!navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') return;
    try {
      navigator.wakeLock.request('screen').then(function (s) {
        wakeSentinel = s;
        try {
          s.addEventListener('release', function () { wakeSentinel = null; });
        } catch (e) {}
        if (!wakeWanted) { try { s.release(); } catch (e) {} wakeSentinel = null; }
      }).catch(function () {});
    } catch (e) {}
  }

  function releaseWake() {
    wakeWanted = false;
    if (wakeSentinel) {
      try { wakeSentinel.release(); } catch (e) {}
      wakeSentinel = null;
    }
  }

  function applyKeepAwake() {
    var on = state.opts.keepAwake !== false;
    if (bridge) {
      if (typeof bridge.setKeepAwake === 'function') {
        try { bridge.setKeepAwake(on); } catch (e) {}
      }
      return;
    }
    if (on) requestWake(); else releaseWake();
  }

  function renderAll() {
    renderFields();
    renderStatusChips();
    renderStatusEditor();
    renderScanList();
    renderAllList();
    renderParts();
    renderTopCount();
  }

  /* ---------- 扫码 ---------- */

  var video = $('video');
  var stream = null;
  var reader = null;
  var scanning = false;
  var paused = false;
  var torchOn = false;
  var lastText = '';
  var lastTs = 0;

  function buildHints() {
    var B = ZXing.BarcodeFormat;
    var fmts = [B.CODE_128, B.CODE_39, B.CODE_93, B.EAN_13, B.EAN_8, B.ITF, B.CODABAR, B.UPC_A, B.UPC_E];
    if (state.opts.qr) fmts.push(B.QR_CODE);
    var hints = new Map();
    hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, fmts);
    return hints;
  }

  function onDecode(text) {
    // 暂停只对网页版摄像头有意义；原生扫码层本来就是全屏界面，不能因为网页侧状态被挡掉
    if (paused && !nativeScan) return;
    text = String(text || '').trim();
    if (!text) return;
    var now = Date.now();
    if (text === lastText && now - lastTs < 2600) { nativeFeedback(3, text); return; }
    lastText = text; lastTs = now;

    var cc = state.current;
    if (!cc.warehouse || !cc.pallet || !cc.part) {
      if (!nativeScan) { beep(false); vibrate([90, 60, 90]); }
      nativeFeedback(2, text);
      toast('请先新建扫描：库房、栈板、料号都要设置');
      return;
    }

    if (state.opts.dedupe) {
      var dup = state.records.some(function (r) {
        return (r.warehouse || '') === cc.warehouse && r.pallet === cc.pallet && r.sn === text;
      });
      if (dup) {
        if (!nativeScan) { beep(false); vibrate([80, 50, 80, 50, 80]); }
        nativeFeedback(0, text);
        toast('重复 SN，已跳过：' + text, 2200);
        return;
      }
    }

    state.records.push({
      id: 'r' + (now) + '_' + (uid++),
      warehouse: cc.warehouse,
      pallet: cc.pallet,
      status: cc.status,
      part: cc.part,
      name: cc.name,
      sn: text,
      ts: now
    });
    save();
    if (!nativeScan) { beep(true); vibrate(40); }
    nativeFeedback(1, text);
    try {
      renderScanList(); renderAllList(); renderTopCount();
    } catch (e) {}
    toast(saveBroken ? ('已记录 ' + text + '（存储已满，请尽快导出备份）') : ('已记录 ' + text),
      saveBroken ? 2400 : 1000);
  }

  // 把判定结果回传给原生层，由原生出提示音和扫框下方的文字
  // 1 已记录 / 0 重复 / 2 未设栈板 / 3 忽略
  function nativeFeedback(code, text) {
    if (!nativeScan || !bridge || typeof bridge.scanFeedback !== 'function') return;
    try { bridge.scanFeedback(code, String(text || '')); } catch (e) {}
  }

  /** 当前库房 + 当前栈板已扫条数 */
  function palletCount() {
    var c = state.current;
    return state.records.filter(function (r) {
      return (r.warehouse || '') === (c.warehouse || '') && r.pallet === c.pallet;
    }).length;
  }

  /** 当前库房 + 当前栈板 + 当前料号（同料号同名）已扫条数 */
  function partCount() {
    var c = state.current;
    if (!c.part) return 0;
    return state.records.filter(function (r) {
      return (r.warehouse || '') === (c.warehouse || '') && r.pallet === c.pallet && r.part === c.part
        && (r.name || '') === (c.name || '');
    }).length;
  }

  /**
   * 原生扫码界面顶部需要的上下文：当前栈板/料号、两边已扫条数、
   * 可选栈板（带条数）和可选料号（已有记录的在前，后面是料号库）。
   * 一次 JSON 推过去，选栈板/选料号弹窗直接用这份列表。
   */
  function nativeContext() {
    var c = state.current;
    var pallets = palletGroups().map(function (g) { return [g.pallet, g.count]; });
    var seen = {}, parts = [];
    usedPartGroups().forEach(function (u) {
      seen[partKey(u)] = 1;
      parts.push([u.code, u.name || '', u.count]);
    });
    state.parts.forEach(function (p) {
      if (!p || !p.code) return;
      var k = partKey(p);
      if (seen[k]) return;
      seen[k] = 1;
      parts.push([p.code, p.name || '', 0]);
    });
    var whs = warehouseGroups().map(function (g) { return [g.warehouse, g.count]; });
    return JSON.stringify({
      warehouse: c.warehouse || '',
      pallet: c.pallet || '',
      pc: palletCount(),
      part: c.part || '',
      pn: c.name || '',
      nc: partCount(),
      total: state.records.length,
      whs: whs,
      pallets: pallets,
      parts: parts.slice(0, 600)
    });
  }

  function syncNativeCount() {
    if (!nativeScan || !bridge) return;
    try {
      if (typeof bridge.setScanContext === 'function') {
        bridge.setScanContext(nativeContext());
      } else if (typeof bridge.setScanCount === 'function') {
        bridge.setScanCount(palletCount(), state.records.length);
      }
    } catch (e) {}
  }

  // 原生扫码层的回调入口
  window.__nativeScan = function (text) {
    try {
      onDecode(String(text || ''));
    } catch (e) {
      toast('记录失败：' + (e && e.message ? e.message : e), 2600);
    }
  };
  window.__scanStopped = function () { resetScanUI(); };

  // 原生扫码界面里点选/新建库房、栈板与料号后回调到这里
  window.__nativeSelectWarehouse = function (w) {
    try {
      w = String(w == null ? '' : w).trim();
      if (!w) return;
      selectWarehouse(w);
    } catch (e) {}
  };
  window.__nativeSelectPallet = function (p) {
    try {
      p = String(p == null ? '' : p).trim();
      if (!p) return;
      selectPallet(p);
    } catch (e) {}
  };
  window.__nativeSelectPart = function (code, name) {
    try {
      code = String(code == null ? '' : code).trim();
      name = name == null ? '' : String(name).trim();
      if (!code) return;
      var k = partKey({ code: code, name: name });
      if (!state.parts.some(function (p) { return partKey(p) === k; })) {
        state.parts.push({ code: code, name: name });
        renderParts();
      }
      selectPart(code, name);
    } catch (e) {}
  };
  window.__scanError = function (msg) {
    toast('扫码出错：' + msg, 3000);
    resetScanUI();
  };

  function startCamera() {
    if (scanning) return;
    // 每次开始扫码都把「暂停」复位，避免上一次的暂停状态把这一轮全挡掉
    paused = false;
    $('btnPause').textContent = '暂停扫码';
    $('scanner').classList.remove('paused');

    // APK 里走原生相机，比 WebView 的 getUserMedia 稳定得多
    if (nativeScan) {
      scanning = true;
      syncNativeCount();
      $('scanState').innerHTML = '<p>相机已打开，正在连续扫描<br>扫完点「结束扫描」回到这里</p>';
      // 原生扫码是全屏界面，自己的底部有变焦/手电/结束扫描；网页这排的
      // 手电筒和暂停按钮在 APK 里没有对应物，始终不显示
      $('btnTorch').hidden = true;
      $('btnPause').hidden = true;
      $('btnTorch').disabled = true;
      $('btnPause').disabled = true;
      try {
        if (bridge && typeof bridge.setFeedback === 'function') {
          bridge.setFeedback(!!state.opts.sound, !!state.opts.vibe);
        }
      } catch (e) {}
      try { bridge.startScan(!!state.opts.qr); } catch (e) {
        scanning = false;
        toast('相机启动失败：' + e.message, 3000);
      }
      return;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      $('scanState').innerHTML = '<p>当前环境不支持网页调用摄像头<br>建议用 Chrome 或 Edge 打开</p>'
        + '<button class="btn primary big" id="btnStart">重试</button>';
      $('btnStart').addEventListener('click', chooseScanMode);
      return;
    }
    $('btnStart').textContent = '正在启动…';
    navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }
    }).then(function (s) {
      stream = s;
      video.srcObject = s;
      return video.play();
    }).then(function () {
      scanning = true;
      $('scanner').classList.add('on');
      $('scanner').classList.remove('paused');
      // 只有在扫码中才显示「手电筒 / 暂停扫码」；非扫码状态这两项没有意义
      $('btnTorch').hidden = false;
      $('btnTorch').disabled = false;
      $('btnPause').hidden = false;
      $('btnPause').disabled = false;
      $('btnPause').textContent = '暂停扫码';
      paused = false;
      try {
        reader = new ZXing.BrowserMultiFormatReader(buildHints(), 300);
        var p = reader.decodeFromVideoElementContinuously(video, function (result) {
          if (result) onDecode(result.getText());
        });
        if (p && p.catch) p.catch(function () {});
      } catch (e) {
        toast('扫码引擎启动失败：' + e.message, 3000);
      }
      checkTorch();
    }).catch(function (err) {
      var msg = '摄像头打开失败';
      if (err && /NotAllowed|Permission|Security/i.test(err.name || '')) msg = '未授权摄像头权限';
      else if (err && /NotFound|Devices/i.test(err.name || '')) msg = '没有找到可用摄像头';
      else if (err && /NotReadable|Track/i.test(err.name || '')) msg = '摄像头被其他应用占用，请关掉后台的相机/视频通话再试';
      var detail = err && err.name ? '<br><small style="opacity:.55">' + err.name + (err.message ? ': ' + err.message : '') + '</small>' : '';
      $('scanState').innerHTML = '<p>' + msg + detail + '</p>'
        + '<button class="btn primary big" id="btnStart">重试</button>';
      $('btnStart').addEventListener('click', chooseScanMode);
    });
  }

  function checkTorch() {
    try {
      var track = stream.getVideoTracks()[0];
      var caps = track.getCapabilities ? track.getCapabilities() : {};
      if (!caps || !caps.torch) {
        // 设备本身没有手电筒就干脆不显示，免得留一个点不动的按钮
        $('btnTorch').hidden = true;
      }
    } catch (e) { $('btnTorch').hidden = true; }
  }

  function resetScanUI() {
    scanning = false;
    paused = false;
    torchOn = false;
    $('btnPause').textContent = '暂停扫码';
    $('scanner').classList.remove('on');
    $('scanner').classList.remove('paused');
    $('btnTorch').hidden = true;
    $('btnPause').hidden = true;
    $('btnTorch').disabled = true;
    $('btnPause').disabled = true;
    $('scanState').innerHTML = '<p>点「开始扫描」选择继续扫描或新建扫描</p>'
      + '<button class="btn primary big" id="btnStart">开始扫描</button>';
    $('btnStart').addEventListener('click', chooseScanMode);
  }

  function stopCamera() {
    if (nativeScan && bridge) { try { bridge.stopScan(); } catch (e) {} }
    if (reader) { try { reader.reset(); } catch (e) {} reader = null; }
    if (stream) {
      stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) {} });
      stream = null;
    }
    video.srcObject = null;
    resumeScan = false;
    resetScanUI();
  }

  /* ---------- 导出 ---------- */

  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function stamp() {
    var d = new Date();
    return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '_' + pad(d.getHours()) + pad(d.getMinutes());
  }

  function buildAOA(recs) {
    var rows = [['库房编码', '栈板编码', '状态', '料号', '名称', 'SN']];
    recs.forEach(function (r) {
      rows.push([r.warehouse || '', r.pallet, r.status, r.part, shortName(r.part, r.name), r.sn]);
    });
    return rows;
  }

  function makeXlsx(recs, filename) {
    var ws = XLSX.utils.aoa_to_sheet(buildAOA(recs));
    ws['!cols'] = [{ wch: 14 }, { wch: 14 }, { wch: 10 }, { wch: 16 }, { wch: 24 }, { wch: 30 }];
    var wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '盘库');
    var buf = XLSX.write(wb, { bookType: 'xlsx', type: 'array', compression: true });
    return new File([buf], filename, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  }

  function download(file) {
    if (bridge) {
      fileToBase64(file).then(function (b64) {
        var r = bridge.saveFile(b64, file.name, file.type || 'application/octet-stream');
        if (String(r).indexOf('ok') === 0) toast('已保存到手机的「下载」目录', 2600);
        else toast('保存失败：' + r, 3000);
      }).catch(function () { toast('保存失败'); });
      return;
    }
    var url = URL.createObjectURL(file);
    var a = document.createElement('a');
    a.href = url;
    a.download = file.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
    toast('已保存到手机的「下载」目录', 2600);
  }

  function shareFile(file) {
    if (bridge) {
      fileToBase64(file).then(function (b64) {
        bridge.shareFile(b64, file.name, file.type || 'application/octet-stream');
      }).catch(function () { toast('分享失败'); });
      return;
    }
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      navigator.share({ files: [file], title: file.name }).catch(function () {});
    } else {
      toast('当前浏览器不支持直接分享，改为保存文件');
      download(file);
    }
  }

  function exportDialog(file, count) {
    dialog({
      title: '导出完成',
      sub: count + ' 条记录 · ' + file.name,
      body: '<p style="font-size:13px;color:#6B7480;line-height:1.7;margin:0">选「保存」存到手机下载目录；选「分享」可直接发到微信、企业微信或邮件。</p>',
      buttons: [
        { label: '取消', value: null },
        { label: '保存', value: 'save' },
        { label: '分享', cls: 'primary', value: 'share' }
      ],
      onClose: function (v) {
        if (v === 'save') download(file);
        else if (v === 'share') shareFile(file);
      }
    });
  }

  function exportXlsx() {
    if (!state.records.length) { toast('还没有可导出的记录'); return; }
    var groups = usedGroups();

    function go(recs, tag) {
      var file = makeXlsx(recs, '盘库_' + (tag ? tag + '_' : '') + stamp() + '.xlsx');
      exportDialog(file, recs.length);
    }

    if (groups.length > 1) {
      dialog({
        title: '导出范围',
        sub: '共 ' + state.records.length + ' 条记录，' + groups.length + ' 个栈板',
        buttons: [
          { label: '取消', value: null },
          { label: '当前栈板', value: 'cur' },
          { label: '全部导出', cls: 'primary', value: 'all' }
        ],
        onClose: function (v) {
          if (v === 'all') go(state.records.slice(), '');
          else if (v === 'cur') {
            var c = state.current;
            var recs = state.records.filter(function (r) {
              return (r.warehouse || '') === (c.warehouse || '') && r.pallet === c.pallet;
            });
            if (!recs.length) { toast('当前栈板还没有记录'); return; }
            go(recs, (c.warehouse ? c.warehouse + '_' : '') + c.pallet);
          }
        }
      });
    } else {
      go(state.records.slice(), '');
    }
  }

  function exportCsv() {
    if (!state.records.length) { toast('还没有可导出的记录'); return; }
    var lines = ['库房编码,栈板编码,状态,料号,名称,SN,记录时间'];
    state.records.slice().sort(function (a, b) { return a.ts - b.ts; }).forEach(function (r) {
      var d = new Date(r.ts);
      var t = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
      lines.push([r.warehouse || '', r.pallet, r.status, r.part, r.name || '', r.sn, t].map(function (x) {
        x = String(x == null ? '' : x);
        return /[",\n]/.test(x) ? '"' + x.replace(/"/g, '""') + '"' : x;
      }).join(','));
    });
    var blob = new File(['\ufeff' + lines.join('\r\n')], '盘库备份_' + stamp() + '.csv', { type: 'text/csv' });
    download(blob);
  }

  /* ---------- 导入 ---------- */

  function parsePartRows(rows) {
    rows = rows.filter(function (r) { return r && r.some(function (c) { return String(c == null ? '' : c).trim() !== ''; }); });
    if (!rows.length) return [];
    var head = rows[0].map(function (c) { return String(c == null ? '' : c).trim(); });
    var ci = -1, ni = -1, start = 1;
    head.forEach(function (h, i) {
      if (ci < 0 && /料号|物料|编码|型号|part\s*no|partno|p\/n|item/i.test(h)) ci = i;
      if (ni < 0 && /名称|品名|描述|name|desc|description/i.test(h)) ni = i;
    });
    if (ci < 0) { ci = 0; start = 0; }
    if (ni < 0) ni = ci + 1;
    var out = [];
    for (var i = start; i < rows.length; i++) {
      var code = String(rows[i][ci] == null ? '' : rows[i][ci]).trim();
      if (!code) continue;
      if (/^(栈板|库房|仓库)/.test(code)) continue;
      var name = String(rows[i][ni] == null ? '' : rows[i][ni]).trim();
      out.push({ code: code, name: name });
    }
    return out;
  }

  function importTable(file, mode) {
    var rd = new FileReader();
    rd.onload = function () {
      try {
        var wb = XLSX.read(new Uint8Array(rd.result), { type: 'array' });
        var ws = wb.Sheets[wb.SheetNames[0]];
        var rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });

        if (mode === 'parts') {
          var parts = parsePartRows(rows);
          if (!parts.length) { toast('没识别到料号数据，请检查表格'); return; }
          var merged = state.parts.slice();
          var index = {};
          merged.forEach(function (p, i) { index[partKey(p)] = i; });
          var added = 0;
          parts.forEach(function (p) {
            var k = partKey(p);
            if (index[k] !== undefined) {
              if (p.name) merged[index[k]].name = p.name;
            } else {
              merged.push(p);
              index[k] = merged.length - 1;
              added++;
            }
          });
          state.parts = merged;
          save(); renderParts();
          toast('导入完成：新增 ' + added + ' 个料号，共 ' + merged.length + ' 个', 2600);
          return;
        }

        var recs = [];
        var body = rows.filter(function (r) { return r && r.some(function (c) { return String(c == null ? '' : c).trim() !== ''; }); });
        var head = (body[0] || []).map(function (c) { return String(c == null ? '' : c).trim(); });
        function findCol(re) {
          for (var i = 0; i < head.length; i++) if (re.test(head[i])) return i;
          return -1;
        }
        var cWh = findCol(/库房|仓库|warehouse/i);
        var cPal = findCol(/栈板|pallet/i);
        var cSt = findCol(/状态|status/i);
        var cPart = findCol(/^料号$|物料|^part/i);
        var cName = findCol(/^名称$|品名|^name/i);
        var cSn = findCol(/^sn$|序列|条码/i);
        // 新表头带「库房编码」；老版本导出的表没有这一列，照样按老列序读
        var hasHead = cPal >= 0 && cSn >= 0;
        function cell(r, i) { return i >= 0 ? String(r[i] == null ? '' : r[i]).trim() : ''; }
        if (hasHead) body.shift();
        body.forEach(function (r) {
          var sn = hasHead ? cell(r, cSn) : String((r[4] == null ? '' : r[4])).trim();
          if (!sn) return;
          recs.push({
            id: 'r' + Date.now() + '_' + (uid++),
            warehouse: hasHead ? cell(r, cWh) : '',
            pallet: hasHead ? cell(r, cPal) : String(r[0] == null ? '' : r[0]).trim(),
            status: hasHead ? cell(r, cSt) : String(r[1] == null ? '' : r[1]).trim(),
            part: hasHead ? cell(r, cPart) : String(r[2] == null ? '' : r[2]).trim(),
            name: hasHead ? cell(r, cName) : String(r[3] == null ? '' : r[3]).trim(),
            sn: sn,
            ts: Date.now()
          });
        });
        if (!recs.length) { toast('没识别到记录数据'); return; }
        var n = 0;
        recs.forEach(function (rec) {
          var dup = state.records.some(function (x) {
            return x.sn === rec.sn && (x.pallet || '') === rec.pallet
              && (x.warehouse || '') === (rec.warehouse || '');
          });
          if (!dup) { state.records.push(rec); n++; }
        });
        save(); renderAll();
        toast('导入 ' + n + ' 条记录（跳过重复 ' + (recs.length - n) + ' 条）', 2600);
      } catch (e) {
        toast('文件解析失败：' + e.message, 3000);
      }
    };
    rd.readAsArrayBuffer(file);
  }

  /* ---------- 事件绑定 ---------- */

  function setView(name) {
    document.querySelectorAll('.view').forEach(function (v) { v.classList.remove('active'); });
    var el = $('view-' + name);
    if (el) el.classList.add('active');
    document.querySelectorAll('.tab').forEach(function (t) {
      t.classList.toggle('active', t.getAttribute('data-view') === name);
    });
    if (name === 'list') renderAllList();
    if (name === 'setup') { renderParts(); renderStatusEditor(); renderOpts(); }
    // 网页版摄像头在切走时暂停；原生扫码是全屏遮罩，底下的 tab 看不见，
    // 不能被它把扫描状态弄成暂停（那会让之后所有扫码被静默丢弃）
    if (!nativeScan && name !== 'scan' && scanning) {
      paused = true;
      $('btnPause').textContent = '继续扫码';
      $('scanner').classList.add('paused');
    }
  }

  /** 已有记录的库房及条数，按条数从多到少 */
  function warehouseGroups() {
    var map = {}, out = [];
    state.records.forEach(function (r) {
      var k = r.warehouse || '';
      if (!k) return;
      if (!map[k]) { map[k] = { warehouse: k, count: 0 }; out.push(map[k]); }
      map[k].count++;
    });
    out.sort(function (a, b) {
      if (b.count !== a.count) return b.count - a.count;
      return a.warehouse.localeCompare(b.warehouse, 'zh', { numeric: true });
    });
    return out;
  }

  /** 当前库房下已有记录的栈板及条数（只算当前库房，不同库房可重名） */
  function palletGroups() {
    var w = state.current.warehouse || '';
    var map = {}, out = [];
    state.records.forEach(function (r) {
      if ((r.warehouse || '') !== w) return;
      var k = r.pallet || '';
      if (!k) return;
      if (!map[k]) { map[k] = { pallet: k, count: 0 }; out.push(map[k]); }
      map[k].count++;
    });
    out.sort(function (a, b) {
      if (b.count !== a.count) return b.count - a.count;
      return a.pallet.localeCompare(b.pallet, 'zh', { numeric: true });
    });
    return out;
  }

  function selectWarehouse(w) {
    if (w == null) return;
    w = String(w).trim();
    if (!w) return;
    var changed = state.current.warehouse !== w;
    state.current.warehouse = w;
    save();
    renderAll();
    toast(changed ? ('已切换到库房 ' + w + '（当前栈板已有 ' + palletCount() + ' 条）') : ('当前就是库房 ' + w));
  }

  function pickWarehouse() {
    var used = warehouseGroups();
    var wrap = document.createElement('div');
    if (used.length) {
      var t = document.createElement('div');
      t.className = 'sectitle';
      t.textContent = '已有记录的库房 · 点一下直接切换';
      wrap.appendChild(t);
      var ul = document.createElement('ul');
      ul.className = 'opt-list';
      used.forEach(function (g) {
        var li = document.createElement('li');
        if (g.warehouse === state.current.warehouse) li.className = 'on';
        var c = document.createElement('span');
        c.className = 'code';
        c.textContent = g.warehouse;
        var n = document.createElement('span');
        n.className = 'n';
        n.textContent = g.count + ' 条' + (g.warehouse === state.current.warehouse ? ' · 当前' : '');
        li.appendChild(c); li.appendChild(n);
        li.addEventListener('click', function () {
          selectWarehouse(g.warehouse);
          d.close('pick');
        });
        ul.appendChild(li);
      });
      wrap.appendChild(ul);
    } else {
      var e = document.createElement('div');
      e.className = 'empty';
      e.style.marginTop = '8px';
      e.textContent = '还没有扫过的库房，点「新建库房」输入一个名称';
      wrap.appendChild(e);
    }

    var d = dialog({
      title: '选择库房',
      sub: '点已有库房直接切换；新库房点「新建库房」',
      body: wrap,
      buttons: [
        { label: '取消', value: null },
        { label: '新建库房', cls: 'primary', value: 'new' }
      ],
      onClose: function (v) {
        if (v === 'new') {
          textDialog({
            title: '新建库房',
            sub: '例如：A库 / 成品库 / 成品一库',
            placeholder: '输入库房名称'
          }).then(function (name) {
            if (name != null) selectWarehouse(name);
          });
        }
      }
    });
  }

  function selectPallet(p) {
    if (p == null) return;
    p = String(p).trim();
    if (!p) return;
    var changed = state.current.pallet !== p;
    state.current.pallet = p;
    if (changed) palletOpen[groupKey(state.current.warehouse, p)] = true;
    save();
    renderAll();
    toast(changed ? ('已切换到 ' + p + '（当前库房下已有 ' + palletCount() + ' 条）') : ('当前就是 ' + p));
  }

  function pickPallet() {
    var used = palletGroups();
    var w = state.current.warehouse || '';
    var wrap = document.createElement('div');
    if (used.length) {
      var t = document.createElement('div');
      t.className = 'sectitle';
      t.textContent = '库房「' + (w || '未设库房') + '」已有记录的栈板 · 点一下直接切换';
      wrap.appendChild(t);
      var ul = document.createElement('ul');
      ul.className = 'opt-list';
      used.forEach(function (g) {
        var li = document.createElement('li');
        if (g.pallet === state.current.pallet) li.className = 'on';
        var c = document.createElement('span');
        c.className = 'code';
        c.textContent = g.pallet;
        var n = document.createElement('span');
        n.className = 'n';
        n.textContent = g.count + ' 条' + (g.pallet === state.current.pallet ? ' · 当前' : '');
        li.appendChild(c); li.appendChild(n);
        li.addEventListener('click', function () {
          selectPallet(g.pallet);
          d.close('pick');
        });
        ul.appendChild(li);
      });
      wrap.appendChild(ul);
    } else {
      var e = document.createElement('div');
      e.className = 'empty';
      e.style.marginTop = '8px';
      e.textContent = w ? '当前库房下还没有扫过的栈板，点「新建栈板」输入一个编号'
        : '当前还没有库房；先在「库房」里选一个，不同库房可以有同名栈板';
      wrap.appendChild(e);
    }

    var d = dialog({
      title: '选择栈板',
      sub: '点已有栈板直接切换；新栈板点「新建栈板」',
      body: wrap,
      buttons: [
        { label: '取消', value: null },
        { label: '新建栈板', cls: 'primary', value: 'new' }
      ],
      onClose: function (v) {
        if (v === 'new') {
          textDialog({
            title: '新建栈板编码',
            sub: '例如：栈板 1 / PLT-001',
            placeholder: '输入栈板编号',
            upper: true
          }).then(function (code) {
            if (code != null) selectPallet(code);
          });
        }
      }
    });
  }

  /** 当前库房+栈板下已有记录的料号（按 料号+名称 分组）及条数，按条数从多到少 */
  function usedPartGroups() {
    var c = state.current;
    var w = c.warehouse || '', p = c.pallet || '';
    var map = {}, out = [];
    state.records.forEach(function (r) {
      if (!r.part) return;
      if ((r.warehouse || '') !== w || (r.pallet || '') !== p) return;
      var k = partKey({ code: r.part, name: r.name || '' });
      if (!map[k]) { map[k] = { code: r.part, name: r.name || '', count: 0 }; out.push(map[k]); }
      map[k].count++;
    });
    out.sort(function (a, b) {
      if (b.count !== a.count) return b.count - a.count;
      return String(a.code).localeCompare(String(b.code), 'zh', { numeric: true });
    });
    return out;
  }

  function selectPart(code, name) {
    if (!code) return;
    state.current.part = code;
    state.current.name = name || '';
    save(); renderAll();
    toast('料号：' + code + (name ? ' · ' + shortName(code, name) : ''));
  }

  function pickPart() {
    var wrap = document.createElement('div');
    var search = document.createElement('input');
    search.type = 'search';
    search.placeholder = '搜索料号或名称';
    wrap.appendChild(search);
    var usedBox = document.createElement('div');
    wrap.appendChild(usedBox);
    var allTitle = document.createElement('div');
    allTitle.className = 'sectitle';
    wrap.appendChild(allTitle);
    var ul = document.createElement('ul');
    ul.className = 'opt-list';
    wrap.appendChild(ul);
    var picked = null;

    function makeRow(code, name, right, cls) {
      var li = document.createElement('li');
      if (cls) li.className = cls;
      var c = document.createElement('span');
      c.className = 'code';
      c.textContent = code;
      li.appendChild(c);
      var nm = document.createElement('span');
      nm.className = 'nm';
      nm.textContent = shortName(code, name);
      li.appendChild(nm);
      if (right) {
        var r = document.createElement('span');
        r.className = 'n';
        r.textContent = right;
        li.appendChild(r);
      }
      li.addEventListener('click', function () {
        picked = { code: code, name: name || '' };
        d.close('pick');
      });
      return li;
    }

    function render(kw) {
      kw = (kw || '').toLowerCase();
      function match(code, name) {
        if (!kw) return true;
        return String(code).toLowerCase().indexOf(kw) >= 0
          || String(name || '').toLowerCase().indexOf(kw) >= 0;
      }

      // 1) 已有记录的料号排最上面：正在扫的这一批最可能接着用
      var used = usedPartGroups().filter(function (u) { return match(u.code, u.name); });
      usedBox.innerHTML = '';
      if (used.length) {
        var t = document.createElement('div');
        t.className = 'sectitle';
        t.textContent = '已有记录的料号 · 点一下直接选中';
        usedBox.appendChild(t);
        var u2 = document.createElement('ul');
        u2.className = 'opt-list';
        used.forEach(function (u) {
          var cur = (state.current.part === u.code && (state.current.name || '') === u.name);
          u2.appendChild(makeRow(u.code, u.name, u.count + ' 条' + (cur ? ' · 当前' : ''), cur ? 'on' : ''));
        });
        usedBox.appendChild(u2);
      }

      // 2) 料号库全量
      var list = state.parts.filter(function (p) { return match(p.code, p.name); });
      ul.innerHTML = '';
      allTitle.textContent = '料号库 · ' + list.length + ' 项';
      if (!list.length) {
        var li = document.createElement('li');
        li.style.color = '#A6AEBA';
        li.textContent = state.parts.length ? '没有匹配的料号' : '还没有料号，请到「设置」导入料号表';
        ul.appendChild(li);
        return;
      }
      list.slice(0, 300).forEach(function (p) {
        var cur = (state.current.part === p.code && (state.current.name || '') === (p.name || ''));
        ul.appendChild(makeRow(p.code, p.name, cur ? '当前' : '', cur ? 'on' : ''));
      });
    }
    render('');
    search.addEventListener('input', function () { render(search.value); });

    var d = dialog({
      title: '选择料号',
      sub: '已有记录的料号在最上面；同一料号有多个型号时注意选对那一行',
      body: wrap,
      buttons: [
        { label: '取消', value: null },
        { label: '手动输入', value: 'manual' }
      ],
      onClose: function (v) {
        if (v === 'pick' && picked) {
          selectPart(picked.code, picked.name);
        } else if (v === 'manual') {
          textDialog({
            title: '手动输入料号',
            sub: '输完料号后再输名称（可留空）',
            placeholder: '料号'
          }).then(function (code) {
            if (!code) return;
            textDialog({ title: '设备名称', sub: '料号 ' + code + ' 对应的名称', placeholder: '例如：台式机 5代' })
              .then(function (name) {
                var k = partKey({ code: code, name: name || '' });
                var exist = state.parts.some(function (p) { return partKey(p) === k; });
                if (!exist) { state.parts.push({ code: code, name: name || '' }); renderParts(); }
                selectPart(code, name || '');
              });
          });
        }
      }
    });
  }

  /* ---------- 开始扫描：继续扫描 / 新建扫描 ---------- */

  function currentReady() {
    var c = state.current;
    return !!(c.warehouse && c.pallet && c.part);
  }

  function kvRow(k, v) {
    var d = document.createElement('div');
    var sp = document.createElement('span');
    sp.textContent = k;
    var b = document.createElement('b');
    b.textContent = v || '未设置';
    d.appendChild(sp); d.appendChild(b);
    return d;
  }

  /** 点「开始扫描」先问：在原来记录上继续扫，还是新建库房/栈板/料号重新开始 */
  function chooseScanMode() {
    if (scanning) return;
    var c = state.current;
    var canContinue = currentReady();
    var wrap = document.createElement('div');
    wrap.className = 'scanmode';

    var box = document.createElement('div');
    box.className = 'sm-block ' + (canContinue ? 'on' : 'off');
    var h = document.createElement('div');
    h.className = 'sm-h';
    h.textContent = '继续扫描';
    var sub = document.createElement('div');
    sub.className = 'sm-sub';
    sub.textContent = '沿用当前库房、栈板、料号，在原有记录上追加';
    box.appendChild(h); box.appendChild(sub);
    if (canContinue) {
      var kv = document.createElement('div');
      kv.className = 'sm-kv';
      kv.appendChild(kvRow('库房', c.warehouse));
      kv.appendChild(kvRow('栈板', c.pallet));
      kv.appendChild(kvRow('料号', c.part + (c.name ? ' · ' + shortName(c.part, c.name) : '')));
      kv.appendChild(kvRow('已扫', '栈板 ' + palletCount() + ' 条 · 本料号 ' + partCount() + ' 条'));
      box.appendChild(kv);
    }
    wrap.appendChild(box);

    if (!canContinue) {
      var hint = document.createElement('div');
      hint.className = 'sm-hint';
      hint.textContent = '当前还没有完整的库房、栈板和料号，不能继续原来的记录；请点「新建扫描」。';
      wrap.appendChild(hint);
    }

    dialog({
      title: '开始扫描',
      sub: canContinue ? '继续上次记录，或新建库房 / 栈板 / 料号后开始' : '新建库房 / 栈板 / 料号后开始',
      body: wrap,
      buttons: [
        { label: '取消', value: null },
        { label: '继续扫描', value: 'continue', disabled: !canContinue },
        { label: '新建扫描', cls: 'primary', value: 'new' }
      ],
      onClose: function (v) {
        if (v === 'continue') startCamera();
        else if (v === 'new') newScanDialog();
      }
    });
  }

  /** 新建扫描：库房、栈板、料号/名称重新填，确认后直接开始扫描 */
  function newScanDialog() {
    var wrap = document.createElement('div');
    var inputs = {};
    var fields = [
      ['warehouse', '库房', '例如：A库 / 成品库'],
      ['pallet', '栈板编码', '例如：栈板 1 / PLT-001'],
      ['part', '料号', '例如：DSK05'],
      ['name', '名称', '例如：台式机5代（可留空）']
    ];
    fields.forEach(function (f) {
      var lab = document.createElement('label');
      lab.className = 'fld';
      var sp = document.createElement('span');
      sp.textContent = f[1];
      var i = document.createElement('input');
      i.type = 'text';
      i.placeholder = f[2];
      if (f[0] !== 'name') i.setAttribute('autocapitalize', 'characters');
      lab.appendChild(sp);
      lab.appendChild(i);
      wrap.appendChild(lab);
      inputs[f[0]] = i;
    });
    var pending = null;
    dialog({
      title: '新建扫描',
      sub: '新建库房、栈板、料号后开始，扫到的记录记在这组新条件下',
      body: wrap,
      buttons: [
        { label: '取消', value: null },
        {
          label: '开始扫描', cls: 'primary', value: 'ok',
          onClick: function () {
            var w = inputs.warehouse.value.trim();
            var p = inputs.pallet.value.trim().toUpperCase();
            var part = inputs.part.value.trim().toUpperCase();
            var name = inputs.name.value.trim();
            if (!w) { inputs.warehouse.focus(); toast('请填写库房'); return false; }
            if (!p) { inputs.pallet.focus(); toast('请填写栈板编码'); return false; }
            if (!part) { inputs.part.focus(); toast('请填写料号'); return false; }
            pending = { warehouse: w, pallet: p, part: part, name: name };
          }
        }
      ],
      onClose: function (v) {
        if (v !== 'ok' || !pending) return;
        var k = partKey({ code: pending.part, name: pending.name });
        if (!state.parts.some(function (x) { return partKey(x) === k; })) {
          state.parts.push({ code: pending.part, name: pending.name });
          renderParts();
        }
        state.current.warehouse = pending.warehouse;
        state.current.pallet = pending.pallet;
        state.current.part = pending.part;
        state.current.name = pending.name;
        palletOpen[groupKey(pending.warehouse, pending.pallet)] = true;
        save();
        renderAll();
        toast('新扫描：' + pending.warehouse + ' · ' + pending.pallet + ' · ' + pending.part, 1600);
        startCamera();
      }
    });
  }

  function bind() {
    document.querySelectorAll('.tab').forEach(function (t) {
      t.addEventListener('click', function () { setView(t.getAttribute('data-view')); });
    });

    $('btnWarehouse').addEventListener('click', pickWarehouse);
    $('btnPallet').addEventListener('click', pickPallet);
    $('btnPart').addEventListener('click', pickPart);
    $('btnHelp').addEventListener('click', showHelp);
    $('btnHelp2').addEventListener('click', showHelp);
    $('btnAbout').addEventListener('click', showAbout);
    $('btnCheckUpdate').addEventListener('click', checkUpdate);
    $('btnScanProfile').addEventListener('click', showScanProfile);
    $('searchBox').addEventListener('input', renderAllList);
    $('filterPallet').addEventListener('change', renderAllList);
    if (nativeScan) resetScanUI();
    else $('btnStart').addEventListener('click', chooseScanMode);

    $('btnManual').addEventListener('click', function () {
      textDialog({
        title: '手动输入 SN',
        sub: '条码磨损扫不出来时使用',
        placeholder: '输入或粘贴 SN',
        upper: true
      }).then(function (v) { if (v) onDecode(v); });
    });

    $('btnTorch').addEventListener('click', function () {
      if (!stream) return;
      var track = stream.getVideoTracks()[0];
      torchOn = !torchOn;
      track.applyConstraints({ advanced: [{ torch: torchOn }] }).then(function () {
        toast(torchOn ? '手电筒已开' : '手电筒已关', 900);
      }).catch(function () {
        torchOn = false;
        toast('该设备不支持手电筒');
      });
    });

    $('btnPause').addEventListener('click', function () {
      paused = !paused;
      $('btnPause').textContent = paused ? '继续扫码' : '暂停扫码';
      $('scanner').classList.toggle('paused', paused);
      toast(paused ? '已暂停扫描，点「继续扫码」恢复' : '继续扫描', 1100);
    });

    $('filterPallet').addEventListener('change', renderAllList);

    $('btnAddPart').addEventListener('click', function () {
      textDialog({ title: '添加料号', placeholder: '料号，例如 DSK05', upper: true }).then(function (code) {
        if (!code) return;
        textDialog({ title: '设备名称', sub: '料号 ' + code, placeholder: '例如：台式机 5代' }).then(function (name) {
          var k = partKey({ code: code, name: name || '' });
          if (state.parts.some(function (p) { return partKey(p) === k; })) { toast('该料号+名称已存在'); return; }
          state.parts.push({ code: code, name: name || '' });
          save(); renderParts();
          toast('已添加 ' + code + (name ? ' · ' + name : ''));
        });
      });
    });

    $('btnImportParts').addEventListener('click', function () {
      $('fileInput').dataset.mode = 'parts';
      $('fileInput').value = '';
      $('fileInput').click();
    });

    $('btnAddStatus').addEventListener('click', function () {
      textDialog({ title: '添加状态', placeholder: '例如：待检' }).then(function (v) {
        if (!v) return;
        if (state.statuses.indexOf(v) >= 0) { toast('该状态已存在'); return; }
        state.statuses.push(v);
        save(); renderStatusChips(); renderStatusEditor();
      });
    });

    $('chkQr').addEventListener('change', function () {
      state.opts.qr = this.checked;
      save();
      if (scanning) { stopCamera(); setTimeout(startCamera, 300); }
      toast(this.checked ? '已开启二维码识别' : '已关闭二维码识别', 1200);
    });
    $('chkDedupe').addEventListener('change', function () { state.opts.dedupe = this.checked; save(); });
    $('chkSound').addEventListener('change', function () { state.opts.sound = this.checked; save(); });
    $('chkVibe').addEventListener('change', function () { state.opts.vibe = this.checked; save(); });
    $('chkAwake').addEventListener('change', function () {
      state.opts.keepAwake = this.checked;
      save();
      applyKeepAwake();
      toast(this.checked ? '使用中保持屏幕常亮' : '已关闭防锁屏，按系统设置自动息屏', 1500);
    });
    $('chkStrip').addEventListener('change', function () {
      state.opts.stripPrefix = this.checked;
      save();
      renderFields(); renderParts(); renderAllList();
      toast(this.checked ? '导出名称将去掉料号前缀' : '导出名称保持原样', 1500);
    });

    $('btnExportXlsx').addEventListener('click', exportXlsx);
    $('btnExportCsv').addEventListener('click', exportCsv);
    if ($('btnSaveWarnExport')) {
      $('btnSaveWarnExport').addEventListener('click', function () {
        if (state.records.length) exportXlsx();
        else toast('还没有记录可导出');
      });
    }
    $('btnImportCsv').addEventListener('click', function () {
      $('fileInput').dataset.mode = 'records';
      $('fileInput').value = '';
      $('fileInput').click();
    });

    $('btnClearAll').addEventListener('click', function () {
      if (!state.records.length) { toast('没有记录'); return; }
      confirmDialog('清空全部记录', '将删除 ' + state.records.length + ' 条记录，无法恢复。建议先导出备份。', '确认清空', true)
        .then(function (ok) {
          if (!ok) return;
          state.records = [];
          save(); renderAll();
          toast('已清空');
        });
    });

    $('fileInput').addEventListener('change', function () {
      var f = this.files && this.files[0];
      if (!f) return;
      importTable(f, this.dataset.mode || 'parts');
      this.value = '';
    });

    document.addEventListener('visibilitychange', function () {
      // 切到后台前如果主存储还处于失败状态，再抢救写一次
      if (document.hidden && saveBroken) save();
      // 网页版切回前台时系统会收走唤醒锁，重新申请
      if (!document.hidden && state.opts.keepAwake !== false) requestWake();
      if (nativeScan) return;
      if (document.hidden) {
        if (scanning) { stopCamera(); resumeScan = true; }
      } else if (resumeScan) {
        resumeScan = false;
        setTimeout(startCamera, 250);
      }
    });
  }

  /* ---------- 启动 ---------- */

  bind();
  renderAll();
  applyKeepAwake();
  $('verText').textContent = 'V' + APP_INFO.version;
  // 启动即落盘一次：把从备份/日志恢复出来的状态并回主存储，同时确认本机存储可用
  save();
  if (bootRecovery.backup || bootRecovery.journal) {
    setTimeout(function () {
      if (bootRecovery.backup) toast('主数据异常，已从备份恢复 ' + bootRecovery.backup + ' 条记录', 3200);
      else toast('已补回上次未保存的 ' + bootRecovery.journal + ' 条记录', 3200);
    }, 900);
  }

  // 首次打开自动弹一次简版说明，之后靠顶栏「?」和设置页进入
  try {
    if (!localStorage.getItem(HELP_KEY)) setTimeout(showHelp, 700);
  } catch (e) {}

  if (!bridge && 'serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('./sw.js').catch(function () {});
    });
  }
})();
