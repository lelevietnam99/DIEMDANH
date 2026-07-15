/**
 * PQQ Kiosk — Offline-First attendance client.
 * Scan never calls the network. Sync only via:
 * 1) Idle 1 min after last scan (only while page/PWA is alive)
 * 2) Manual «Gửi điểm danh»
 * 3) Browser online again with pending records
 *
 * Calendar / buổi: always Asia/Ho_Chi_Minh (aligned with server job 23:59).
 * Day rollover: clears attended for the new VN day; pending queue is kept.
 * Sync deadline: warn from 23:45 VN if queue still has records (ops: sync before 23:50).
 *
 * Dedup (device): max 1 accept per studentId|session per VN day
 * (`pqq_kiosk_attended`); debounce is UX-only. Attended persists after sync.
 *
 * Sync retry: max 3 attempts, backoff 2s → 4s, then stop with clear error UX.
 * Failed sync never clears the local queue.
 *
 * Device identity: `pqq_kiosk_device_id` (UUID) tagged on each scan + LOG row.
 * Hard reset: purge this deviceId from LOG_DIEMDANH, then wipe local queue/attended.
 *
 * UI channels:
 * - Overlay (#feedback): scan result + idle hint
 * - Pill (#statusLine): system state
 * - Label (#dataStatus): queue / sending / lasting errors
 * - Snackbar (#snackbar): send OK / send fail / storage full / deadline
 */
