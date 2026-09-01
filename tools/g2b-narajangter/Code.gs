/**
 * 나라장터(G2B) 입찰공고 수집기  v1.0
 * ---------------------------------------------------------------------------
 * 조달청_나라장터 입찰공고정보서비스 (공공데이터포털 데이터 15129394) 를 호출해
 *   1) 키워드별로 최근 N개월 공고를 수집하고
 *   2) 공고번호 기준으로 중복을 제거한 뒤
 *   3) 추정가격 내림차순으로 정렬해
 *   4) 구글시트 + XLSX 파일로 출력한다.
 *
 * 사전 준비
 *   1. www.data.go.kr 에서 "조달청_나라장터 입찰공고정보서비스" 활용신청 → 인증키 발급
 *   2. Apps Script 편집기 → 프로젝트 설정 → 스크립트 속성에
 *      키 이름 : G2B_SERVICE_KEY
 *      값      : 발급받은 "일반 인증키(Decoding)"  ← Encoding 키를 넣으면 이중 인코딩으로 실패한다
 *   3. 함수 run() 실행 (최초 1회 권한 승인 필요)
 *
 * 개정 이력
 *   v1.0  2026-09-01  최초 작성
 * ---------------------------------------------------------------------------
 */

var CONFIG = {
  KEYWORDS   : ['국제운송', '국제물류', '항공운송', '해상운송', '포워딩', '복합운송'],
  MONTHS_BACK: 1,          // 최근 조회 기간(개월)
  NUM_OF_ROWS: 100,        // 페이지당 건수 (API 최대 100)
  MAX_PAGES  : 20,         // 키워드·업무구분 조합당 최대 페이지
  TIMEZONE   : 'Asia/Seoul',
  MAKE_XLSX  : true        // XLSX 파일까지 생성할지 여부
};

/** 조달청 서비스 baseURL. 조달청이 버전 접미사를 주기적으로 올리므로 순차 탐침한다. */
var BASE_CANDIDATES = [
  'https://apis.data.go.kr/1230000/ad/BidPublicInfoService',
  'https://apis.data.go.kr/1230000/BidPublicInfoService05',
  'https://apis.data.go.kr/1230000/BidPublicInfoService04',
  'https://apis.data.go.kr/1230000/BidPublicInfoService03',
  'https://apis.data.go.kr/1230000/BidPublicInfoService'
];

/** 업무구분별 오퍼레이션. 업무구분 컬럼 값은 호출한 오퍼레이션에서 결정된다. */
var OPERATIONS = [
  { div: '용역', op: 'getBidPblancListInfoServcPPSSrch'  },
  { div: '물품', op: 'getBidPblancListInfoThngPPSSrch'   },
  { div: '공사', op: 'getBidPblancListInfoCnstwkPPSSrch' },
  { div: '외자', op: 'getBidPblancListInfoFrgcptPPSSrch' }
];

/** 출력 컬럼 정의. width 는 화면/시트 열너비 비례 배분용 가중치(합 100). */
var COLUMNS = [
  { key: 'bidNtceNo',    label: '공고번호',  type: 'code', width:  9 },
  { key: 'bsnsDiv',      label: '업무구분',  type: 'code', width:  5 },
  { key: 'bidNtceNm',    label: '공고명',    type: 'text', width: 24 },
  { key: 'ntceInsttNm',  label: '발주기관',  type: 'text', width: 10 },
  { key: 'dminsttNm',    label: '수요기관',  type: 'text', width: 10 },
  { key: 'bidNtceDt',    label: '게시일시',  type: 'date', width:  9 },
  { key: 'presmptPrce',  label: '추정가격',  type: 'num',  width:  8 },
  { key: 'asignBdgtAmt', label: '배정예산',  type: 'num',  width:  8 },
  { key: 'sucsfbidMthd', label: '낙찰방법',  type: 'text', width: 12 },
  { key: 'bidNtceSttus', label: '공고상태',  type: 'code', width:  5 },
  // ── 부가 2열 (요청 항목 외. 차수는 중복제거 근거, URL은 실무 확인용) ──
  { key: 'bidNtceOrd',   label: '차수',      type: 'code', width:  0, extra: true },
  { key: 'bidNtceUrl',   label: '상세URL',   type: 'text', width:  0, extra: true }
];

