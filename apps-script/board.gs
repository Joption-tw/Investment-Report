// 多空下單機「兩人看板」（2026-12-04）：自己和朋友在同一個網頁（board.html）互相看參數、績效、持倉、交易紀錄。
// 跟 bias-signal.gs 放在同一個 Apps Script 專案「多空指標接收」。
//
// - 兩組通行碼：自己一組、朋友一組。兩組都能「看」看板；只有朋友那組能上傳（而且一律記成朋友的資料）。
//   朋友的通行碼改不了任何參數、傳不了多空指標、下不了網頁平倉。
// - 朋友的資料和雙方的參數存在另外一個「不公開」的試算表（boardSetup 自動建立，不要分享出去），
//   網頁一定要有通行碼、透過這支程式才讀得到。自己下單機原本上報的成交仍然在原本的投資報表試算表。
//
// 安裝：把這個檔和新版 bias-signal.gs 貼進專案 → 上方函式選 boardSetup 按「執行」（授權用自己的 Google 帳號）
//       → 下方「執行記錄」會印出兩組通行碼 → 「部署」→「管理部署作業」→ 公開的那個部署改成新版本。
//   朋友的通行碼外流了：執行 boardResetFriendCode，把新的那組給朋友重貼。

const BD_PAR_TAB = '下單機參數';
const BD_PAR_HEAD = ['人', '電腦', '時間', '版本', '參數'];
const BD_FRIEND_PC = '朋友';
const BD_FILL_MAX = 400;          // 網頁一次最多給每人幾筆成交
const BD_PAR_LEN = 45000;         // 參數 JSON 上限（試算表一格 5 萬字）
const BD_DOC_TAB = '下單機文件';   // 分析、每日參數報告（太長的分好幾格）
const BD_DOC_HEAD = ['人', '類別', '鍵', '時間', '段', '內容'];
const BD_CHUNK = 45000;
const BD_DOC_MAX = 250000;
const BD_REPORT_KEEP = 14;        // 每日報告留幾份

function boardSetup() {
  const p = PropertiesService.getScriptProperties();
  if (!p.getProperty('BOARD_SHEET_ID')) p.setProperty('BOARD_SHEET_ID', SpreadsheetApp.create('多空下單機兩人看板（不要分享）').getId());
  ['BOARD_OWNER_CODE', 'BOARD_FRIEND_CODE'].forEach(k => {
    if (!p.getProperty(k)) p.setProperty(k, Utilities.getUuid().replace(/-/g, '').slice(0, 20));
  });
  Logger.log('你自己看網頁用的通行碼：' + p.getProperty('BOARD_OWNER_CODE'));
  Logger.log('給朋友的通行碼（下單機第一次打開要貼，看網頁也用這組）：' + p.getProperty('BOARD_FRIEND_CODE'));
}

function boardResetFriendCode() {
  PropertiesService.getScriptProperties().deleteProperty('BOARD_FRIEND_CODE');
  boardSetup();
}

function bdWho_(key, props) {
  if (typeof key !== 'string' || key.length < 16) return null;
  if (key === props.getProperty('BOARD_OWNER_CODE')) return 'owner';
  if (key === props.getProperty('BOARD_FRIEND_CODE')) return 'friend';
  return null;
}

// doPost 一開始就叫這個：是看板的事就回結果；不是（用原本的密碼）→ null，照原本的流程
function boardRoute_(body, props) {
  const who = bdWho_(body.key, props);
  if (!who) return body.action === 'board_get' ? biasOut_({ ok: false, error: '通行碼錯誤' }) : null;
  try {
    if (body.action === 'board_get') return biasOut_(bdGet_(who, props, body));
    if (who === 'friend' && body.action === 'trader_report') return biasOut_(bdFriendReport_(body, props));
    return biasOut_({ ok: false, error: '這組通行碼只能看看板、上傳朋友的成交' });
  } catch (err) {
    return biasOut_({ ok: false, error: String(err && err.message || err).slice(0, 200) });
  }
}

function bdFriendReport_(body, props) {
  const ssid = props.getProperty('BOARD_SHEET_ID');
  if (!ssid) return { ok: false, error: '看板還沒設定（boardSetup）' };
  if (!TR_TIME.test(body.at || '') || !TR_SESS.test(body.sess || '')) return { ok: false, error: '格式錯誤' };
  const added = trStore_(ssid, body, BD_FRIEND_PC, props, 'bdTrimmed');
  bdSaveParams_('friend', BD_FRIEND_PC, body, props);
  const bd = bdSaveExtras_('friend', BD_FRIEND_PC, body, props) ? 1 : 0;
  return { ok: true, added: added, tr: 1, bd: bd };
}

// 參數：每人每台只留最新一份
function bdSaveParams_(who, pc, body, props) {
  const ssid = props.getProperty('BOARD_SHEET_ID');
  if (!ssid || !body.params || typeof body.params !== 'object') return;
  const doc = JSON.stringify(body.params);
  if (doc.length > BD_PAR_LEN) return;
  const row = [who, pc, String(body.at || '').slice(0, 20), String(body.ver || '').slice(0, 10), doc];
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = trSheet_(BD_PAR_TAB, BD_PAR_HEAD, ['A:E'], ssid);
    const n = sh.getLastRow() - 1;
    const keys = n > 0 ? sh.getRange(2, 1, n, 2).getDisplayValues() : [];
    const i = keys.findIndex(k => k[0] === who && k[1] === pc);
    sh.getRange(i >= 0 ? i + 2 : sh.getLastRow() + 1, 1, 1, BD_PAR_HEAD.length).setValues([row]);
  } finally {
    lock.releaseLock();
  }
}