(function () {
  'use strict';

  var STORAGE_RECORDS = 'pqq_kiosk_records';
  /** Persisted unique attendance keys for today: { date, keys: { "ID|Session": true } }. */
  var STORAGE_ATTENDED = 'pqq_kiosk_attended';
  /** Stable per-browser device id for LOG staging + hard reset scope. */
  var STORAGE_DEVICE_ID = 'pqq_kiosk_device_id';
  var SYNC_URL =
    'https://script.google.com/macros/s/AKfycbw9nu8bqHxFm_-4RNQpuCwhnWtYTzlJRCC0YwZjpyfa5rYxXxeGeehyU6oBo5g9_-lKvQ/exec';
  var TZ_VN = 'Asia/Ho_Chi_Minh';
  var DEBOUNCE_MS = 2500;
  var BACKOFF_START_MS = 2000;
  var BACKOFF_MAX_MS = 4000;
  var MAX_SYNC_ATTEMPTS = 3;
  /** Auto-sync after no new scan for this long (page must be alive; online + pending). */
  var IDLE_SYNC_MS = 1 * 60 * 1000;
  var MANUAL_STAGGER_MAX_MS = 2000;
  var SNACKBAR_MS = 2800;
  var SNACKBAR_FAIL_MS = 4000;
  var SNACKBAR_WARN_MS = 5000;
  /** Poll for VN day change + sync-deadline window. */
  var DAY_CHECK_MS = 30 * 1000;
  /** Start sticky warning if pending queue and VN time >= this. */
  var SYNC_WARN_HOUR = 23;
  var SYNC_WARN_MINUTE = 45;
  /** Ops cutoff (docs §4.4): sync before 23:50 VN. */
  var SYNC_DEADLINE_HOUR = 23;
  var SYNC_DEADLINE_MINUTE = 50;

  var IDLE_GUIDE = 'Đưa mã QR vào khung quét';
  var MSG = {
    ready: 'Sẵn sàng điểm danh',
    scanOk: 'Đã điểm danh',
    scanDup: 'Đã điểm danh rồi',
    scanBad: 'Không nhận diện được mã',
    offline: 'Không có mạng',
    offlineSticky: 'Đã lưu trên máy · gửi khi có mạng',
    pending: function (n) {
      return 'Còn ' + n + ' võ sinh chưa gửi lên hệ thống';
    },
    sending: 'Đang gửi điểm danh…',
    sendingRetry: function (nextAttempt, maxAttempts, sec) {
      return (
        'Đang gửi lại… (lần ' +
        nextAttempt +
        '/' +
        maxAttempts +
        ', sau ' +
        sec +
        's)'
      );
    },
    sendOk: 'Đã gửi hết điểm danh',
    sendPartial: function (n) {
      return 'Còn ' + n + ' võ sinh chưa gửi được — kiểm tra mã QR';
    },
    sendFailStatus: 'Gửi thất bại',
    sendFailSnack: 'Không gửi được — dữ liệu vẫn trên máy, bấm Gửi lại',
    storageFull: 'Máy đầy bộ nhớ — chưa lưu được',
    cameraFail: 'Không mở được camera',
    cameraHint: 'Bật Camera rồi bấm Thử lại',
    /** Pre-cutoff (23:45–23:49 VN). */
    syncDeadline: function (n) {
      return 'Còn ' + n + ' võ sinh chưa gửi lên hệ thống — gửi trước 23:50';
    },
    syncDeadlineSnack: function (n) {
      return (
        'Còn ' + n + ' võ sinh chưa gửi lên hệ thống — gửi trước 23:50 (đóng sổ 23:59)'
      );
    },
    /** After 23:50 VN, before / during nightly job. */
    syncDeadlinePast: function (n) {
      return 'Còn ' + n + ' võ sinh chưa gửi — đã qua 23:50, gửi ngay trước đóng sổ';
    },
    dayRollover: 'Ngày mới — sẵn sàng điểm danh',
    dayRolloverPending: function (n) {
      return (
        'Ngày mới · còn ' + n + ' võ sinh chưa gửi lên hệ thống — bấm Gửi điểm danh'
      );
    },
    btnSend: 'Gửi điểm danh',
    btnSendCount: function (n) {
      return 'Gửi điểm danh (' + n + ' võ sinh)';
    },
    btnReset: 'Reset cứng thiết bị',
    resetBusy: 'Đang gửi điểm danh — đợi xong rồi reset',
    resetCancelling: 'Đang reset thiết bị…',
    resetOk: 'Đã reset thiết bị — sẵn sàng điểm danh lại',
    resetOkLocal: 'Đã xóa dữ liệu trên máy (chưa xóa được trên hệ thống)',
    resetFail: 'Reset trên hệ thống thất bại — dữ liệu máy vẫn giữ'
  };

  var els = {
    statusLine: document.getElementById('statusLine'),
    feedback: document.getElementById('feedback'),
    todayNum: document.getElementById('todayNum'),
    dataStatus: document.getElementById('dataStatus'),
    snackbar: document.getElementById('snackbar'),
    btnSync: document.getElementById('btnSync'),
    btnHardReset: document.getElementById('btnHardReset'),
    btnCameraRetry: document.getElementById('btnCameraRetry'),
    resetDialog: document.getElementById('resetDialog'),
    btnResetConfirm: document.getElementById('btnResetConfirm'),
    btnResetCancel: document.getElementById('btnResetCancel')
  };

  var html5QrCode = null;
  var scanning = false;
  var lastScanId = '';
  var lastScanAt = 0;
  var lastBadQrAt = 0;
  var syncing = false;
  var resetting = false;
  var justSyncedOk = false;
  var lastSyncFailed = false;
  /** @type {null|'network'|'partial'} */
  var lastFailKind = null;
  var audioCtx = null;
  var idleSyncTimer = null;
  var feedbackResetTimer = null;
  var snackbarTimer = null;
  var dayCheckTimer = null;
  /** @type {string} yyyy-MM-dd VN — last observed calendar day. */
  var lastKnownDateKey = '';
  /** yyyy-MM-dd VN — snackbar for sync deadline shown once per day. */
  var syncDeadlineWarnedKey = '';
  var lastLabelKey = '';
  var lastSnackbarKey = '';
  /** @type {null|function(boolean): void} */
  var resetDialogResolver = null;
  var resetDialogCloseTimer = null;

  function loadRecords() {
    try {
      var raw = localStorage.getItem(STORAGE_RECORDS);
      var list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list : [];
    } catch (e) {
      return [];
    }
  }

  function createDeviceId_() {
    try {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
      }
    } catch (e) {
      // fall through
    }
    return (
      'dev-' +
      Date.now().toString(36) +
      '-' +
      Math.random().toString(36).slice(2, 12) +
      Math.random().toString(36).slice(2, 8)
    );
  }

  /** Stable UUID for this browser/kiosk profile. Kept across hard reset. */
  function getDeviceId() {
    try {
      var existing = localStorage.getItem(STORAGE_DEVICE_ID);
      if (existing && String(existing).trim()) {
        return String(existing).trim();
      }
      var id = createDeviceId_();
      localStorage.setItem(STORAGE_DEVICE_ID, id);
      return id;
    } catch (e) {
      console.error('[PQQ] deviceId unavailable', e);
      return createDeviceId_();
    }
  }

  /** Wipe queue + attended only. Keeps deviceId so orphan LOG rows stay deletable. */
  function wipeLocalAttendanceState() {
    try {
      localStorage.removeItem(STORAGE_RECORDS);
      localStorage.removeItem(STORAGE_ATTENDED);
    } catch (e) {
      console.error('[PQQ] local wipe failed', e);
    }
    if (idleSyncTimer) {
      clearTimeout(idleSyncTimer);
      idleSyncTimer = null;
    }
    lastSyncFailed = false;
    lastFailKind = null;
    lastLabelKey = '';
    justSyncedOk = false;
    lastScanId = '';
    lastScanAt = 0;
  }

  /** Unique student IDs still waiting to sync (friendlier than raw queue length). */
  function countPendingStudents(records) {
    var list = records || loadRecords();
    var seen = {};
    for (var i = 0; i < list.length; i++) {
      var id = String((list[i] && list[i].id) || '').trim();
      if (id) {
        seen[id] = true;
      }
    }
    return Object.keys(seen).length;
  }

  function saveRecords(records) {
    try {
      localStorage.setItem(STORAGE_RECORDS, JSON.stringify(records));
      return true;
    } catch (e) {
      console.error('[PQQ] localStorage save failed', e);
      showSnackbar('error', MSG.storageFull);
      return false;
    }
  }

  function recordKey(rec) {
    return String(rec.id || '') + '|' + String(rec.timestamp || '');
  }

  /**
   * Remove only records that were in the sent batch and not listed in keepIds.
   * keepIds = missing club (retry later). Duplicates must NOT be in keepIds —
   * they are cleared after a successful sync response.
   * Scans that arrived during sync (not in sentKeys) stay in the queue.
   */
  function removeSentRecords(sentBatch, keepIds) {
    var keep = {};
    if (keepIds && keepIds.length) {
      for (var i = 0; i < keepIds.length; i++) {
        keep[String(keepIds[i])] = true;
      }
    }
    var sentKeys = {};
    for (var s = 0; s < sentBatch.length; s++) {
      sentKeys[recordKey(sentBatch[s])] = true;
    }
    var current = loadRecords();
    var remaining = current.filter(function (r) {
      if (keep[String(r.id)]) {
        return true;
      }
      return !sentKeys[recordKey(r)];
    });
    saveRecords(remaining);
    return remaining.length;
  }

  /**
   * Wall-clock parts in Asia/Ho_Chi_Minh (aligned with Apps Script CONFIG.TIMEZONE).
   * @param {Date} [date]
   * @returns {{ year: string, month: string, day: string, hour: number, minute: number }}
   */
  function getVnParts(date) {
    var d = date instanceof Date ? date : new Date();
    if (isNaN(d.getTime())) {
      d = new Date();
    }
    var parts = new Intl.DateTimeFormat('en-US', {
      timeZone: TZ_VN,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(d);
    var map = {};
    for (var i = 0; i < parts.length; i++) {
      if (parts[i].type !== 'literal') {
        map[parts[i].type] = parts[i].value;
      }
    }
    var hour = Number(map.hour);
    // Some engines report midnight as 24.
    if (hour === 24) {
      hour = 0;
    }
    return {
      year: map.year,
      month: map.month,
      day: map.day,
      hour: hour,
      minute: Number(map.minute)
    };
  }

  /** yyyy-MM-dd in Asia/Ho_Chi_Minh. */
  function todayKey() {
    var p = getVnParts();
    return p.year + '-' + p.month + '-' + p.day;
  }

  /** Business date (VN) for a queued record. */
  function recordDateKeyVn(rec) {
    var ts = rec && rec.timestamp ? new Date(rec.timestamp) : new Date();
    if (isNaN(ts.getTime())) {
      ts = new Date();
    }
    var p = getVnParts(ts);
    return p.year + '-' + p.month + '-' + p.day;
  }

  function vnMinutesOfDay(date) {
    var p = getVnParts(date);
    return p.hour * 60 + p.minute;
  }

  function isPastSyncDeadline() {
    return vnMinutesOfDay() >= SYNC_DEADLINE_HOUR * 60 + SYNC_DEADLINE_MINUTE;
  }

  /** True from 23:45 VN until end of day — sticky queue warning window. */
  function isInSyncWarnWindow() {
    return vnMinutesOfDay() >= SYNC_WARN_HOUR * 60 + SYNC_WARN_MINUTE;
  }

  /** Buổi by VN hour: Sang 05–11, Chieu 11–17, Toi otherwise. */
  function sessionFromHour(date) {
    var h = getVnParts(date || new Date()).hour;
    if (h >= 5 && h < 11) {
      return 'Sang';
    }
    if (h >= 11 && h < 17) {
      return 'Chieu';
    }
    return 'Toi';
  }

  function attendanceKey(id, session) {
    return String(id || '') + '|' + String(session || '');
  }

  function loadAttendedStore() {
    try {
      var raw = localStorage.getItem(STORAGE_ATTENDED);
      var obj = raw ? JSON.parse(raw) : null;
      if (!obj || typeof obj !== 'object') {
        return { date: todayKey(), keys: {} };
      }
      if (obj.date !== todayKey()) {
        return { date: todayKey(), keys: {} };
      }
      var keys = obj.keys && typeof obj.keys === 'object' ? obj.keys : {};
      return { date: obj.date, keys: keys };
    } catch (e) {
      return { date: todayKey(), keys: {} };
    }
  }

  function saveAttendedStore(store) {
    try {
      localStorage.setItem(STORAGE_ATTENDED, JSON.stringify(store));
      return true;
    } catch (e) {
      console.error('[PQQ] attended save failed', e);
      showSnackbar('error', MSG.storageFull);
      return false;
    }
  }

  function hasAttended(id, session) {
    var store = loadAttendedStore();
    return !!store.keys[attendanceKey(id, session)];
  }

  function markAttended(id, session) {
    var store = loadAttendedStore();
    store.keys[attendanceKey(id, session)] = true;
    return saveAttendedStore(store);
  }

  /** Unique student IDs marked attended today (any session). */
  function countUniqueToday() {
    var store = loadAttendedStore();
    var seen = {};
    var keys = Object.keys(store.keys);
    for (var i = 0; i < keys.length; i++) {
      if (!store.keys[keys[i]]) {
        continue;
      }
      var id = keys[i].split('|')[0];
      if (id) {
        seen[id] = true;
      }
    }
    return Object.keys(seen).length;
  }

  /**
   * Hydrate today's attended from pending queue + drop duplicate
   * date|id|session rows (keep first). Yesterday's pending stay in queue
   * but do not block re-scan after VN day rollover.
   */
  function migrateAttendanceState() {
    var records = loadRecords();
    var store = loadAttendedStore();
    var today = todayKey();
    var seen = {};
    var unique = [];
    var changed = false;

    for (var i = 0; i < records.length; i++) {
      var r = records[i] || {};
      var id = String(r.id || '').trim();
      if (!id) {
        changed = true;
        continue;
      }
      var session = String(
        r.session || sessionFromHour(r.timestamp ? new Date(r.timestamp) : new Date())
      ).trim();
      var dateKey = recordDateKeyVn(r);
      var key = attendanceKey(id, session);
      var queueKey = dateKey + '|' + key;
      if (dateKey === today) {
        store.keys[key] = true;
      }
      if (seen[queueKey]) {
        changed = true;
        continue;
      }
      seen[queueKey] = true;
      if (!r.session) {
        r.session = session;
        changed = true;
      }
      unique.push(r);
    }

    if (changed || unique.length !== records.length) {
      saveRecords(unique);
    }
    saveAttendedStore(store);

    // Drop legacy counter key if present (count now derived from attended).
    try {
      localStorage.removeItem('pqq_kiosk_today');
    } catch (e) {
      // ignore
    }
  }

  /**
   * Persist empty attended for the new VN day, refresh counter, warn if
   * yesterday's scans are still waiting to sync.
   */
  function onDayRollover(prevDate, newDate) {
    console.log('[PQQ] Day rollover VN', prevDate, '→', newDate);
    saveAttendedStore({ date: newDate, keys: {} });
    // Re-hydrate only today's pending (if any arrived after midnight).
    migrateAttendanceState();
    lastLabelKey = '';
    justSyncedOk = false;
    var pending = countPendingStudents();
    refreshUi();
    if (pending > 0) {
      showSnackbar('warn', MSG.dayRolloverPending(pending), SNACKBAR_WARN_MS);
      if (!syncing) {
        showDataLabel('deadline', MSG.dayRolloverPending(pending), { force: true });
      }
    } else {
      setStatus('ready', MSG.dayRollover);
    }
  }

  function checkDayBoundary() {
    var nowKey = todayKey();
    if (!lastKnownDateKey) {
      lastKnownDateKey = nowKey;
    } else if (nowKey !== lastKnownDateKey) {
      var prev = lastKnownDateKey;
      lastKnownDateKey = nowKey;
      syncDeadlineWarnedKey = '';
      onDayRollover(prev, nowKey);
    }
    maybeWarnSyncDeadline();
  }

  /** One snackbar per VN day when entering 23:45+ with a non-empty queue. */
  function maybeWarnSyncDeadline() {
    var pending = countPendingStudents();
    if (pending === 0 || !isInSyncWarnWindow()) {
      return;
    }
    var key = todayKey();
    if (syncDeadlineWarnedKey === key) {
      return;
    }
    syncDeadlineWarnedKey = key;
    showSnackbar('warn', MSG.syncDeadlineSnack(pending), SNACKBAR_WARN_MS);
    if (!syncing) {
      refreshUi();
    }
  }

  function startDayWatch() {
    lastKnownDateKey = todayKey();
    if (dayCheckTimer) {
      clearInterval(dayCheckTimer);
    }
    dayCheckTimer = setInterval(checkDayBoundary, DAY_CHECK_MS);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') {
        checkDayBoundary();
      }
    });
    window.addEventListener('focus', checkDayBoundary);
    // Catch devices that load mid-window already past 23:45.
    maybeWarnSyncDeadline();
  }

  function setStatus(state, text) {
    els.statusLine.dataset.state = state;
    els.statusLine.textContent = text;
    if (state === 'sending' || state === 'syncing') {
      els.statusLine.classList.add('pulse');
    } else {
      els.statusLine.classList.remove('pulse');
    }
  }

  function updateSendButton(pending) {
    if (!els.btnSync) {
      return;
    }
    if (pending > 0) {
      els.btnSync.textContent = MSG.btnSendCount(pending);
    } else {
      els.btnSync.textContent = MSG.btnSend;
    }
  }

  function setCameraRetryVisible(visible) {
    if (!els.btnCameraRetry) {
      return;
    }
    els.btnCameraRetry.hidden = !visible;
    if (els.btnSync) {
      els.btnSync.hidden = !!visible;
    }
    if (els.btnHardReset) {
      els.btnHardReset.hidden = !!visible;
    }
  }

  function clearDataStatus() {
    lastLabelKey = '';
    els.dataStatus.textContent = '';
    els.dataStatus.dataset.state = 'idle';
    els.dataStatus.classList.remove('is-loading', 'is-label');
    els.dataStatus.hidden = true;
  }

  /** Label footer — trạng thái bền (pending / offline / lỗi còn tồn / đang gửi). */
  function showDataLabel(state, text, opts) {
    opts = opts || {};
    var key = state + ':' + text;
    if (!opts.force && key === lastLabelKey) {
      return;
    }
    lastLabelKey = key;
    els.dataStatus.hidden = false;
    els.dataStatus.dataset.state = state;
    els.dataStatus.classList.add('is-label');
    if (opts.loading) {
      els.dataStatus.classList.add('is-loading');
    } else {
      els.dataStatus.classList.remove('is-loading');
    }
    els.dataStatus.textContent = text;
  }

  function showDataLoading(text) {
    showDataLabel('sending', text || MSG.sending, { loading: true, force: true });
  }

  /**
   * Snackbar góc — chỉ kết quả thao tác. Không dùng cho pending/status bền.
   * @param {'ok'|'error'|'warn'} state
   * @param {string} text
   * @param {number} [ms]
   */
  function showSnackbar(state, text, ms) {
    if (!els.snackbar) {
      return;
    }
    ms = ms || SNACKBAR_MS;
    var key = state + ':' + text;
    if (key === lastSnackbarKey && !els.snackbar.hidden) {
      return;
    }
    lastSnackbarKey = key;
    if (snackbarTimer) {
      clearTimeout(snackbarTimer);
    }
    els.snackbar.hidden = false;
    els.snackbar.dataset.state = state;
    els.snackbar.textContent = text;
    void els.snackbar.offsetWidth;
    els.snackbar.style.animation = 'none';
    void els.snackbar.offsetWidth;
    els.snackbar.style.animation = '';
    snackbarTimer = setTimeout(function () {
      snackbarTimer = null;
      lastSnackbarKey = '';
      justSyncedOk = false;
      els.snackbar.hidden = true;
      els.snackbar.textContent = '';
      els.snackbar.dataset.state = 'idle';
    }, ms);
  }

  function isOnline() {
    return navigator.onLine !== false;
  }

  function deadlineLabelForPending(pending) {
    if (isPastSyncDeadline()) {
      return MSG.syncDeadlinePast(pending);
    }
    return MSG.syncDeadline(pending);
  }

  function refreshUi() {
    var records = loadRecords();
    var pending = records.length;
    var pendingStudents = countPendingStudents(records);
    var today = countUniqueToday();
    if (els.todayNum) {
      els.todayNum.textContent = String(today);
    }
    updateSendButton(pendingStudents);

    if (els.btnHardReset) {
      els.btnHardReset.disabled = !!syncing || !!resetting;
    }

    if (syncing || resetting) {
      if (resetting) {
        showDataLoading(MSG.resetCancelling);
      } else if (els.dataStatus.dataset.state !== 'sending') {
        showDataLoading(MSG.sending);
      }
      els.btnSync.disabled = true;
      return;
    }

    if (pending > 0) {
      els.btnSync.disabled = false;
      if (!isOnline()) {
        showDataLabel('offline', MSG.offlineSticky);
        setStatus('offline', MSG.offline);
      } else if (isInSyncWarnWindow()) {
        showDataLabel('deadline', deadlineLabelForPending(pendingStudents));
        if (
          els.statusLine.dataset.state !== 'error' &&
          els.statusLine.dataset.state !== 'sending'
        ) {
          setStatus('ready', MSG.ready);
        }
      } else if (lastSyncFailed) {
        if (lastFailKind === 'partial') {
          showDataLabel('error', MSG.sendPartial(pendingStudents));
        } else {
          showDataLabel('error', MSG.pending(pendingStudents));
        }
        if (els.statusLine.dataset.state !== 'error') {
          setStatus('error', MSG.sendFailStatus);
        }
      } else {
        showDataLabel('pending', MSG.pending(pendingStudents));
        if (
          els.statusLine.dataset.state === 'error' ||
          els.statusLine.dataset.state === 'sending'
        ) {
          setStatus('ready', MSG.ready);
        }
      }
      return;
    }

    els.btnSync.disabled = true;
    if (justSyncedOk) {
      justSyncedOk = false;
      clearDataStatus();
      showSnackbar('ok', MSG.sendOk);
      setStatus('ready', MSG.ready);
    } else if (
      lastLabelKey === '' ||
      els.dataStatus.dataset.state === 'sending' ||
      els.dataStatus.dataset.state === 'pending' ||
      els.dataStatus.dataset.state === 'error' ||
      els.dataStatus.dataset.state === 'offline' ||
      els.dataStatus.dataset.state === 'deadline'
    ) {
      clearDataStatus();
    }
    if (isOnline() && els.statusLine.dataset.state === 'offline') {
      setStatus('ready', MSG.ready);
    }
  }

  function setFeedback(text, kind) {
    els.feedback.textContent = text;
    els.feedback.classList.remove('flash', 'dup', 'shake', 'checking');
    void els.feedback.offsetWidth;
    if (kind === 'ok') {
      els.feedback.classList.add('flash');
    } else if (kind === 'dup') {
      els.feedback.classList.add('dup', 'shake');
      if (navigator.vibrate) {
        navigator.vibrate([20, 40, 20]);
      }
    }
    if (feedbackResetTimer) {
      clearTimeout(feedbackResetTimer);
    }
    feedbackResetTimer = setTimeout(function () {
      if (!syncing) {
        els.feedback.textContent = IDLE_GUIDE;
        els.feedback.classList.remove('flash', 'dup', 'shake', 'checking');
      }
    }, 2800);
  }

  function playBeep() {
    try {
      if (!audioCtx) {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      }
      var osc = audioCtx.createOscillator();
      var gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 880;
      gain.gain.value = 0.05;
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start();
      osc.stop(audioCtx.currentTime + 0.08);
    } catch (e) {
      // Audio optional
    }
    if (navigator.vibrate) {
      navigator.vibrate(30);
    }
  }

  /**
   * Parse QR: JSON {"id","clubId","name"} or bare / URL containing PQQ####.
   * @returns {{ id: string, clubId: string, name: string }|null}
   */
  function parseQr(text) {
    var value = String(text || '').trim();
    if (!value) {
      return null;
    }

    if (value.charAt(0) === '{') {
      try {
        var obj = JSON.parse(value);
        var idFromJson = String(obj.id || obj.studentId || '').trim();
        var pqqMatch = idFromJson.match(/PQQ\d+/i);
        if (pqqMatch) {
          idFromJson = pqqMatch[0].toUpperCase();
        }
        if (!idFromJson) {
          return null;
        }
        return {
          id: idFromJson,
          clubId: String(obj.clubId || obj.clb || '').trim(),
          name: String(obj.name || obj.hoTen || '').trim()
        };
      } catch (e) {
        // Fall through to bare-id parse
      }
    }

    var match = value.match(/PQQ\d+/i);
    if (match) {
      return { id: match[0].toUpperCase(), clubId: '', name: '' };
    }
    return null;
  }

  function scheduleIdleSync() {
    if (idleSyncTimer) {
      clearTimeout(idleSyncTimer);
    }
    idleSyncTimer = setTimeout(function () {
      tryAutoSync('idle');
    }, IDLE_SYNC_MS);
  }

  function onScanSuccess(decodedText) {
    var t0 = performance.now();
    var parsed = parseQr(decodedText);
    var now = Date.now();

    if (!parsed || !parsed.id) {
      if (now - lastBadQrAt < DEBOUNCE_MS) {
        return;
      }
      lastBadQrAt = now;
      setFeedback(MSG.scanBad, 'dup');
      return;
    }

    // Camera debounce only (UX) — business dedupe is id|session below.
    if (parsed.id === lastScanId && now - lastScanAt < DEBOUNCE_MS) {
      return;
    }
    lastScanId = parsed.id;
    lastScanAt = now;

    var session = sessionFromHour(new Date());
    if (hasAttended(parsed.id, session)) {
      setFeedback(MSG.scanDup, 'dup');
      return;
    }

    if (!markAttended(parsed.id, session)) {
      return;
    }

    var records = loadRecords();
    records.push({
      id: parsed.id,
      timestamp: new Date().toISOString(),
      clubId: parsed.clubId || '',
      name: parsed.name || '',
      session: session,
      deviceId: getDeviceId()
    });
    if (!saveRecords(records)) {
      // Roll back attended mark so HLV can retry when storage frees up.
      var store = loadAttendedStore();
      delete store.keys[attendanceKey(parsed.id, session)];
      saveAttendedStore(store);
      return;
    }
    justSyncedOk = false;

    var elapsed = performance.now() - t0;
    setFeedback(MSG.scanOk, 'ok');
    // Pill stays ready/offline — scan result chỉ trên overlay
    if (!isOnline()) {
      setStatus('offline', MSG.offline);
    } else if (els.statusLine.dataset.state === 'ok' || els.statusLine.dataset.state === 'ready') {
      setStatus('ready', MSG.ready);
    }
    refreshUi();

    playBeep();
    scheduleIdleSync();

    if (elapsed > 100) {
      console.warn('[PQQ] Scan UI latency ms:', elapsed.toFixed(1));
    } else {
      console.log('[PQQ] Scan UI latency ms:', elapsed.toFixed(1));
    }
  }

  function clubStaggerMs(clubId) {
    if (!clubId) {
      return Math.floor(Math.random() * 15000);
    }
    var hash = 0;
    for (var i = 0; i < clubId.length; i++) {
      hash = (hash * 31 + clubId.charCodeAt(i)) >>> 0;
    }
    return (hash % 15) * 1000;
  }

  function sleep(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  async function postBatch(url, payload) {
    var response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload),
      redirect: 'follow'
    });
    var text = await response.text();
    var data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      throw new Error('Invalid JSON response from server');
    }
    if (!response.ok || !data.success) {
      throw new Error((data && data.error) || 'Send failed');
    }
    return data;
  }

  /** After max retries: leave sending UI, keep queue, restore button via refreshUi. */
  function finishSyncNetworkFailure() {
    justSyncedOk = false;
    lastSyncFailed = true;
    lastFailKind = 'network';
    lastLabelKey = '';
    setStatus('error', MSG.sendFailStatus);
    showSnackbar('error', MSG.sendFailSnack, SNACKBAR_FAIL_MS);
  }

  function finishSyncOffline() {
    justSyncedOk = false;
    lastSyncFailed = true;
    lastFailKind = 'network';
    lastLabelKey = '';
    setStatus('offline', MSG.offline);
  }

  /**
   * @param {{ manual?: boolean }} [opts]
   */
  async function syncWithBackoff(opts) {
    opts = opts || {};
    if (syncing) {
      return;
    }

    if (loadRecords().length === 0) {
      refreshUi();
      return;
    }

    if (!isOnline()) {
      setStatus('offline', MSG.offline);
      refreshUi();
      return;
    }

    syncing = true;
    els.btnSync.disabled = true;
    setStatus('sending', MSG.sending);
    showDataLoading(MSG.sending);

    /** @type {null|'network'|'offline'} */
    var terminalFail = null;

    var preview = loadRecords();
    var staggerClub = (preview[0] && preview[0].clubId) || '';
    var stagger = clubStaggerMs(staggerClub);
    if (opts.manual) {
      stagger = Math.min(stagger, MANUAL_STAGGER_MAX_MS);
    }
    if (stagger > 0) {
      showDataLoading(MSG.sending);
      await sleep(stagger);
    }

    // Re-read after stagger so mid-wait scans are included in this batch.
    var records = loadRecords();
    if (records.length === 0) {
      syncing = false;
      setStatus('ready', MSG.ready);
      refreshUi();
      return;
    }

    var delay = BACKOFF_START_MS;
    var attempt = 0;

    try {
      while (attempt < MAX_SYNC_ATTEMPTS) {
        attempt += 1;
        try {
          var deviceId = getDeviceId();
          var payload = {
            session: sessionFromHour(new Date()),
            deviceId: deviceId,
            records: records.map(function (r) {
              return {
                id: r.id,
                timestamp: r.timestamp,
                clubId: r.clubId || '',
                name: r.name || '',
                session: r.session || '',
                deviceId: r.deviceId || deviceId
              };
            })
          };
          var result = await postBatch(SYNC_URL, payload);
          // skippedIds = missing club (keep in queue). Duplicates are cleared.
          var skippedIds = Array.isArray(result.skippedIds) ? result.skippedIds : [];
          var remaining = removeSentRecords(records, skippedIds);
          lastSyncFailed = remaining > 0;
          lastFailKind = remaining > 0 ? 'partial' : null;
          lastLabelKey = '';
          justSyncedOk = remaining === 0;

          if (remaining > 0) {
            setStatus('error', MSG.sendFailStatus);
          } else {
            setStatus('ready', MSG.ready);
          }
          return;
        } catch (err) {
          console.error('[PQQ] Send attempt', attempt, err);
          if (attempt >= MAX_SYNC_ATTEMPTS) {
            terminalFail = 'network';
            return;
          }
          var waitSec = Math.round(delay / 1000);
          setStatus('sending', MSG.sending);
          showDataLoading(
            MSG.sendingRetry(attempt + 1, MAX_SYNC_ATTEMPTS, waitSec)
          );
          await sleep(delay);
          delay = Math.min(delay * 2, BACKOFF_MAX_MS);
          if (!isOnline()) {
            terminalFail = 'offline';
            return;
          }
          // Refresh batch on retry so mid-sync scans are included next attempt.
          records = loadRecords();
          if (records.length === 0) {
            lastSyncFailed = false;
            lastFailKind = null;
            justSyncedOk = false;
            setStatus('ready', MSG.ready);
            return;
          }
          showDataLoading(MSG.sending);
        }
      }
      terminalFail = 'network';
    } finally {
      syncing = false;
      if (terminalFail === 'network') {
        finishSyncNetworkFailure();
      } else if (terminalFail === 'offline') {
        finishSyncOffline();
      }
      refreshUi();
    }
  }

  function tryAutoSync(reason) {
    if (syncing) {
      return;
    }
    if (loadRecords().length === 0) {
      refreshUi();
      return;
    }
    if (!isOnline()) {
      setStatus('offline', MSG.offline);
      refreshUi();
      return;
    }
    console.log('[PQQ] Auto send:', reason || 'auto');
    syncWithBackoff({ manual: false });
  }

  async function startScanner() {
    if (scanning) {
      return;
    }
    if (typeof Html5Qrcode === 'undefined') {
      setStatus('error', MSG.cameraFail);
      els.feedback.textContent = MSG.cameraHint;
      setCameraRetryVisible(true);
      return;
    }

    try {
      if (!html5QrCode) {
        html5QrCode = new Html5Qrcode('reader');
      }
      await html5QrCode.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: { width: 250, height: 250 } },
        onScanSuccess,
        function () {}
      );
      scanning = true;
      setCameraRetryVisible(false);
      setStatus('ready', MSG.ready);
      els.feedback.textContent = IDLE_GUIDE;
    } catch (err) {
      console.error(err);
      setStatus('error', MSG.cameraFail);
      els.feedback.textContent = MSG.cameraHint;
      setCameraRetryVisible(true);
    }
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) {
      return;
    }
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('./sw.js').catch(function (err) {
        console.warn('[PQQ] SW register failed', err);
      });
    });
  }

  /**
   * Custom confirm dialog (no window.confirm).
   * @returns {Promise<boolean>} true if user tapped Đồng ý
   */
  function openResetConfirmDialog() {
    return new Promise(function (resolve) {
      if (!els.resetDialog) {
        resolve(false);
        return;
      }
      if (resetDialogResolver) {
        resolve(false);
        return;
      }
      resetDialogResolver = resolve;
      if (resetDialogCloseTimer) {
        clearTimeout(resetDialogCloseTimer);
        resetDialogCloseTimer = null;
      }
      els.resetDialog.hidden = false;
      els.resetDialog.setAttribute('aria-hidden', 'false');
      els.resetDialog.classList.remove('is-closing');
      // Next frame so CSS transition runs
      requestAnimationFrame(function () {
        els.resetDialog.classList.add('is-open');
      });
      if (els.btnResetCancel) {
        els.btnResetCancel.focus();
      }
    });
  }

  function closeResetConfirmDialog(confirmed) {
    if (!resetDialogResolver) {
      return;
    }
    var resolve = resetDialogResolver;
    resetDialogResolver = null;
    if (!els.resetDialog) {
      resolve(!!confirmed);
      return;
    }
    els.resetDialog.classList.add('is-closing');
    els.resetDialog.classList.remove('is-open');
    els.resetDialog.setAttribute('aria-hidden', 'true');
    resetDialogCloseTimer = setTimeout(function () {
      resetDialogCloseTimer = null;
      els.resetDialog.hidden = true;
      els.resetDialog.classList.remove('is-closing');
      resolve(!!confirmed);
    }, 220);
  }

  /**
   * Hard reset this kiosk only:
   * online → purge LOG rows for deviceId, then wipe local;
   * offline → wipe local only (warn staging may remain until online reset / 23:59).
   */
  async function hardResetDevice() {
    if (resetting) {
      return;
    }
    if (syncing) {
      showSnackbar('warn', MSG.resetBusy, SNACKBAR_WARN_MS);
      return;
    }

    var confirmed = await openResetConfirmDialog();
    if (!confirmed) {
      return;
    }

    var online = isOnline();
    resetting = true;
    if (els.btnHardReset) {
      els.btnHardReset.disabled = true;
    }
    if (els.btnSync) {
      els.btnSync.disabled = true;
    }
    showDataLoading(MSG.resetCancelling);
    setStatus('sending', MSG.resetCancelling);

    var deviceId = getDeviceId();
    var remoteOk = !online;
    var localOnly = !online;

    try {
      if (online) {
        try {
          await postBatch(SYNC_URL, {
            action: 'hardResetDevice',
            deviceId: deviceId
          });
          remoteOk = true;
        } catch (err) {
          console.error('[PQQ] hardResetDevice remote failed', err);
          remoteOk = false;
          showSnackbar('error', MSG.resetFail, SNACKBAR_FAIL_MS);
          setStatus('error', MSG.sendFailStatus);
          return;
        }
      }

      if (remoteOk || localOnly) {
        wipeLocalAttendanceState();
        clearDataStatus();
        setStatus('ready', MSG.ready);
        if (localOnly) {
          showSnackbar('warn', MSG.resetOkLocal, SNACKBAR_WARN_MS);
        } else {
          showSnackbar('ok', MSG.resetOk);
        }
      }
    } finally {
      resetting = false;
      refreshUi();
    }
  }

  function bindUi() {
    els.btnSync.addEventListener('click', function () {
      syncWithBackoff({ manual: true });
    });

    if (els.btnHardReset) {
      els.btnHardReset.addEventListener('click', function () {
        hardResetDevice();
      });
    }

    if (els.btnResetConfirm) {
      els.btnResetConfirm.addEventListener('click', function () {
        closeResetConfirmDialog(true);
      });
    }
    if (els.btnResetCancel) {
      els.btnResetCancel.addEventListener('click', function () {
        closeResetConfirmDialog(false);
      });
    }
    if (els.resetDialog) {
      els.resetDialog.addEventListener('click', function (e) {
        var target = e.target;
        if (target && target.getAttribute && target.getAttribute('data-dialog-dismiss') !== null) {
          closeResetConfirmDialog(false);
        }
      });
    }
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && resetDialogResolver) {
        closeResetConfirmDialog(false);
      }
    });

    if (els.btnCameraRetry) {
      els.btnCameraRetry.addEventListener('click', function () {
        startScanner();
      });
    }

    window.addEventListener('online', function () {
      setStatus('ready', MSG.ready);
      refreshUi();
      tryAutoSync('online');
    });

    window.addEventListener('offline', function () {
      setStatus('offline', MSG.offline);
      refreshUi();
    });

    window.addEventListener('beforeunload', function (e) {
      if (loadRecords().length > 0) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
  }

  function init() {
    registerServiceWorker();
    getDeviceId();
    bindUi();
    migrateAttendanceState();
    startDayWatch();
    refreshUi();
    if (loadRecords().length > 0) {
      // Arm idle countdown for leftover queue (no sync until 1 min quiet / manual / online).
      scheduleIdleSync();
    }
    startScanner();
  }

  init();
})();