/* =========================================================================
 * 진입점
 * ========================================================================= */

/** 메뉴/수동 실행용 메인. 수집 → 시트 작성 → XLSX 생성까지 수행한다. */
function run() {
  var result = collect();
  var out    = writeSpreadsheet(result);

  var msg = [
    '수집 완료',
    '기간      : ' + result.meta.beginDt + ' ~ ' + result.meta.endDt,
    '키워드    : ' + CONFIG.KEYWORDS.join(', '),
    'baseURL   : ' + result.meta.baseUrl,
    '원시 건수 : ' + result.meta.rawCount + '건',
    '중복 제거 : ' + result.rows.length + '건',
    '시트      : ' + out.sheetUrl,
    'XLSX      : ' + (out.xlsxUrl || '(생성 안 함)')
  ].join('\n');

  Logger.log(msg);
  return msg;
}

/** HTML 대시보드용 웹앱 엔드포인트. 배포 → 웹 앱 → 액세스 권한 '나만'. */
function doGet(e) {
  var payload;
  try {
    var result = collect(e && e.parameter);
    payload = { ok: true, meta: result.meta, columns: COLUMNS, rows: result.rows };
  } catch (err) {
    payload = { ok: false, error: String(err && err.message || err) };
  }
  return ContentService
    .createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}

/* =========================================================================
 * 수집
 * ========================================================================= */

/**
 * 키워드 × 업무구분 전 조합을 호출해 공고를 모으고 중복을 제거한다.
 * @param {Object=} opt  { keywords: '쉼표구분', months: '1' } 형태의 재정의 값
 */
function collect(opt) {
  var key = getServiceKey_();

  var keywords = (opt && opt.keywords)
    ? String(opt.keywords).split(',').map(function (s) { return s.trim(); }).filter(String)
    : CONFIG.KEYWORDS;
  var months = (opt && opt.months) ? Number(opt.months) : CONFIG.MONTHS_BACK;

  var endDate   = new Date();
  var beginDate = new Date(endDate.getTime());
  beginDate.setMonth(beginDate.getMonth() - months);

  var endDt   = fmtDt_(endDate);
  var beginDt = fmtDt_(beginDate);

  var baseUrl  = resolveBaseUrl_(key, beginDt, endDt);
  var raw      = [];
  var warnings = [];

  keywords.forEach(function (kw) {
    OPERATIONS.forEach(function (o) {
      try {
        raw = raw.concat(fetchAllPages_(baseUrl, o, key, kw, beginDt, endDt));
      } catch (err) {
        warnings.push(kw + '/' + o.div + ' : ' + (err && err.message || err));
      }
    });
  });

  var rows = dedupe_(raw);

  // 추정가격 내림차순. 값이 없는 건은 항상 뒤로 보낸다.
  rows.sort(function (a, b) {
    var x = a.presmptPrce, y = b.presmptPrce;
    if (x === '' && y === '') return 0;
    if (x === '') return 1;
    if (y === '') return -1;
    return y - x;
  });

  return {
    rows: rows,
    meta: {
      generatedAt: Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyyy-MM-dd HH:mm'),
      beginDt    : prettyDt_(beginDt),
      endDt      : prettyDt_(endDt),
      keywords   : keywords,
      baseUrl    : baseUrl,
      rawCount   : raw.length,
      warnings   : warnings
    }
  };
}