// 分析（每人每台一份）、每日參數報告（只有自己的下單機會傳；兩個人都看得到）
function bdSaveExtras_(who, pc, body, props) {
  const ssid = props.getProperty('BOARD_SHEET_ID');
  if (!ssid) return false;
  const docs = [];
  if (body.stats && typeof body.stats === 'object') docs.push(['stats', pc, JSON.stringify(body.stats)]);
  const r = body.report;
  if (who === 'owner' && r && /^\d{8}$/.test(r.day) && typeof r.html === 'string') docs.push(['report', r.day, r.html]);
  const fit = docs.filter(d => d[2].length <= BD_DOC_MAX);
  if (!fit.length) return false;
  const at = String(body.at || '').slice(0, 20);
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = trSheet_(BD_DOC_TAB, BD_DOC_HEAD, ['A:F'], ssid);
    const W = BD_DOC_HEAD.length, last = sh.getLastRow();
    let rows = last > 1 ? sh.getRange(2, 1, last - 1, W).getValues().filter(x => x[0] !== '') : [];
    rows = rows.filter(x => !fit.some(d => x[0] === who && x[1] === d[0] && String(x[2]) === d[1]));
    fit.forEach(d => {
      for (let i = 0; i * BD_CHUNK < d[2].length; i++) {
        rows.push([who, d[0], d[1], at, String(i), '~' + d[2].slice(i * BD_CHUNK, (i + 1) * BD_CHUNK)]);   // ~ 開頭：不會被當公式
      }
    });
    const days = [...new Set(rows.filter(x => x[1] === 'report').map(x => String(x[2])))].sort().reverse().slice(0, BD_REPORT_KEEP);
    rows = rows.filter(x => x[1] !== 'report' || days.indexOf(String(x[2])) >= 0);
    if (last > 1) sh.getRange(2, 1, last - 1, W).clearContent();
    sh.getRange(2, 1, rows.length, W).setValues(rows);
  } finally {
    lock.releaseLock();
  }
  return true;
}

function bdDocs_(ss) {
  const sh = ss && ss.getSheetByName(BD_DOC_TAB);
  if (!sh || sh.getLastRow() < 2) return [];
  const by = {};
  sh.getRange(2, 1, sh.getLastRow() - 1, BD_DOC_HEAD.length).getValues().filter(x => x[0] !== '').forEach(x => {
    const k = [x[0], x[1], x[2]].join('|');
    const d = by[k] || (by[k] = { who: String(x[0]), kind: String(x[1]), key: String(x[2]), at: String(x[3]), parts: [] });
    d.parts[+x[4]] = String(x[5]).slice(1);
  });
  return Object.keys(by).map(k => Object.assign(by[k], { text: by[k].parts.join('') }));
}

function bdRows_(ss, tab, width, lastN) {
  const sh = ss && ss.getSheetByName(tab);
  if (!sh || sh.getLastRow() < 2) return [];
  const last = sh.getLastRow(), from = lastN ? Math.max(2, last - lastN + 1) : 2;
  return sh.getRange(from, 1, last - from + 1, width).getDisplayValues().filter(r => r[0] && !/^測試機/.test(r[1]));
}

function bdGet_(you, props, body) {
  const ssid = props.getProperty('BOARD_SHEET_ID');
  const prv = ssid ? SpreadsheetApp.openById(ssid) : null;
  const pub = SpreadsheetApp.openById(BIAS_SHEET_ID);
  const pars = bdRows_(prv, BD_PAR_TAB, BD_PAR_HEAD.length);
  const docs = bdDocs_(prv);
  const reports = docs.filter(d => d.who === 'owner' && d.kind === 'report').sort((a, b) => a.key < b.key ? 1 : -1);
  const report = reports.find(d => d.key === (body && body.report)) || reports[0];
  const person = (who, ss) => ({
    who: who,
    now: bdRows_(ss, TR_NOW_TAB, TR_SNAP_HEAD.length),
    perf: bdRows_(ss, TR_PERF_TAB, TR_PERF_HEAD.length),
    fills: bdRows_(ss, TR_FILL_TAB, TR_FILL_HEAD.length - 1, BD_FILL_MAX),       // 不送序號欄
    stats: docs.filter(d => d.who === who && d.kind === 'stats' && !/^測試機/.test(d.key)).map(d => {
      let doc = null;
      try { doc = JSON.parse(d.text); } catch (e) {}
      return { pc: d.key, at: d.at, doc: doc };
    }),
    params: pars.filter(r => r[0] === who).map(r => {
      let doc = null;
      try { doc = JSON.parse(r[4]); } catch (e) {}
      return { pc: r[1], at: r[2], ver: r[3], doc: doc };
    })
  });
  return { ok: true, you: you, at: Utilities.formatDate(new Date(), BIAS_TZ, 'yyyy/MM/dd HH:mm:ss'),
           people: [person('owner', pub), person('friend', prv)],
           reports: reports.map(d => d.key), report: report ? { day: report.key, at: report.at, html: report.text } : null };
}
