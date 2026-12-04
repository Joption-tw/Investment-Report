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
    if (body.action === 'board_get') return biasOut_(bdGet_(who, props));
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
  return { ok: true, added: added, tr: 1 };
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

function bdRows_(ss, tab, width, lastN) {
  const sh = ss && ss.getSheetByName(tab);
  if (!sh || sh.getLastRow() < 2) return [];
  const last = sh.getLastRow(), from = lastN ? Math.max(2, last - lastN + 1) : 2;
  return sh.getRange(from, 1, last - from + 1, width).getDisplayValues().filter(r => r[0] && !/^測試機/.test(r[1]));
}

function bdGet_(you, props) {
  const ssid = props.getProperty('BOARD_SHEET_ID');
  const prv = ssid ? SpreadsheetApp.openById(ssid) : null;
  const pub = SpreadsheetApp.openById(BIAS_SHEET_ID);
  const pars = bdRows_(prv, BD_PAR_TAB, BD_PAR_HEAD.length);
  const person = (who, ss) => ({
    who: who,
    now: bdRows_(ss, TR_NOW_TAB, TR_SNAP_HEAD.length),
    perf: bdRows_(ss, TR_PERF_TAB, TR_PERF_HEAD.length),
    fills: bdRows_(ss, TR_FILL_TAB, TR_FILL_HEAD.length - 1, BD_FILL_MAX),       // 不送序號欄
    params: pars.filter(r => r[0] === who).map(r => {
      let doc = null;
      try { doc = JSON.parse(r[4]); } catch (e) {}
      return { pc: r[1], at: r[2], ver: r[3], doc: doc };
    })
  });
  return { ok: true, you: you, at: Utilities.formatDate(new Date(), BIAS_TZ, 'yyyy/MM/dd HH:mm:ss'),
           people: [person('owner', pub), person('friend', prv)] };
}