/** 스크립트 속성에서 인증키를 읽는다. */
function getServiceKey_() {
  var k = PropertiesService.getScriptProperties().getProperty('G2B_SERVICE_KEY');
  if (!k) {
    throw new Error('스크립트 속성 G2B_SERVICE_KEY 가 없습니다. ' +
                    'data.go.kr 에서 발급받은 일반 인증키(Decoding)를 등록하세요.');
  }
  return k.trim();
}

/** baseURL 후보를 순서대로 1건 조회해보고 정상 응답하는 것을 채택한다. */
function resolveBaseUrl_(key, beginDt, endDt) {
  var cached = CacheService.getScriptCache().get('g2b_base');
  if (cached) return cached;

  var lastErr = '';
  for (var i = 0; i < BASE_CANDIDATES.length; i++) {
    var base = BASE_CANDIDATES[i];
    try {
      var res = callApi_(base, OPERATIONS[0].op, key, {
        inqryDiv: '1', inqryBgnDt: beginDt, inqryEndDt: endDt,
        pageNo: 1, numOfRows: 1
      });
      if (res && res.response && res.response.header) {
        CacheService.getScriptCache().put('g2b_base', base, 21600); // 6시간
        return base;
      }
    } catch (err) {
      lastErr = String(err && err.message || err);
    }
  }
  throw new Error('사용 가능한 baseURL 을 찾지 못했습니다. 인증키/활용신청 상태를 확인하세요. ' +
                  '마지막 오류: ' + lastErr);
}

/** 한 조합(키워드 × 업무구분)의 전 페이지를 수집한다. */
function fetchAllPages_(baseUrl, oper, key, keyword, beginDt, endDt) {
  var out = [];

  for (var page = 1; page <= CONFIG.MAX_PAGES; page++) {
    var res = callApi_(baseUrl, oper.op, key, {
      inqryDiv  : '1',            // 1 = 공고게시일시 기준
      inqryBgnDt: beginDt,
      inqryEndDt: endDt,
      bidNtceNm : keyword,        // 공고명 부분일치
      pageNo    : page,
      numOfRows : CONFIG.NUM_OF_ROWS
    });

    var body  = res && res.response && res.response.body;
    var items = normalizeItems_(body && body.items);
    if (!items.length) break;

    items.forEach(function (it) { out.push(mapItem_(it, oper.div, keyword)); });

    var total = Number(body.totalCount || 0);
    if (page * CONFIG.NUM_OF_ROWS >= total) break;
  }
  return out;
}

/** API 호출 + 재시도(지수 백오프) + 오류코드 판정. */
function callApi_(baseUrl, op, key, params) {
  var qs = ['serviceKey=' + encodeURIComponent(key), 'type=json'];
  Object.keys(params).forEach(function (k) {
    qs.push(k + '=' + encodeURIComponent(params[k]));
  });
  var url = baseUrl + '/' + op + '?' + qs.join('&');

  var lastErr = '';
  for (var attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) Utilities.sleep(Math.pow(2, attempt) * 500);

    var resp = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
    var code = resp.getResponseCode();
    var text = resp.getContentText();

    if (code !== 200) { lastErr = 'HTTP ' + code; continue; }

    // 인증 실패·트래픽 초과 등은 XML 로 내려오는 경우가 있다.
    if (text.indexOf('<') === 0) {
      var m = text.match(/<returnAuthMsg>([^<]*)<\/returnAuthMsg>/) ||
              text.match(/<errMsg>([^<]*)<\/errMsg>/);
      throw new Error('API 오류 응답: ' + (m ? m[1] : text.slice(0, 200)));
    }

    var json;
    try { json = JSON.parse(text); }
    catch (e) { lastErr = 'JSON 파싱 실패: ' + text.slice(0, 200); continue; }

    var hdr = json.response && json.response.header;
    var rc  = hdr && (hdr.resultCode !== undefined ? String(hdr.resultCode) : '');
    if (rc && rc !== '00' && rc !== '0') {
      throw new Error('API resultCode=' + rc + ' ' + (hdr.resultMsg || ''));
    }
    return json;
  }
  throw new Error('호출 실패(4회 재시도): ' + lastErr);
}

/** items 가 배열/단건객체/{item:[...]} 등으로 오는 편차를 흡수한다. */
function normalizeItems_(items) {
  if (!items) return [];
  if (Array.isArray(items)) return items;
  if (items.item) return Array.isArray(items.item) ? items.item : [items.item];
  return [items];
}

/** 원시 응답 1건을 출력 스키마로 매핑한다. */
function mapItem_(it, bsnsDiv, keyword) {
  return {
    bidNtceNo   : pick_(it, ['bidNtceNo']),
    bsnsDiv     : bsnsDiv,
    bidNtceNm   : pick_(it, ['bidNtceNm']),
    ntceInsttNm : pick_(it, ['ntceInsttNm']),
    dminsttNm   : pick_(it, ['dminsttNm', 'ntceInsttNm']),
    bidNtceDt   : pick_(it, ['bidNtceDt', 'rgstDt']),
    presmptPrce : num_(pick_(it, ['presmptPrce'])),
    asignBdgtAmt: num_(pick_(it, ['asignBdgtAmt', 'asignBdgtAmtBsisAmt', 'bdgtAmt'])),
    sucsfbidMthd: pick_(it, ['sucsfbidMthdNm']),
    bidNtceSttus: pick_(it, ['bidNtceSttusNm', 'ntceKindNm']),
    bidNtceOrd  : pick_(it, ['bidNtceOrd']),
    bidNtceUrl  : pick_(it, ['bidNtceDtlUrl', 'bidNtceUrl']),
    _keyword    : keyword
  };
}

function pick_(o, keys) {
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    if (k && o[k] !== undefined && o[k] !== null && String(o[k]).trim() !== '') {
      return String(o[k]).trim();
    }
  }
  return '';
}

function num_(v) {
  if (v === '' || v === null || v === undefined) return '';
  var n = Number(String(v).replace(/[^0-9.\-]/g, ''));
  return isNaN(n) ? '' : n;
}

function fmtDt_(d) { return Utilities.formatDate(d, CONFIG.TIMEZONE, 'yyyyMMddHHmm'); }

function prettyDt_(s) {
  return s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8) + ' ' +
         s.slice(8, 10) + ':' + s.slice(10, 12);
}

/**
 * 공고번호 기준 중복 제거.
 * 같은 공고번호가 여러 차수로 잡히면 차수가 가장 큰(=최신) 건만 남긴다.
 * 매칭된 키워드는 합쳐서 보존한다.
 */
function dedupe_(rows) {
  var map = {};
  rows.forEach(function (r) {
    var no = r.bidNtceNo;
    if (!no) return;
    var prev = map[no];
    if (!prev) { r._keywords = [r._keyword]; map[no] = r; return; }

    if (prev._keywords.indexOf(r._keyword) === -1) prev._keywords.push(r._keyword);
    if (Number(r.bidNtceOrd || 0) > Number(prev.bidNtceOrd || 0)) {
      r._keywords = prev._keywords;
      map[no] = r;
    }
  });
  return Object.keys(map).map(function (k) { return map[k]; });
}

/* =========================================================================
 * 출력 (구글시트 + XLSX)
 * ========================================================================= */

function writeSpreadsheet(result) {
  var stamp = Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyyyMMdd');
  var name  = '나라장터_국제운송_입찰공고.' + stamp + '.v1.0';

  var ss = SpreadsheetApp.create(name);
  var sh = ss.getSheets()[0].setName('입찰공고');

  var labels = COLUMNS.map(function (c) { return c.label; });
  var body   = result.rows.map(function (r) {
    return COLUMNS.map(function (c) {
      var v = r[c.key];
      return (v === undefined || v === null) ? '' : v;
    });
  });

  // ── 메타 헤더 2행 ──────────────────────────────────────────────
  sh.getRange(1, 1).setValue(
    '나라장터 입찰공고 수집  |  기간 ' + result.meta.beginDt + ' ~ ' + result.meta.endDt +
    '  |  키워드 ' + result.meta.keywords.join('·') +
    '  |  총 ' + result.rows.length + '건  |  v1.0'
  );
  sh.getRange(1, 1, 1, labels.length).merge()
    .setFontSize(12).setFontWeight('bold')
    .setHorizontalAlignment('left').setVerticalAlignment('middle');
  sh.getRange(2, 1).setValue('생성 ' + result.meta.generatedAt + ' (KST)  ·  추정가격 내림차순  ·  공고번호 기준 중복 제거');
  sh.getRange(2, 1, 1, labels.length).merge()
    .setFontSize(9).setFontColor('#6b7280')
    .setHorizontalAlignment('left').setVerticalAlignment('middle');

  var HDR = 4;  // 열 제목 행
  sh.getRange(HDR, 1, 1, labels.length).setValues([labels]);
  if (body.length) sh.getRange(HDR + 1, 1, body.length, labels.length).setValues(body);

  formatSheet_(sh, HDR, body.length, labels.length);

  var sheetUrl = ss.getUrl();
  var xlsxUrl  = CONFIG.MAKE_XLSX ? exportXlsx_(ss, name) : '';
  return { sheetUrl: sheetUrl, xlsxUrl: xlsxUrl, name: name };
}

/** 문서 작성 표준 v2.1 §2·§6 적용: 헤더 가운데, 텍스트 좌/숫자 우, 천단위 콤마, 눈금선 OFF. */
function formatSheet_(sh, hdrRow, dataCount, colCount) {
  sh.setHiddenGridlines(true);                       // §6 눈금선 OFF

  var hdr = sh.getRange(hdrRow, 1, 1, colCount);
  hdr.setHorizontalAlignment('center')               // §2-1 헤더는 예외 없이 가운데
     .setVerticalAlignment('middle')
     .setFontWeight('bold').setFontSize(10)
     .setBackground('#f2f2f7').setFontColor('#1c1c1e');

  if (dataCount > 0) {
    var data = sh.getRange(hdrRow + 1, 1, dataCount, colCount);
    data.setVerticalAlignment('middle').setFontSize(10).setWrap(false);

    COLUMNS.forEach(function (c, i) {
      var col = sh.getRange(hdrRow + 1, i + 1, dataCount, 1);
      if (c.type === 'num') {
        col.setHorizontalAlignment('right').setNumberFormat('#,##0;[Red]-#,##0');
      } else if (c.type === 'text') {
        col.setHorizontalAlignment('left');
      } else {
        col.setHorizontalAlignment('center');
      }
    });

    sh.getRange(hdrRow, 1, dataCount + 1, colCount)
      .setBorder(true, true, true, true, true, true, '#d1d1d6', SpreadsheetApp.BorderStyle.SOLID);
  }

  // §2-2 열 너비 비례 배분 (가중치 합 100 → 1,200px 기준). 부가열은 고정폭.
  var TOTAL_PX = 1200;
  COLUMNS.forEach(function (c, i) {
    sh.setColumnWidth(i + 1, c.width ? Math.round(TOTAL_PX * c.width / 100) : 90);
  });

  sh.setFrozenRows(hdrRow);                          // §6 헤더 행 틀 고정
  sh.setRowHeight(hdrRow, 28);
}

/** 스프레드시트를 XLSX 로 내보내 Drive 에 저장하고 다운로드 URL 을 돌려준다. */
function exportXlsx_(ss, name) {
  var url = 'https://docs.google.com/feeds/download/spreadsheets/Export?key=' +
            ss.getId() + '&exportFormat=xlsx';
  var blob = UrlFetchApp
    .fetch(url, { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() } })
    .getBlob().setName(name + '.xlsx');
  return DriveApp.createFile(blob).getUrl();
}
