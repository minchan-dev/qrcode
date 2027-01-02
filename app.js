/*
 * Copyright (c) 2026 김민찬
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Licensed under the GNU General Public License v3.0 or later. See LICENSE file for details.
 */




// qr-code-styling.js를 <script> 태그로 불러오면 전역 변수 QRCodeStyling으로 노출됨
// (ES 모듈 import 아님 — 브라우저 전역 스크립트 방식)

/* ==================== 저장소 (localStorage) ==================== */
/*
 * 쿠키·사이트 데이터를 막아 둔 브라우저에서는 localStorage에 접근만 해도
 * 에러가 난다. 그래서 읽기·쓰기는 모두 아래 함수를 거치고, 막혀 있으면
 * 이 탭이 열려 있는 동안만 메모리에 담아 둔다.
 */
const memoryStorage = new Map();
let lastStorageError = null; // null | "full"(용량 부족) | "blocked"(접근 불가)

function storageGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return memoryStorage.get(key) ?? null;
  }
}

/** @returns {boolean} 브라우저에 실제로 저장했으면 true */
function storageSet(key, value) {
  try {
    localStorage.setItem(key, value);
    lastStorageError = null;
    return true;
  } catch (err) {
    const isFull =
      err?.name === "QuotaExceededError" || err?.name === "NS_ERROR_DOM_QUOTA_REACHED";
    lastStorageError = isFull ? "full" : "blocked";
    if (!isFull) memoryStorage.set(key, value);
    return false;
  }
}

function getStorageErrorMessage() {
  return lastStorageError === "blocked"
    ? "브라우저가 저장을 막고 있어서 이 창을 닫으면 사라져요. 브라우저의 쿠키·사이트 데이터 설정을 확인해 주세요."
    : "저장 공간이 부족해요. 오래된 기록을 지워 주세요.";
}

let currentQrCode = null;
let currentQrData = null; // 지금 미리보기에 그려진 QR의 내용 (없으면 null)
// 도트/모서리를 "투명(구멍 뚫기)"으로 설정했을 때, 뚫린 구멍이 반영된 svg
// 엘리먼트와 원본 크기(px). 내보내기(다운로드) 시 qr-code-styling의 기본
// download()는 이 구멍을 반영하지 않으므로(내부적으로 옵션에서 svg를 다시
// 만들기 때문), 이 값이 있으면 그것을 직접 사용해 다운로드한다.
let currentHolePunchedSvg = null;
let logoDataUrl = null;
let logoCompactDataUrl = null; // 기록·스타일 저장용으로 줄인 로고
let autoPreviewTimer = null;
let autoHistoryTimer = null;
let suppressHistoryRecord = false;
let historyCurrentPage = 1;

const QR_TYPES = [
  "text",
  "wifi",
  "url",
  "email",
  "tel",
  "sms",
  "vcard",
  "event",
  "geo",
];

const QR_TYPE_LABELS = {
  text: "텍스트",
  wifi: "와이파이",
  url: "URL",
  email: "이메일",
  tel: "전화번호(전화)",
  sms: "전화번호(문자)",
  vcard: "연락처",
  event: "일정",
  geo: "위치",
};

// 각 QR 종류별로 어떤 입력칸을 히스토리에 어떤 라벨로 기록할지 정의.
// sensitive: true인 항목은 사용자가 설정에서 직접 켜지 않으면 기록되지 않음.
const TYPE_FIELD_DEFS = {
  text: [{ id: "text-content", label: "텍스트" }],
  wifi: [
    { id: "wifi-ssid", label: "SSID" },
    { id: "wifi-password", label: "비밀번호", sensitive: true },
    { id: "wifi-encryption", label: "암호화 방식" },
    { id: "wifi-hidden", label: "숨겨진 네트워크", isCheckbox: true },
  ],
  url: [{ id: "url-input", label: "URL" }],
  email: [
    { id: "email-address", label: "이메일", sensitive: true },
    { id: "email-subject", label: "제목" },
    { id: "email-body", label: "내용" },
  ],
  tel: [{ id: "tel-number", label: "전화번호", sensitive: true }],
  sms: [
    { id: "sms-number", label: "전화번호", sensitive: true },
    { id: "sms-message", label: "문자 내용" },
  ],
  vcard: [
    { id: "vcard-name", label: "이름", sensitive: true },
    { id: "vcard-phone", label: "전화번호", sensitive: true },
    { id: "vcard-email", label: "이메일", sensitive: true },
    { id: "vcard-org", label: "회사/소속" },
  ],
  event: [
    { id: "event-title", label: "제목" },
    { id: "event-start", label: "시작 일시" },
    { id: "event-end", label: "종료 일시" },
    { id: "event-location", label: "장소" },
    { id: "event-description", label: "설명" },
  ],
  geo: [
    { id: "geo-lat", label: "위도" },
    { id: "geo-lng", label: "경도" },
  ],
};

/**
 * 한글 등 멀티바이트 문자가 QR 스캔 시 깨지는 문제 방지용 변환.
 * qrcode-generator(qr-code-styling 내부 의존 라이브러리)는 입력 문자열을
 * "1글자 = 1바이트"로 가정하고 Byte 모드로 인코딩하기 때문에,
 * 한글처럼 UTF-8에서 여러 바이트를 쓰는 문자를 그대로 넘기면 깨진다.
 * 그래서 미리 UTF-8 바이트로 변환한 뒤, 바이트 하나당 문자 하나로 매핑한
 * "바이너리 문자열"로 바꿔서 넘겨준다.
 */
function toUtf8BinaryString(str) {
  const bytes = new TextEncoder().encode(str);
  let result = "";
  for (let i = 0; i < bytes.length; i++) {
    result += String.fromCharCode(bytes[i]);
  }
  return result;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

// WIFI QR 스펙: \ ; , : " 는 백슬래시로 escape
function escapeWifiValue(value) {
  return value.replace(/([\\;,:"])/g, "\\$1");
}

// vCard 3.0 스펙: \ ; , 는 백슬래시로 escape
function escapeVcardValue(value) {
  return value.replace(/([\\;,])/g, "\\$1");
}

// iCalendar(RFC5545) 스펙: \ ; , 줄바꿈 escape
function escapeICalValue(value) {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\n/g, "\\n");
}

// datetime-local input 값("YYYY-MM-DDTHH:MM")을 iCalendar 날짜 형식으로 변환
function formatICalDate(datetimeLocalValue) {
  const [datePart, timePart] = datetimeLocalValue.split("T");
  const [year, month, day] = datePart.split("-");
  const [hour, minute] = timePart.split(":");
  return `${year}${month}${day}T${hour}${minute}00`;
}

// "://" 없이 쓰는 주소들. 앞에 https://를 붙이면 안 된다.
// (localhost:3000처럼 포트가 붙은 주소와 헷갈리지 않도록 목록으로 확인)
const PLAIN_SCHEME_PATTERN =
  /^(mailto|tel|sms|smsto|mms|mmsto|geo|facetime|facetime-audio|magnet):/i;

/**
 * URL 입력값을 QR에 담을 주소로 바꾼다.
 * @returns {{url?: string, error?: string}}
 */
function normalizeUrl(input) {
  const encodeSpaces = (value) => value.replace(/\s/g, (ch) => encodeURIComponent(ch));

  if (PLAIN_SCHEME_PATTERN.test(input)) return { url: encodeSpaces(input) };

  const url = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(input) ? input : `https://${input}`;
  const host = url.replace(/^[^:]+:\/\//, "").split(/[/?#]/)[0];
  if (/\s/.test(host)) {
    return { error: "주소에 공백이 들어 있어요. 공백을 지우고 다시 확인해 주세요." };
  }

  const encoded = encodeSpaces(url);
  try {
    new URL(encoded);
  } catch {
    return { error: "주소 형식이 올바르지 않아요. 예: example.com" };
  }
  return { url: encoded };
}

/**
 * 값은 채워졌지만 QR로 만들면 안 되는 입력을 찾는다. (빈 필수값은 buildDataString이 확인)
 * @returns {{id: string, message: string} | null}
 */
function findInputProblem(type) {
  const valueOf = (id) => document.getElementById(id).value.trim();

  if (type === "url") {
    const input = valueOf("url-input");
    const error = input ? normalizeUrl(input).error : null;
    return error ? { id: "url-input", message: error } : null;
  }

  if (type === "event") {
    const start = valueOf("event-start");
    const end = valueOf("event-end");
    if (start && end && new Date(end) < new Date(start)) {
      return { id: "event-end", message: "종료 일시가 시작 일시보다 빨라요." };
    }
    return null;
  }

  if (type === "geo") {
    const lat = valueOf("geo-lat");
    const lng = valueOf("geo-lng");
    if (lat && !(Math.abs(Number(lat)) <= 90)) {
      return { id: "geo-lat", message: "위도는 -90부터 90 사이여야 해요." };
    }
    if (lng && !(Math.abs(Number(lng)) <= 180)) {
      return { id: "geo-lng", message: "경도는 -180부터 180 사이여야 해요." };
    }
  }
  return null;
}

/** 잘못된 입력칸 바로 아래에 이유를 보여준다. problem이 null이면 안내를 지운다. */
function renderInputProblem(problem) {
  const current = document.querySelector(".field-error");
  if (current && problem && current.id === `${problem.id}-error`) {
    if (current.textContent !== problem.message) current.textContent = problem.message;
    return;
  }
  if (current) {
    const oldInput = document.getElementById(current.id.replace(/-error$/, ""));
    oldInput?.removeAttribute("aria-invalid");
    oldInput?.removeAttribute("aria-describedby");
    current.remove();
  }
  if (!problem) return;

  const input = document.getElementById(problem.id);
  const errorEl = document.createElement("p");
  errorEl.className = "field-error";
  errorEl.id = `${problem.id}-error`;
  errorEl.textContent = problem.message;
  input.setAttribute("aria-invalid", "true");
  input.setAttribute("aria-describedby", errorEl.id);
  input.closest("label").after(errorEl);
}

/**
 * 선택된 QR 종류와 화면 입력값을 바탕으로 QR에 실제로 인코딩할 데이터 문자열을 생성.
 * 필수값이 비어있거나 값이 잘못되면 alert를 띄우고(silent가 아닐 때) null을 반환한다.
 */
function buildDataString(type, { silent = false } = {}) {
  const problem = findInputProblem(type);
  renderInputProblem(problem);
  if (problem) {
    if (!silent) showAlert(problem.message);
    return null;
  }

  switch (type) {
    case "text": {
      const text = document.getElementById("text-content").value.trim();
      if (!text) {
        if (!silent) showAlert("텍스트를 입력해주세요.");
        return null;
      }
      return text;
    }

    case "wifi": {
      const ssid = document.getElementById("wifi-ssid").value.trim();
      const password = document.getElementById("wifi-password").value;
      const encryption = document.getElementById("wifi-encryption").value;
      const hidden = document.getElementById("wifi-hidden").checked;

      if (!ssid) {
        if (!silent) showAlert("네트워크 이름(SSID)을 입력해주세요.");
        return null;
      }

      const parts = [`T:${encryption}`, `S:${escapeWifiValue(ssid)}`];

      if (encryption !== "nopass") {
        parts.push(`P:${escapeWifiValue(password)}`);
      }

      parts.push(`H:${hidden ? "true" : "false"}`);

      return `WIFI:${parts.join(";")};;`;
    }

    case "url": {
      const url = document.getElementById("url-input").value.trim();
      if (!url) {
        if (!silent) showAlert("URL을 입력해주세요.");
        return null;
      }
      return normalizeUrl(url).url;
    }

    case "email": {
      const address = document.getElementById("email-address").value.trim();
      const subject = document.getElementById("email-subject").value.trim();
      const body = document.getElementById("email-body").value.trim();

      if (!address) {
        if (!silent) showAlert("받는 사람 이메일을 입력해주세요.");
        return null;
      }

      const params = [];
      if (subject) params.push(`subject=${encodeURIComponent(subject)}`);
      if (body) params.push(`body=${encodeURIComponent(body)}`);

      return `mailto:${address}${params.length ? `?${params.join("&")}` : ""}`;
    }

    case "tel": {
      const number = document.getElementById("tel-number").value.trim();
      if (!number) {
        if (!silent) showAlert("전화번호를 입력해주세요.");
        return null;
      }
      return `tel:${number.replace(/[\s-]/g, "")}`;
    }

    case "sms": {
      const number = document.getElementById("sms-number").value.trim();
      const message = document.getElementById("sms-message").value.trim();

      if (!number) {
        if (!silent) showAlert("전화번호를 입력해주세요.");
        return null;
      }

      const cleanNumber = number.replace(/[\s-]/g, "");
      return message
        ? `sms:${cleanNumber}?body=${encodeURIComponent(message)}`
        : `sms:${cleanNumber}`;
    }

    case "vcard": {
      const name = document.getElementById("vcard-name").value.trim();
      const phone = document.getElementById("vcard-phone").value.trim();
      const email = document.getElementById("vcard-email").value.trim();
      const org = document.getElementById("vcard-org").value.trim();

      if (!name) {
        if (!silent) showAlert("이름을 입력해주세요.");
        return null;
      }

      const lines = [
        "BEGIN:VCARD",
        "VERSION:3.0",
        `N:;${escapeVcardValue(name)};;;`,
        `FN:${escapeVcardValue(name)}`,
      ];

      if (org) lines.push(`ORG:${escapeVcardValue(org)}`);
      if (phone)
        lines.push(
          `TEL;TYPE=CELL:${escapeVcardValue(phone.replace(/[\s-]/g, ""))}`,
        );
      if (email) lines.push(`EMAIL:${escapeVcardValue(email)}`);

      lines.push("END:VCARD");

      return lines.join("\r\n");
    }

    case "event": {
      const title = document.getElementById("event-title").value.trim();
      const start = document.getElementById("event-start").value;
      const end = document.getElementById("event-end").value;
      const location = document.getElementById("event-location").value.trim();
      const description = document
        .getElementById("event-description")
        .value.trim();

      if (!title || !start) {
        if (!silent) showAlert("제목과 시작 일시를 입력해주세요.");
        return null;
      }

      const dtStart = formatICalDate(start);
      const dtEnd = end ? formatICalDate(end) : dtStart;

      const lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        `SUMMARY:${escapeICalValue(title)}`,
        `DTSTART:${dtStart}`,
        `DTEND:${dtEnd}`,
      ];

      if (location) lines.push(`LOCATION:${escapeICalValue(location)}`);
      if (description)
        lines.push(`DESCRIPTION:${escapeICalValue(description)}`);

      lines.push("END:VEVENT", "END:VCALENDAR");

      return lines.join("\r\n");
    }

    case "geo": {
      const lat = document.getElementById("geo-lat").value.trim();
      const lng = document.getElementById("geo-lng").value.trim();

      if (!lat || !lng) {
        if (!silent) showAlert("위도와 경도를 입력해주세요.");
        return null;
      }

      return `geo:${lat},${lng}`;
    }

    default:
      return null;
  }
}

/* ==================== 명도 대비 검사 (WCAG relative luminance) ==================== */

function sRGBToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function getRelativeLuminance(hex) {
  hex = hex.replace(/^#/, "");
  if (hex.length === 3)
    hex = hex
      .split("")
      .map((c) => c + c)
      .join("");
  const r = sRGBToLinear(parseInt(hex.slice(0, 2), 16) / 255);
  const g = sRGBToLinear(parseInt(hex.slice(2, 4), 16) / 255);
  const b = sRGBToLinear(parseInt(hex.slice(4, 6), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function getContrastRatio(hex1, hex2) {
  const L1 = getRelativeLuminance(hex1);
  const L2 = getRelativeLuminance(hex2);
  const lighter = Math.max(L1, L2);
  const darker = Math.min(L1, L2);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * backgroundOptions/dotsOptions/cornersSquareOptions/cornersDotOptions 형태의
 * 옵션 객체에서 실제로 비교에 쓰일 색상 문자열 목록을 뽑아낸다.
 * 투명(color === "transparent")이면 대비를 계산할 색이 없다고 보고 빈 배열 반환.
 */
function extractColorsForContrast(options) {
  if (!options || options.color === "transparent") return [];
  if (options.gradient) {
    return options.gradient.colorStops.map((stop) => stop.color);
  }
  return options.color != null ? [options.color] : [];
}

function computeMinContrastRatio() {
  const settings = collectSettingsFromForm();
  const bgColors = extractColorsForContrast(settings.backgroundOptions);
  const fgColorGroups = [
    extractColorsForContrast(settings.dotsOptions),
    extractColorsForContrast(settings.cornersSquareOptions),
    extractColorsForContrast(settings.cornersDotOptions),
  ];

  let minRatio = 21;
  for (const bg of bgColors) {
    for (const fgColors of fgColorGroups) {
      for (const fg of fgColors) {
        try {
          minRatio = Math.min(minRatio, getContrastRatio(bg, fg));
        } catch {
          // 유효하지 않은 색상 무시
        }
      }
    }
  }
  return minRatio;
}

/**
 * 점·모서리가 배경보다 밝은(색이 반전된) QR인지 확인한다.
 * 대비가 충분해도 색 반전을 읽지 못하는 스캐너가 있다.
 */
function isInvertedQr(settings) {
  const bgColors = extractColorsForContrast(settings.backgroundOptions);
  const fgColors = [
    settings.dotsOptions,
    settings.cornersSquareOptions,
    settings.cornersDotOptions,
  ].flatMap(extractColorsForContrast);
  return bgColors.some((bg) =>
    fgColors.some((fg) => getRelativeLuminance(fg) > getRelativeLuminance(bg)),
  );
}

function applyContrastWarning(warningEl, textEl, ratio) {
  if (!warningEl) return;
  const boxEl = warningEl.querySelector(".contrast-warning-box");
  let level = null;
  let msg = "";
  if (ratio < 1.5) {
    level = "severe";
    msg = `명도 대비 ${ratio.toFixed(1)}:1 — 배경과 QR 색이 거의 구별되지 않아 대부분의 기기에서 인식이 안 돼요.`;
  } else if (ratio < 3) {
    level = "moderate";
    msg = `명도 대비 ${ratio.toFixed(1)}:1 — 대비가 낮아서 일부 기기에서 인식이 잘 안 될 수 있어요.`;
  }
  if (level) {
    if (textEl) textEl.textContent = msg;
    if (boxEl) boxEl.className = `contrast-warning-box warning-${level}`;
    warningEl.style.display = "";
  } else {
    warningEl.style.display = "none";
  }
}

function updateContrastWarning() {
  const ratio = computeMinContrastRatio();
  applyContrastWarning(
    document.getElementById("qr-contrast-warning"),
    document.getElementById("contrast-warning-text"),
    ratio,
  );
  return ratio;
}

/**
 * 한글 등 UTF-8에서 여러 바이트를 차지하는 문자가 많으면 QR에 담기는
 * 실제 바이트 수가 늘어나고, 그만큼 모듈(점) 개수도 늘어나(=버전이 올라가)
 * 코드가 조밀해진다. qr-code-styling(qrcode-generator 기반)이 내부적으로
 * 계산해 둔 실제 격자 크기(_qr.getModuleCount())를 그대로 읽어서 판단하므로
 * 버전별 용량 표를 별도로 유지보수할 필요가 없다.
 */
function applyDensityWarning(warningEl, textEl, moduleCount, byteLength) {
  if (!warningEl) return;
  const boxEl = warningEl.querySelector(".contrast-warning-box");
  let level = null;
  let msg = "";
  if (moduleCount >= 97) {
    level = "severe";
    msg = `내용이 많아 QR이 매우 촘촘해요 (${moduleCount}×${moduleCount}, ${byteLength}바이트). 작게 인쇄하면 스캔이 어려울 수 있어요.`;
  } else if (moduleCount >= 57) {
    level = "moderate";
    msg = `내용이 많아 QR이 조금 촘촘해요 (${moduleCount}×${moduleCount}, ${byteLength}바이트). 일부 기기에서 초점이 잘 안 맞을 수 있어요.`;
  }
  if (level) {
    if (textEl) textEl.textContent = msg;
    if (boxEl) boxEl.className = `contrast-warning-box warning-${level}`;
    warningEl.style.display = "";
  } else {
    warningEl.style.display = "none";
  }
}

function updateDensityWarning(qrCode, data) {
  const warningEl = document.getElementById("qr-density-warning");
  const moduleCount = qrCode?._qr?.getModuleCount?.();
  if (!moduleCount) {
    if (warningEl) warningEl.style.display = "none";
    return;
  }
  const byteLength = new TextEncoder().encode(data).length;
  applyDensityWarning(
    warningEl,
    document.getElementById("density-warning-text"),
    moduleCount,
    byteLength,
  );
}

/* ==================== QR 코드 생성 ==================== */

const QUIET_ZONE_MODULES = 4; // QR 표준이 요구하는 바깥 여백(칸)

/** QR 한 변의 칸(모듈) 수. 내용이 최대 용량을 넘으면 라이브러리가 에러를 던진다. */
function getModuleCount(data, errorCorrectionLevel) {
  // 칸 수만 필요하므로, 느린 그리기 단계는 건너뛴다 (vendor에 고정된 1.9.2 기준)
  class ModuleCounter extends QRCodeStyling {
    _setupSvg() {}
    _setupCanvas() {}
  }
  const counter = new ModuleCounter({
    data: toUtf8BinaryString(data),
    qrOptions: { typeNumber: 0, errorCorrectionLevel },
  });
  return counter._qr.getModuleCount();
}

/**
 * qr-code-styling과 같은 방식으로 점 크기를 계산할 때 쓰는 한 변의 칸 수.
 * 원형 QR은 원 안에 사각형 QR이 들어가므로 √2배만큼 자리가 더 필요하다.
 */
function getSpanModules(moduleCount, shape) {
  return shape === "circle" ? moduleCount * Math.SQRT2 : moduleCount;
}

/** 표준 여백(4칸)이 나오는 margin(px)을 계산한다. */
function getAutoMargin(moduleCount, { shape, width, height }) {
  const size = Math.min(width, height);
  const span = getSpanModules(moduleCount, shape);
  const dotSize = Math.floor(size / (span + QUIET_ZONE_MODULES * 2));
  if (dotSize < 1) return 0;
  return Math.floor((size - span * dotSize) / 2);
}

/** 실제로 그려진 QR의 바깥 여백이 몇 칸인지 계산한다. */
function getQuietZoneModules(moduleCount, { shape, margin, width, height }) {
  const size = Math.min(width, height);
  const span = getSpanModules(moduleCount, shape);
  const actualMargin = margin ?? getAutoMargin(moduleCount, { shape, width, height });
  const dotSize = Math.floor((size - actualMargin * 2) / span);
  if (dotSize < 1) return 0;
  return (size - span * dotSize) / 2 / dotSize;
}

/** 생성 에러를 사용자에게 보여줄 문장으로 바꾼다. */
function getGenerateErrorMessage(err) {
  if (typeof QRCodeStyling === "undefined") {
    return "QR을 만드는 데 필요한 파일을 불러오지 못했어요. 페이지를 새로고침해 주세요.";
  }
  const text = String(err?.message ?? err);
  if (/overflow/i.test(text)) {
    return "내용이 너무 길어요. 줄이거나 오류 복원율을 낮춰 주세요.";
  }
  if (/too small/i.test(text)) {
    return "QR 크기가 너무 작아요. 너비와 높이를 키우거나 바깥 여백을 줄여 주세요.";
  }
  return "QR을 만들지 못했어요. 입력한 내용과 디자인 설정을 확인해 주세요.";
}

/**
 * QR 코드를 생성하는 함수
 *
 * @param {string} data - QR 코드에 인코딩할 데이터 (이미 형식이 맞춰진 최종 문자열)
 * @param {object} settings - 사용자 커스터마이징 옵션 (margin이 null이면 4칸으로 자동 계산)
 * @returns {QRCodeStyling} 생성된 QRCodeStyling 인스턴스
 */
function generate(data, settings = {}, type = "canvas") {
  const {
    errorCorrLvl = "Q",
    image,
    margin = null,
    shape = "square",
    imageOptions = {},
    dotsOptions = {},
    backgroundOptions = {},
    cornersSquareOptions = {},
    cornersDotOptions = {},
    width = 300,
    height = 300,
  } = settings;

  const moduleCount = getModuleCount(data, errorCorrLvl);
  const marginPx = margin ?? getAutoMargin(moduleCount, { shape, width, height });
  // 점 하나가 1px도 안 되면 라이브러리가 빈 이미지를 만들므로 미리 막는다
  if ((Math.min(width, height) - marginPx * 2) / getSpanModules(moduleCount, shape) < 1) {
    throw new Error("The canvas is too small.");
  }

  const qrCode = new QRCodeStyling({
    width,
    height,
    type,
    shape,
    data: toUtf8BinaryString(data),
    image,
    margin: marginPx,

    qrOptions: {
      typeNumber: 0,
      errorCorrectionLevel: errorCorrLvl,
    },

    imageOptions: {
      hideBackgroundDots: true,
      imageSize: imageOptions.imageSize ?? 0.4,
      margin: imageOptions.margin ?? 0,
      crossOrigin: "anonymous",
    },

    dotsOptions: {
      color: dotsOptions.color ?? "#000",
      gradient: dotsOptions.gradient,
      type: dotsOptions.type ?? "square",
    },

    backgroundOptions: {
      color: backgroundOptions.color ?? "#fff",
      gradient: backgroundOptions.gradient,
    },

    cornersSquareOptions: {
      color: cornersSquareOptions.color,
      gradient: cornersSquareOptions.gradient,
      type: cornersSquareOptions.type,
    },

    cornersDotOptions: {
      color: cornersDotOptions.color,
      gradient: cornersDotOptions.gradient,
      type: cornersDotOptions.type,
    },
  });

  return qrCode;
}

/**
 * 도트/모서리 사각형/모서리 도트를 "투명(구멍 뚫기)"으로 설정했을 때, 그
 * 요소가 있던 자리의 배경만 정확히 뚫어서 비우고 나머지 배경(여백 등)은
 * 그대로 남긴다.
 *
 * qr-code-styling이 svg 안에 이미 만들어 둔 "clip-path-dot-color-*" /
 * "clip-path-corners-square-color-*" / "clip-path-corners-dot-color-*"
 * 클립패스(해당 요소 하나하나의 정확한 모양/회전 — 실제 렌더링과 100% 동일)를
 * 그대로 재사용해서, 배경을 그리는 사각형에 mask로 적용한다. 그런 다음 해당
 * 요소 자체를 칠하던 rect는 지워서 순수하게 "뚫린 구멍"만 남긴다.
 *
 * @param {{dots?: boolean, cornersSquare?: boolean, cornersDot?: boolean}} punch
 */
function applyQrHolePunch(svgEl, punch) {
  const clipPathPrefixes = [];
  if (punch.dots) clipPathPrefixes.push("clip-path-dot-color-");
  if (punch.cornersSquare) clipPathPrefixes.push("clip-path-corners-square-color-");
  if (punch.cornersDot) clipPathPrefixes.push("clip-path-corners-dot-color-");
  if (!clipPathPrefixes.length) return;

  const bgRects = svgEl.querySelectorAll(
    '[clip-path*="clip-path-background-color-"]',
  );
  const holeClipPaths = clipPathPrefixes.flatMap((prefix) =>
    [...svgEl.querySelectorAll(`[id^="${prefix}"]`)],
  );
  if (!bgRects.length || !holeClipPaths.length) return;

  const svgNS = "http://www.w3.org/2000/svg";
  const width = svgEl.getAttribute("width") || 300;
  const height = svgEl.getAttribute("height") || 300;

  let defs = svgEl.querySelector("defs");
  if (!defs) {
    defs = document.createElementNS(svgNS, "defs");
    svgEl.insertBefore(defs, svgEl.firstChild);
  }

  const maskId = `qr-hole-mask-${Math.random().toString(36).slice(2, 9)}`;
  const mask = document.createElementNS(svgNS, "mask");
  mask.setAttribute("id", maskId);
  mask.setAttribute("maskUnits", "userSpaceOnUse");
  mask.setAttribute("x", "0");
  mask.setAttribute("y", "0");
  mask.setAttribute("width", String(width));
  mask.setAttribute("height", String(height));

  // mask는 흰색=보임/검정색=숨김이므로, 전체를 흰색으로 채운 뒤 구멍 낼 모양만
  // 검정으로 덮어써서 그 자리만 구멍이 뚫리게 한다.
  const visibleRect = document.createElementNS(svgNS, "rect");
  visibleRect.setAttribute("x", "0");
  visibleRect.setAttribute("y", "0");
  visibleRect.setAttribute("width", String(width));
  visibleRect.setAttribute("height", String(height));
  visibleRect.setAttribute("fill", "white");
  mask.appendChild(visibleRect);

  const holesGroup = document.createElementNS(svgNS, "g");
  holesGroup.setAttribute("fill", "black");
  holeClipPaths.forEach((clipPath) => {
    [...clipPath.children].forEach((shape) => {
      holesGroup.appendChild(shape.cloneNode(true));
    });
  });
  mask.appendChild(holesGroup);
  defs.appendChild(mask);

  bgRects.forEach((rect) => rect.setAttribute("mask", `url(#${maskId})`));

  // 구멍 낸 요소 자체를 칠하던 rect는 제거해서 순수하게 "뚫린 구멍"만 남긴다
  clipPathPrefixes.forEach((prefix) => {
    svgEl
      .querySelectorAll(`[clip-path*="${prefix}"]`)
      .forEach((el) => el.remove());
  });
}

/**
 * qr-code-styling이 만드는 svg에는 width/height 속성만 있고 viewBox가 없어서,
 * CSS로 크기를 줄이면 "축소"가 아니라 "잘림"이 발생한다.
 * viewBox를 직접 채워주고 고정 width/height 속성은 지워서,
 * CSS(%, dvw 등)로 비율 유지 반응형 스케일링이 되도록 만든다.
 */
function makeQrSvgResponsive(container) {
  const svgEl = container.querySelector("svg");
  if (!svgEl) return;

  const width =
    svgEl.getAttribute("width") || svgEl.style.width.replace("px", "");
  const height =
    svgEl.getAttribute("height") || svgEl.style.height.replace("px", "");

  if (width && height) {
    svgEl.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svgEl.removeAttribute("width");
    svgEl.removeAttribute("height");
    svgEl.style.width = "";
    svgEl.style.height = "";
  }
}

/**
 * 새 QR을 생성해 기존 SVG와 원자적으로 교체한다 (replaceChildren).
 * innerHTML 초기화를 하지 않으므로 깜빡임이 없다.
 */
function renderQrPreviewAuto(data, settings) {
  const type = document.getElementById("qr-type-select").value;
  const holePunch = {
    dots: settings.dotsOptions?.color === "transparent",
    cornersSquare: settings.cornersSquareOptions?.color === "transparent",
    cornersDot: settings.cornersDotOptions?.color === "transparent",
  };
  const needsHolePunch =
    holePunch.dots || holePunch.cornersSquare || holePunch.cornersDot;
  const newQrCode = generate(data, settings, needsHolePunch ? "svg" : "canvas");
  const temp = document.createElement("div");
  newQrCode.append(temp);

  currentHolePunchedSvg = null;
  if (needsHolePunch) {
    const svgEl = temp.querySelector("svg");
    if (svgEl) {
      applyQrHolePunch(svgEl, holePunch);
      currentHolePunchedSvg = {
        el: svgEl,
        width: settings.width ?? 300,
        height: settings.height ?? 300,
      };
    }
  }

  makeQrSvgResponsive(temp);
  const newEl = temp.firstElementChild;
  if (!newEl) return;
  setQrAccessibleName(newEl, type);
  document.getElementById("qr-preview").replaceChildren(newEl);
  document.querySelector(".stage").classList.remove("is-empty");
  currentQrCode = newQrCode;
  currentQrData = data;
  const ratio = updateContrastWarning();
  updateDensityWarning(newQrCode, data);
  updateStatusChips(ratio, settings, newQrCode);
  updatePreviewSize();
}

/** 스크린리더용 이름. 비밀번호 같은 내용이 읽히지 않도록 종류만 넣는다. */
function setQrAccessibleName(el, type) {
  el.setAttribute("role", "img");
  el.setAttribute("aria-label", `${QR_TYPE_LABELS[type] || type} QR 코드 미리보기`);
}

/**
 * 미리보기를 그린다. 만들 수 없으면 이전 QR을 지우고 이유를 보여준다.
 * @returns {string | null} 실패했을 때 사용자에게 보여줄 문장
 */
function tryRenderQrPreview(data, settings) {
  try {
    renderQrPreviewAuto(data, settings);
    return null;
  } catch (err) {
    console.error(err);
    const message = getGenerateErrorMessage(err);
    resetQrPreview(message);
    return message;
  }
}

const PREVIEW_EMPTY_MESSAGE = "내용을 입력하면 여기에 QR이 바로 나타나요";
let previewPlaceholder = null; // 처음 안내 요소. QR로 교체돼도 다시 쓰려고 시작할 때 잡아 둔다

/** 미리보기를 안내 화면으로 되돌리고 상태 칩과 경고를 숨긴다. */
function resetQrPreview(errorMessage = null) {
  const previewEl = document.getElementById("qr-preview");
  previewPlaceholder.classList.toggle("is-error", Boolean(errorMessage));
  previewPlaceholder.querySelector("span").textContent = errorMessage || PREVIEW_EMPTY_MESSAGE;
  if (previewPlaceholder.parentElement !== previewEl) {
    previewEl.replaceChildren(previewPlaceholder);
  }

  document.querySelector(".stage").classList.add("is-empty");
  document.getElementById("qr-status-chips").replaceChildren();
  document.getElementById("qr-contrast-warning").style.display = "none";
  document.getElementById("qr-density-warning").style.display = "none";
  currentQrCode = null;
  currentQrData = null;
  currentHolePunchedSvg = null;
  announceStatus(errorMessage || "");
  updatePreviewSize();
}

/** 상태 문장이 실제로 바뀌었을 때만 스크린리더에 전달한다. */
function announceStatus(message) {
  const el = document.getElementById("qr-status-live");
  if (el && el.textContent !== message) el.textContent = message;
}

/**
 * 미리보기 아래 상태 칩을 갱신한다. 경고할 것이 하나도 없을 때만 초록 칩을 보여준다.
 * 투명한 부분이 있으면 붙일 곳에 따라 결과가 달라지므로 안내 칩을 대신 보여준다.
 */
function updateStatusChips(ratio, settings, qrCode) {
  const contrastShown =
    document.getElementById("qr-contrast-warning").style.display !== "none";
  const densityShown =
    document.getElementById("qr-density-warning").style.display !== "none";
  const isTransparent = (options) => options?.color === "transparent";
  const bgTransparent = isTransparent(settings.backgroundOptions);
  const holePunched = [
    settings.dotsOptions,
    settings.cornersSquareOptions,
    settings.cornersDotOptions,
  ].some(isTransparent);

  const chips = [];
  if (holePunched) {
    chips.push(["info", "구멍 뚫기 · 붙일 곳의 배경과 대비를 확인해 주세요"]);
  } else if (bgTransparent) {
    chips.push(["info", "배경 없음 · 붙일 곳의 배경과 대비를 확인해 주세요"]);
  }
  if (isInvertedQr(settings)) {
    chips.push(["warn", "점이 배경보다 밝아요 · 일부 스캐너에서 인식이 안 될 수 있어요"]);
  }
  if (
    !bgTransparent &&
    getQuietZoneModules(qrCode._qr.getModuleCount(), settings) < QUIET_ZONE_MODULES - 0.01
  ) {
    chips.push(["warn", "바깥 여백이 좁아요 · 어두운 배경에서는 인식이 안 될 수 있어요"]);
  }

  // 읽어 줄 문장에는 계속 바뀌는 숫자(대비, 바이트 수)를 넣지 않는다
  const spoken = chips.map(([, text]) => text);
  if (contrastShown) spoken.push("명도 대비가 낮아서 인식이 잘 안 될 수 있어요");
  if (densityShown) spoken.push("내용이 많아 QR이 촘촘해요");
  if (spoken.length === 0) {
    chips.push(["ok", `인식 잘 되는 QR이에요 · 대비 ${ratio.toFixed(1)}:1`]);
    spoken.push("인식 잘 되는 QR이에요");
  }

  document.getElementById("qr-status-chips").replaceChildren(
    ...chips.map(([level, text]) => {
      const chip = document.createElement("div");
      chip.className = `status-chip status-${level}`;
      chip.textContent = text;
      return chip;
    }),
  );
  announceStatus(spoken.join(". "));
}

/* ==================== 미리보기 보기 모드 (너비 기준 / 높이 기준 / 직접 조절) ==================== */
const PREVIEW_VIEW_MODE_KEY = "qr-preview-view-mode-v1";
const PREVIEW_MANUAL_SIZE_KEY = "qr-preview-manual-size-v1";
const PREVIEW_MANUAL_SIZE_DEFAULT = 320;

function getPreviewViewMode() {
  const v = storageGet(PREVIEW_VIEW_MODE_KEY);
  return v === "width" || v === "manual" ? v : "height";
}

function setPreviewViewMode(mode) {
  storageSet(PREVIEW_VIEW_MODE_KEY, mode);
}

/**
 * "직접 조절" 모드는 1:1 비율 고정이라 width 한 값만 저장하면 되고,
 * height는 CSS aspect-ratio가 그대로 따라가게 둔다.
 */
function getManualPreviewSize() {
  const saved = Number(storageGet(PREVIEW_MANUAL_SIZE_KEY));
  return saved > 0 ? saved : PREVIEW_MANUAL_SIZE_DEFAULT;
}

function saveManualPreviewSize(width) {
  storageSet(PREVIEW_MANUAL_SIZE_KEY, String(Math.round(width)));
}

/** 저장되어 있던(또는 기본) 폭을 #qr-preview에 인라인 width로 적용 (height는 aspect-ratio가 계산) */
function applyManualPreviewSize() {
  const previewEl = document.getElementById("qr-preview");
  previewEl.style.width = `${getManualPreviewSize()}px`;
  previewEl.style.removeProperty("height");
}

function isMobileLayout() {
  return window.matchMedia("(max-width: 899px)").matches;
}

function outerHeight(el) {
  if (!el) return 0;
  const style = getComputedStyle(el);
  return (
    el.offsetHeight +
    parseFloat(style.marginTop || "0") +
    parseFloat(style.marginBottom || "0")
  );
}

/**
 * "화면에 맞춤" 모드: 미리보기 영역(.stage-center)에 잘리지 않고 들어가는
 * 가장 큰 정사각형 크기를 계산해 #qr-preview에 적용한다.
 * "작게" 모드는 CSS 기본 크기를, "직접 조절" 모드는 사용자가 정한 크기를 쓴다.
 */
function updatePreviewSize() {
  const previewEl = document.getElementById("qr-preview");
  if (!previewEl) return;
  if (isMobileLayout()) return; // 모바일은 editor.css가 고정된 작은 미리보기로 보여준다
  const mode = getPreviewViewMode();
  if (mode === "manual") return;
  if (mode !== "height") {
    previewEl.style.removeProperty("width");
    previewEl.style.removeProperty("height");
    return;
  }
  const stage = previewEl.closest(".stage-center");
  if (!stage) return;
  const cs = getComputedStyle(stage);
  const gap = parseFloat(cs.rowGap) || 0;
  const availW =
    stage.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  let othersH = 0;
  [...stage.children].forEach((child) => {
    if (child === previewEl) return;
    othersH += outerHeight(child) + gap;
  });
  const availH =
    stage.clientHeight -
    parseFloat(cs.paddingTop) -
    parseFloat(cs.paddingBottom) -
    othersH;
  const size = Math.max(160, Math.floor(Math.min(availW, availH)));
  previewEl.style.width = `${size}px`;
  previewEl.style.height = `${size}px`;
}

let previewSizeRaf = null;
function schedulePreviewSizeUpdate() {
  if (previewSizeRaf) cancelAnimationFrame(previewSizeRaf);
  previewSizeRaf = requestAnimationFrame(() => {
    previewSizeRaf = null;
    updatePreviewSize();
  });
}

function applyPreviewViewMode(mode) {
  const previewEl = document.getElementById("qr-preview");
  previewEl.classList.toggle("view-mode-width", mode === "width");
  previewEl.classList.toggle("view-mode-height", mode === "height");
  previewEl.classList.toggle("view-mode-manual", mode === "manual");
  document
    .querySelectorAll('input[name="preview-view-mode"]')
    .forEach((input) => {
      input.checked = input.value === mode;
    });

  if (mode === "manual") {
    applyManualPreviewSize();
  } else {
    previewEl.style.removeProperty("width");
    updatePreviewSize();
  }
}

/**
 * "직접 조절" 모드에서 사용자가 리사이즈 핸들을 드래그해 박스 크기를 바꾸면
 * 그 크기를 감지해 localStorage에 저장(다음 접속 시 그대로 복원)한다.
 */
function initManualPreviewResizeObserver() {
  const previewEl = document.getElementById("qr-preview");
  if (!previewEl || typeof ResizeObserver === "undefined") return;

  const observer = new ResizeObserver((entries) => {
    if (getPreviewViewMode() !== "manual" || isMobileLayout()) return;
    const entry = entries[0];
    const box = entry.borderBoxSize?.[0];
    const width = box ? box.inlineSize : entry.contentRect.width;
    if (width > 0) saveManualPreviewSize(width);
  });
  observer.observe(previewEl);
}

function initPreviewViewMode() {
  applyPreviewViewMode(getPreviewViewMode());
  initManualPreviewResizeObserver();

  document
    .querySelectorAll('input[name="preview-view-mode"]')
    .forEach((input) => {
      input.addEventListener("change", (e) => {
        if (!e.target.checked) return;
        setPreviewViewMode(e.target.value);
        applyPreviewViewMode(e.target.value);
      });
    });

  window.addEventListener("resize", schedulePreviewSizeUpdate);
  window.addEventListener("orientationchange", schedulePreviewSizeUpdate);
  window.addEventListener("load", schedulePreviewSizeUpdate);
}

/**
 * 미리보기 배경은 투명한 부분을 바로 알아볼 수 있도록 체크무늬로 고정한다.
 * (화면 표시용이라 다운로드 결과에는 영향이 없다)
 */
function initPreviewBgSettings() {
  document.getElementById("qr-preview")?.classList.add("preview-bg-checkerboard");
}

/**
 * 체크박스로 그라데이션 사용 여부를 토글했을 때, 해당 영역 input들을 읽어서
 * gradient 객체를 만들어주는 헬퍼. 체크 안 했으면 undefined 반환 (-> color 단독 사용)
 *
 * @param {string} prefix - "dots" | "bg" | "corners-square" | "corners-dot"
 */
function readGradient(prefix) {
  const toggle = document.getElementById(`${prefix}-gradient-toggle`);
  if (!toggle || !toggle.checked) {
    return undefined;
  }

  const type = document.getElementById(`${prefix}-gradient-type-select`).value;
  const rotationDeg = Number(
    document.getElementById(`${prefix}-gradient-rotation-input`).value,
  );
  const color1 = document.getElementById(
    `${prefix}-gradient-color1-input`,
  ).value;
  const color2 = document.getElementById(
    `${prefix}-gradient-color2-input`,
  ).value;

  return {
    type,
    rotation: (rotationDeg * Math.PI) / 180,
    colorStops: [
      { offset: 0, color: color1 },
      { offset: 1, color: color2 },
    ],
  };
}

/**
 * 그라데이션 객체를 다시 화면 입력칸에 채워주는 헬퍼 (readGradient의 반대)
 */
function applyGradientToForm(prefix, gradient) {
  const toggle = document.getElementById(`${prefix}-gradient-toggle`);
  const fields = document.getElementById(`${prefix}-gradient-fields`);

  if (gradient) {
    toggle.checked = true;
    document.getElementById(`${prefix}-gradient-type-select`).value =
      gradient.type ?? "linear";
    document.getElementById(`${prefix}-gradient-rotation-input`).value =
      Math.round(((gradient.rotation ?? 0) * 180) / Math.PI);
    document.getElementById(`${prefix}-gradient-color1-input`).value =
      gradient.colorStops?.[0]?.color ?? "#000000";
    document.getElementById(`${prefix}-gradient-color2-input`).value =
      gradient.colorStops?.[1]?.color ?? "#ffffff";
  } else {
    toggle.checked = false;
  }

  fields.style.display = toggle.checked ? "" : "none";
}

/**
 * "투명" 체크박스(dots/bg 공통) 상태에 맞춰 색상·그라데이션 입력칸을 숨김/표시.
 */
function syncTransparentVisibility(prefix) {
  const toggle = document.getElementById(`${prefix}-transparent-toggle`);
  if (!toggle) return;

  const hide = toggle.checked;
  const colorLabel = document
    .getElementById(`${prefix}-color-input`)
    ?.closest("label");
  const gradientToggle = document.getElementById(`${prefix}-gradient-toggle`);
  const gradientLabel = gradientToggle?.closest("label");
  const gradientFields = document.getElementById(`${prefix}-gradient-fields`);

  if (colorLabel) colorLabel.style.display = hide ? "none" : "";
  if (gradientLabel) gradientLabel.style.display = hide ? "none" : "";
  if (gradientFields) {
    gradientFields.style.display =
      !hide && gradientToggle?.checked ? "" : "none";
  }
}

/**
 * 모서리 사각형/도트의 "색상" 선택(select)이 "직접 지정"이 아니면
 * 색상·그라데이션 입력칸을 숨긴다.
 */
function syncColorModeVisibility(prefix) {
  const select = document.getElementById(`${prefix}-color-mode-select`);
  const fields = document.getElementById(`${prefix}-color-fields`);
  if (!select || !fields) return;
  fields.style.display = select.value === "custom" ? "" : "none";
}

/** 바깥 여백(px). 비어 있으면 null = 4칸으로 자동 계산. */
function readMargin() {
  const raw = document.getElementById("margin-input").value.trim();
  return raw === "" ? null : Math.max(0, Number(raw));
}

const LOGO_SIZE_MAX = 0.5;

/** 로고 크기를 0~0.5로 제한한다. (HTML의 max는 직접 입력한 값을 막지 않는다) */
function clampLogoSize(value) {
  const size = Number(value);
  return Number.isFinite(size) ? Math.min(LOGO_SIZE_MAX, Math.max(0, size)) : 0;
}

/**
 * 디자인 설정 영역의 모든 입력값을 읽어서 generate()에 넘길 settings 객체로 변환
 */
function collectSettingsFromForm() {
  const cornersSquareType = document.getElementById(
    "corners-square-type-select",
  ).value;
  const cornersDotType = document.getElementById(
    "corners-dot-type-select",
  ).value;
  const logoSource =
    document.querySelector('input[name="logo-source"]:checked')?.value ?? "url";
  const image =
    logoSource === "upload"
      ? logoDataUrl || undefined
      : document.getElementById("logo-url-input").value || undefined;

  const dotsTransparent = document.getElementById(
    "dots-transparent-toggle",
  ).checked;
  const dotsOptions = {
    color: dotsTransparent
      ? "transparent"
      : document.getElementById("dots-color-input").value,
    type: document.getElementById("dots-type-select").value,
    gradient: dotsTransparent ? undefined : readGradient("dots"),
  };

  const bgTransparent = document.getElementById(
    "bg-transparent-toggle",
  ).checked;
  const backgroundOptions = {
    color: bgTransparent
      ? "transparent"
      : document.getElementById("bg-color-input").value,
    gradient: bgTransparent ? undefined : readGradient("bg"),
  };

  // 모서리 사각형 색상: 직접 지정 / 투명(구멍 뚫기) / 점 스타일 색상 따라가기(기본).
  // "따라가기"인데 도트가 "투명(구멍 뚫기)" 상태라 따라갈 실제 색이 없는 경우에는
  // 모서리(파인더 패턴)까지 함께 사라져 인식이 아예 불가능해지므로, 기본 검정색으로
  // 대체한다 — 모서리를 투명하게 하고 싶으면 아래에서 명시적으로 "투명"을 선택해야 한다.
  const cornersSquareColorMode = document.getElementById(
    "corners-square-color-mode-select",
  ).value;
  const cornersSquareOptions =
    cornersSquareColorMode === "custom"
      ? {
          colorMode: "custom",
          color: document.getElementById("corners-square-color-input").value,
          type: cornersSquareType || undefined,
          gradient: readGradient("corners-square"),
        }
      : cornersSquareColorMode === "transparent"
        ? {
            colorMode: "transparent",
            color: "transparent",
            type: cornersSquareType || undefined,
            gradient: undefined,
          }
        : {
            colorMode: "follow-dots",
            color: dotsOptions.color === "transparent" ? "#000000" : dotsOptions.color,
            type: cornersSquareType || undefined,
            gradient: dotsOptions.color === "transparent" ? undefined : dotsOptions.gradient,
          };

  // 모서리 도트 색상: 직접 지정 / 투명(구멍 뚫기) / 모서리 사각형 색상 따라가기 /
  // 점 스타일 색상 따라가기(기본)
  const cornersDotColorMode = document.getElementById(
    "corners-dot-color-mode-select",
  ).value;
  const cornersDotColorSource =
    cornersDotColorMode === "custom"
      ? {
          color: document.getElementById("corners-dot-color-input").value,
          gradient: readGradient("corners-dot"),
        }
      : cornersDotColorMode === "transparent"
        ? { color: "transparent", gradient: undefined }
        : cornersDotColorMode === "follow-corners-square"
          ? {
              color: cornersSquareOptions.color,
              gradient: cornersSquareOptions.gradient,
            }
          : {
              color:
                dotsOptions.color === "transparent" ? "#000000" : dotsOptions.color,
              gradient:
                dotsOptions.color === "transparent" ? undefined : dotsOptions.gradient,
            };
  const cornersDotOptions = {
    colorMode: cornersDotColorMode,
    color: cornersDotColorSource.color,
    type: cornersDotType || undefined,
    gradient: cornersDotColorSource.gradient,
  };

  return {
    errorCorrLvl: document.getElementById("error-corr-select").value,
    image,
    margin: readMargin(),
    shape: document.getElementById("shape-select").value,
    width: Number(document.getElementById("width-input").value),
    height: Number(document.getElementById("height-input").value),

    imageOptions: {
      imageSize: clampLogoSize(document.getElementById("image-size-input").value),
      margin: Number(document.getElementById("image-margin-input").value),
    },

    dotsOptions,
    backgroundOptions,
    cornersSquareOptions,
    cornersDotOptions,
  };
}

/**
 * settings 객체를 화면 입력칸에 다시 채워주는 헬퍼 (collectSettingsFromForm의 반대).
 * 스타일 불러오기 / 히스토리 불러오기에서 공통으로 사용.
 */
function applySettingsToForm(settings) {
  document.getElementById("error-corr-select").value =
    settings.errorCorrLvl ?? "Q";
  document.getElementById("logo-url-input").value = settings.image ?? "";
  document.querySelector('input[name="logo-source"][value="url"]').checked =
    true;
  document.getElementById("logo-url-area").style.display = "";
  document.getElementById("logo-upload-area").style.display = "none";
  setUploadedLogo(null);
  document.getElementById("margin-input").value = settings.margin ?? "";
  document.getElementById("shape-select").value = settings.shape ?? "square";
  document.getElementById("width-input").value = settings.width ?? 300;
  document.getElementById("height-input").value = settings.height ?? 300;

  document.getElementById("image-size-input").value = clampLogoSize(
    settings.imageOptions?.imageSize ?? 0.4,
  );
  document.getElementById("image-margin-input").value =
    settings.imageOptions?.margin ?? 0;

  const bgTransparent = settings.backgroundOptions?.color === "transparent";
  document.getElementById("bg-transparent-toggle").checked = bgTransparent;
  document.getElementById("bg-color-input").value = bgTransparent
    ? "#ffffff"
    : (settings.backgroundOptions?.color ?? "#ffffff");
  applyGradientToForm("bg", settings.backgroundOptions?.gradient);
  syncTransparentVisibility("bg");

  const dotsTransparent = settings.dotsOptions?.color === "transparent";
  document.getElementById("dots-transparent-toggle").checked = dotsTransparent;
  document.getElementById("dots-color-input").value = dotsTransparent
    ? "#000000"
    : (settings.dotsOptions?.color ?? "#000000");
  document.getElementById("dots-type-select").value =
    settings.dotsOptions?.type ?? "square";
  applyGradientToForm("dots", settings.dotsOptions?.gradient);
  syncTransparentVisibility("dots");

  // colorMode가 없는(신규 기능 이전에 저장된) 기존 프리셋/히스토리는 사용자가
  // 직접 지정했던 색을 그대로 보존해야 하므로 "custom"으로 취급한다.
  const cornersSquareColorMode = settings.cornersSquareOptions?.colorMode;
  document.getElementById("corners-square-color-mode-select").value = [
    "follow-dots",
    "transparent",
  ].includes(cornersSquareColorMode)
    ? cornersSquareColorMode
    : "custom";
  document.getElementById("corners-square-color-input").value =
    settings.cornersSquareOptions?.color ?? "#000000";
  document.getElementById("corners-square-type-select").value =
    settings.cornersSquareOptions?.type ?? "";
  applyGradientToForm(
    "corners-square",
    settings.cornersSquareOptions?.gradient,
  );
  syncColorModeVisibility("corners-square");

  const cornersDotColorMode = settings.cornersDotOptions?.colorMode;
  document.getElementById("corners-dot-color-mode-select").value = [
    "follow-dots",
    "follow-corners-square",
    "transparent",
    "custom",
  ].includes(cornersDotColorMode)
    ? cornersDotColorMode
    : "custom";
  document.getElementById("corners-dot-color-input").value =
    settings.cornersDotOptions?.color ?? "#000000";
  document.getElementById("corners-dot-type-select").value =
    settings.cornersDotOptions?.type ?? "";
  applyGradientToForm("corners-dot", settings.cornersDotOptions?.gradient);
  syncColorModeVisibility("corners-dot");
}

/**
 * 선택된 QR 종류에 해당하는 입력 영역만 보여주고 나머지는 숨김
 */
function syncTypeFields() {
  const selectedType = document.getElementById("qr-type-select").value;
  QR_TYPES.forEach((type) => {
    const section = document.getElementById(`type-fields-${type}`);
    section.style.display = type === selectedType ? "" : "none";
  });
  syncTypeTiles(selectedType);
}

/**
 * 입력값 또는 디자인 설정 변경 시 500ms 디바운스 후 자동으로 미리보기를 갱신하고,
 * 2000ms 후 히스토리에 기록한다.
 */
function scheduleAutoPreview() {
  syncDesignUi();
  clearTimeout(autoPreviewTimer);
  clearTimeout(autoHistoryTimer);

  autoPreviewTimer = setTimeout(() => {
    const type = document.getElementById("qr-type-select").value;
    const data = buildDataString(type, { silent: true });
    if (!data) {
      resetQrPreview(findInputProblem(type)?.message);
      return;
    }
    tryRenderQrPreview(data, collectSettingsFromForm());
  }, 500);

  autoHistoryTimer = setTimeout(() => {
    if (suppressHistoryRecord) return;
    const type = document.getElementById("qr-type-select").value;
    const data = buildDataString(type, { silent: true });
    // 실제로 만들어진 QR만 기록한다
    if (!data || data !== currentQrData) return;
    recordHistoryEntry(type, data, collectSettingsFromForm());
  }, 2000);
}

/**
 * 다운로드·복사·전체화면 버튼을 눌렀을 때: 지금 입력값으로 미리보기를 새로 그리고
 * 기록에 남긴다. 만들 수 없으면 이유를 알려준다.
 * @returns {{type: string, data: string, settings: object} | null}
 */
function prepareCurrentQr() {
  const type = document.getElementById("qr-type-select").value;
  const data = buildDataString(type);
  if (!data) return null;

  const settings = collectSettingsFromForm();
  const error = tryRenderQrPreview(data, settings);
  if (error) {
    showAlert(error, "QR을 만들지 못했어요");
    return null;
  }
  recordHistoryEntry(type, data, settings, { finished: true });
  return { type, data, settings };
}

/**
 * jpeg는 알파 채널을 지원하지 않으므로, 투명 배경/도트를 사용 중인데
 * jpeg를 선택했으면 안내 문구를 보여준다.
 */
function updateExportTransparentNote() {
  const noteEl = document.getElementById("export-transparent-note");
  if (!noteEl) return;
  const ext = document.getElementById("download-ext-select").value;
  const anyTransparent =
    document.getElementById("bg-transparent-toggle").checked ||
    document.getElementById("dots-transparent-toggle").checked ||
    document.getElementById("corners-square-color-mode-select").value ===
      "transparent" ||
    document.getElementById("corners-dot-color-mode-select").value ===
      "transparent";
  noteEl.style.display = anyTransparent && ext === "jpeg" ? "" : "none";
}

/**
 * "내보내기" 버튼 클릭 시: 현재 입력값/스타일로 QR을 갱신한 뒤 다운로드 모달을 띔
 */
function openExportModal() {
  const current = prepareCurrentQr();
  if (!current) return;
  const { width, height } = current.settings;
  document.getElementById("export-size").options[0].textContent =
    `디자인 크기 (${width} × ${height} px)`;

  // 내보내기 모달에도 동일한 대비 경고 표시
  const ratio = computeMinContrastRatio();
  applyContrastWarning(
    document.getElementById("export-contrast-warning"),
    document.getElementById("export-contrast-warning-text"),
    ratio,
  );
  updateExportTransparentNote();
  syncFormatButtons();

  openModal("export-modal", closeExportModal, "modal-close-btn");
}

function closeExportModal() {
  closeModal("export-modal");
}

function openPatchNotesModal() {
  // 본문에 포커스를 둬서 방향키로 바로 스크롤할 수 있게 한다
  openModal("patch-notes-modal", closePatchNotesModal, "patch-notes-content");
}

function closePatchNotesModal() {
  closeModal("patch-notes-modal");
}

/* ---------- 창 공통 처리 (포커스 가두기, ESC, 포커스 되돌리기) ---------- */
let activeModal = null;

function openModal(id, close, initialFocusId) {
  const el = document.getElementById(id);
  activeModal = { id, el, close, lastFocus: document.activeElement };
  el.style.display = "flex";
  document.getElementById(initialFocusId).focus();
}

function closeModal(id) {
  document.getElementById(id).style.display = "none";
  if (activeModal?.id !== id) return;
  const { lastFocus } = activeModal;
  activeModal = null;
  lastFocus?.focus?.({ preventScroll: true });
}

/**
 * Tab을 눌렀을 때 container 안에서만 포커스가 돌게 한다.
 * 가운데에서는 브라우저 기본 동작을 그대로 쓰고, 양 끝에서만 반대쪽으로 보낸다.
 */
function trapTabKey(event, container) {
  const items = [
    ...container.querySelectorAll(
      'button, a[href], input, select, textarea, summary, [tabindex="0"]',
    ),
  ].filter((el) => el.tabIndex >= 0 && !el.disabled && el.getClientRects().length > 0);
  if (!items.length) return;

  const first = items[0];
  const last = items[items.length - 1];
  const current = document.activeElement;
  const outside = !container.contains(current);
  if (event.shiftKey && (outside || current === first)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (outside || current === last)) {
    event.preventDefault();
    first.focus();
  }
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function loadImageFromUrl(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

/** 화면용 접근성 속성(role, aria-label)을 뺀 svg 문자열 */
function serializeSvg(el, dims) {
  const clone = el.cloneNode(true);
  if (dims) {
    if (!clone.hasAttribute("viewBox")) {
      const w = clone.getAttribute("width");
      const h = clone.getAttribute("height");
      clone.setAttribute("viewBox", `0 0 ${w} ${h}`);
    }
    clone.setAttribute("width", dims.width);
    clone.setAttribute("height", dims.height);
  }
  clone.removeAttribute("role");
  clone.removeAttribute("aria-label");
  return new XMLSerializer().serializeToString(clone);
}

function exportDimensions() {
  const size = document.getElementById("export-size").value;
  const custom = document.getElementById("export-custom");
  const width = document.getElementById("width-input").valueAsNumber;
  const height = document.getElementById("height-input").valueAsNumber;
  if (!size) return { width, height };
  if (size === "custom" && !custom.validity.valid) return null;
  const longest = size === "custom" ? custom.valueAsNumber : Number(size);
  const scale = longest / Math.max(width, height);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function syncExportSize() {
  const size = document.getElementById("export-size");
  document.getElementById("export-size-fields").hidden =
    document.getElementById("download-ext-select").value === "svg";
  document.getElementById("export-custom-field").hidden = size.value !== "custom";
  const dims = exportDimensions();
  document.getElementById("export-dimensions").textContent = dims
    ? `저장 크기: ${dims.width} × ${dims.height} px`
    : "50부터 4096까지 정수로 입력하세요.";
}

// QR을 다시 배치하지 않고 원본 SVG의 좌표계를 유지해 여백과 로고도 함께 확대한다.
async function downloadRaster(el, { width, height }, extension) {
  const svgString = serializeSvg(el, { width, height });
  const svgUrl = URL.createObjectURL(
    new Blob([svgString], { type: "image/svg+xml" }),
  );
  try {
    const img = await loadImageFromUrl(svgUrl);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.getContext("2d").drawImage(img, 0, 0, width, height);
    const mime =
      extension === "jpeg"
        ? "image/jpeg"
        : extension === "webp"
          ? "image/webp"
          : "image/png";
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, mime));
    if (!blob || blob.type !== mime) {
      showToast("이 브라우저에서는 이 형식으로 저장할 수 없어요. PNG로 시도해 주세요.");
      return;
    }
    triggerBlobDownload(blob, `qrcode.${extension}`);
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
}

/** 모달의 "다운로드" 버튼 클릭 시: 선택한 확장자로 현재 QR 코드 다운로드 */
async function downloadQrCode() {
  if (!currentQrCode) {
    showAlert("먼저 QR 코드를 생성해주세요.");
    return;
  }

  const extension = document.getElementById("download-ext-select").value;
  const qr = currentQrCode;
  const masked = currentHolePunchedSvg;

  const dims = exportDimensions();
  if (extension !== "svg" && !dims) {
    document.getElementById("export-custom").reportValidity();
    return;
  }

  const button = document.getElementById("btn-download");
  button.disabled = true;
  try {
    // 로고까지 그려지기를 기다린다. 구멍 뚫기는 화면에 적용한 마스크를 그대로 쓴다.
    if (extension === "svg" && !masked) {
      await qr.download({ name: "qrcode", extension });
      return;
    }
    const raw = await qr.getRawData("svg");
    const el = masked?.el ??
      new DOMParser().parseFromString(await raw.text(), "image/svg+xml").documentElement;
    if (extension === "svg") {
      triggerBlobDownload(new Blob([serializeSvg(el)], { type: "image/svg+xml" }), "qrcode.svg");
      return;
    }
    await downloadRaster(el, dims, extension);
  } catch {
    showToast("이미지를 저장하지 못했어요. 크기를 줄여 다시 시도해 주세요.");
  } finally {
    button.disabled = false;
  }
}

/* ==================== 스타일 저장/불러오기 (localStorage) ==================== */

const STYLE_PRESETS_KEY = "qrgen-style-presets";

function getStylePresets() {
  try {
    return JSON.parse(storageGet(STYLE_PRESETS_KEY) || "{}") || {};
  } catch {
    return {};
  }
}

/** @returns {boolean} 저장에 성공했으면 true */
function saveStylePresets(presets) {
  return saveWithLogos(STYLE_PRESETS_KEY, (pack) =>
    Object.fromEntries(Object.entries(presets).map(([name, settings]) => [name, pack(settings)])),
  );
}

/* ---------- 로고 저장 ---------- */
/*
 * 로고 이미지는 용량이 커서 기록·스타일마다 넣으면 저장 공간이 금방 찬다.
 * 그래서 줄인 로고를 LOGO_STORE_KEY에 한 번만 저장하고, 기록·스타일의
 * settings.image에는 "qrgen-logo:<id>"만 남긴다. 아무도 안 쓰는 로고는 지운다.
 */
const LOGO_STORE_KEY = "qrgen-logos";
const LOGO_REF_PREFIX = "qrgen-logo:";
const LOGO_COMPACT_SIZE = 512; // px
const LOGO_KEEP_ORIGINAL_LENGTH = 40000; // 이보다 작은 로고는 줄이지 않는다

function getLogoStore() {
  try {
    return JSON.parse(storageGet(LOGO_STORE_KEY) || "{}");
  } catch {
    return {};
  }
}

function hashString(str) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  return `${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}${str.length.toString(36)}`;
}

/** settings의 로고를 store에 넣고, 참조만 남긴 settings를 돌려준다. */
function packLogo(settings, store) {
  if (!settings?.image?.startsWith("data:")) return settings;
  const image =
    settings.image === logoDataUrl && logoCompactDataUrl ? logoCompactDataUrl : settings.image;
  const id = hashString(image);
  store[id] = image;
  return { ...settings, image: LOGO_REF_PREFIX + id };
}

/** packLogo의 반대: 참조를 실제 로고 이미지로 되돌린다. */
function unpackLogo(settings) {
  if (!settings?.image?.startsWith(LOGO_REF_PREFIX)) return settings;
  return { ...settings, image: getLogoStore()[settings.image.slice(LOGO_REF_PREFIX.length)] };
}

/**
 * 로고를 따로 떼어 저장하면서 key에 값을 저장한다. 실패하면 이전 값을 그대로 둔다.
 * @param {(pack: (settings: object) => object) => any} buildValue
 * @returns {boolean} 브라우저에 저장했으면 true
 */
function saveWithLogos(key, buildValue) {
  const store = getLogoStore();
  const logoCount = Object.keys(store).length;
  const json = JSON.stringify(buildValue((settings) => packLogo(settings, store)));
  const hasNewLogo = Object.keys(store).length !== logoCount;
  const previous = storageGet(key);

  let ok = !hasNewLogo || storageSet(LOGO_STORE_KEY, JSON.stringify(store));
  if (ok || lastStorageError === "blocked") {
    ok = storageSet(key, json);
  } else if (storageSet(key, json)) {
    // 로고를 기록마다 넣던 예전 데이터로 가득 찬 경우: 기록부터 줄이면 자리가 생긴다
    ok = storageSet(LOGO_STORE_KEY, JSON.stringify(store));
    if (!ok) storageSet(key, previous ?? "null");
    if (!ok) lastStorageError = "full";
  }

  const error = lastStorageError;
  removeUnusedLogos();
  lastStorageError = error;
  return ok;
}

function removeUnusedLogos() {
  const store = getLogoStore();
  const used = new Set(
    [...getHistory().map((entry) => entry.settings), ...Object.values(getStylePresets())]
      .map((settings) => settings?.image)
      .filter((image) => image?.startsWith(LOGO_REF_PREFIX))
      .map((image) => image.slice(LOGO_REF_PREFIX.length)),
  );
  const unused = Object.keys(store).filter((id) => !used.has(id));
  if (!unused.length) return;
  unused.forEach((id) => delete store[id]);
  storageSet(LOGO_STORE_KEY, JSON.stringify(store));
}

/** 저장용으로 로고를 줄인다. 줄일 수 없으면 원본을 그대로 돌려준다. */
async function compactLogo(dataUrl) {
  if (dataUrl.length <= LOGO_KEEP_ORIGINAL_LENGTH) return dataUrl;
  try {
    const img = await loadImageFromUrl(dataUrl);
    const longSide = Math.max(img.naturalWidth, img.naturalHeight);
    if (!longSide) return dataUrl;
    const scale = Math.min(1, LOGO_COMPACT_SIZE / longSide);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    // webp를 못 만드는 브라우저(Safari)는 toDataURL이 png를 돌려주므로 셋 중 가장 작은 걸 고른다
    const candidates = [dataUrl, canvas.toDataURL("image/webp", 0.85), canvas.toDataURL("image/png")];
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let opaque = true;
    for (let i = 3; i < data.length && opaque; i += 4) opaque = data[i] === 255;
    if (opaque) candidates.push(canvas.toDataURL("image/jpeg", 0.85));
    return candidates.reduce((a, b) => (b.length < a.length ? b : a));
  } catch {
    return dataUrl;
  }
}

/** 업로드한 로고를 바꾸고 썸네일을 맞춘다. dataUrl이 null이면 제거한다. */
function setUploadedLogo(dataUrl, compactDataUrl = null) {
  logoDataUrl = dataUrl;
  logoCompactDataUrl = compactDataUrl;
  if (dataUrl) document.getElementById("logo-file-thumb").src = dataUrl;
  document.getElementById("logo-file-preview").style.display = dataUrl ? "flex" : "none";
}

function refreshPresetSelect() {
  const presets = getStylePresets();
  const select = document.getElementById("preset-select");
  const names = Object.keys(presets);

  select.innerHTML = "";

  if (names.length === 0) {
    select.innerHTML = '<option value="">저장된 스타일 없음</option>';
    return;
  }

  names.forEach((name) => {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = name;
    select.appendChild(option);
  });
}

function saveCurrentStylePreset() {
  const nameInput = document.getElementById("preset-name-input");
  const name = nameInput.value.trim();

  if (!name) {
    showAlert("저장할 스타일 이름을 입력해주세요.");
    return;
  }

  const presets = getStylePresets();
  presets[name] = collectSettingsFromForm();
  const saved = saveStylePresets(presets);
  if (!saved && lastStorageError === "full") {
    showAlert(getStorageErrorMessage(), "스타일을 저장하지 못했어요");
    return;
  }
  refreshPresetSelect();
  document.getElementById("preset-select").value = name;
  nameInput.value = "";
  if (!saved) {
    showAlert(getStorageErrorMessage(), "스타일을 계속 보관할 수 없어요");
    return;
  }
  showToast(`"${name}" 스타일을 저장했어요.`);
}

function loadSelectedStylePreset() {
  const name = document.getElementById("preset-select").value;

  if (!name) {
    showAlert("불러올 스타일을 선택해주세요.");
    return;
  }

  const presets = getStylePresets();
  const preset = presets[name];
  if (!preset) return;

  applySettingsToForm(unpackLogo(preset));
  scheduleAutoPreview();
}

async function deleteSelectedStylePreset() {
  const name = document.getElementById("preset-select").value;

  if (!name) {
    showAlert("삭제할 스타일을 선택해주세요.");
    return;
  }

  const ok = await showConfirm(`"${name}" 스타일을 삭제할까요?`, {
    title: "스타일 삭제",
    confirmText: "삭제",
    danger: true,
  });
  if (!ok) return;

  const presets = getStylePresets();
  delete presets[name];
  saveStylePresets(presets);
  refreshPresetSelect();
}

/* ==================== 히스토리 (localStorage) ==================== */

const HISTORY_KEY = "qrgen-history";
const HISTORY_ENABLED_KEY = "qrgen-history-enabled";
const HISTORY_PRIVACY_KEY = "qrgen-history-privacy";
const HISTORY_MAX_KEY = "qrgen-history-max";
const HISTORY_MAX_DEFAULT = 50;
const HISTORY_PAGE_SIZE_KEY = "qrgen-history-page-size";
const HISTORY_PAGE_SIZE_DEFAULT = 5;
const LAST_QR_TYPE_KEY = "qrgen-last-type";
const THEME_KEY = "qrgen-theme";

/* ==================== 테마 ==================== */

function initTheme() {
  updateThemeBtn(
    document.documentElement.getAttribute("data-theme") || "light",
  );

  // 시스템 설정 변경 시 명시적 override 없으면 자동 반영
  window
    .matchMedia("(prefers-color-scheme: dark)")
    .addEventListener("change", (e) => {
      if (!storageGet(THEME_KEY)) {
        applyTheme(e.matches ? "dark" : "light", false);
      }
    });
}

function applyTheme(theme, save = true) {
  document.documentElement.setAttribute("data-theme", theme);
  if (typeof Coloris !== "undefined") Coloris({ themeMode: theme });
  if (save) {
    storageSet(THEME_KEY, theme);
  }
  updateThemeBtn(theme);
}

function updateThemeBtn(theme) {
  const btn = document.getElementById("theme-toggle");
  if (!btn) return;
  const SUN =
    '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
  const MOON =
    '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/></svg>';
  const label = theme === "dark" ? "라이트 모드로 전환" : "다크 모드로 전환";
  btn.innerHTML = theme === "dark" ? SUN : MOON;
  btn.title = label;
  btn.setAttribute("aria-label", label);
}

function toggleTheme() {
  const current =
    document.documentElement.getAttribute("data-theme") || "light";
  applyTheme(current === "dark" ? "light" : "dark");
}

function getHistoryMaxItems() {
  const v = parseInt(storageGet(HISTORY_MAX_KEY), 10);
  return isNaN(v) || v < 1 ? HISTORY_MAX_DEFAULT : v;
}

function setHistoryMaxItems(value) {
  storageSet(HISTORY_MAX_KEY, String(value));
}

function getHistoryPageSize() {
  const v = parseInt(storageGet(HISTORY_PAGE_SIZE_KEY), 10);
  return isNaN(v) || v < 1 ? HISTORY_PAGE_SIZE_DEFAULT : v;
}

function setHistoryPageSize(value) {
  storageSet(HISTORY_PAGE_SIZE_KEY, String(value));
}

function getHistoryEnabled() {
  const v = storageGet(HISTORY_ENABLED_KEY);
  return v === null ? true : v === "true"; // 기본값: 사용
}

function setHistoryEnabled(value) {
  storageSet(HISTORY_ENABLED_KEY, String(value));
}

function getPrivacySettings() {
  try {
    return JSON.parse(storageGet(HISTORY_PRIVACY_KEY) || "{}");
  } catch {
    return {};
  }
}

function setPrivacySettings(settings) {
  storageSet(HISTORY_PRIVACY_KEY, JSON.stringify(settings));
}

function getHistory() {
  try {
    return JSON.parse(storageGet(HISTORY_KEY) || "[]") || [];
  } catch {
    return [];
  }
}

/** @returns {boolean} 저장에 성공했으면 true */
function saveHistory(list) {
  const max = getHistoryMaxItems();
  let trimmed = [...list];

  if (trimmed.length > max) {
    const excess = trimmed.length - max;
    let removed = 0;
    for (let i = 0; i < trimmed.length && removed < excess; ) {
      if (!trimmed[i].favorite) {
        trimmed.splice(i, 1);
        removed++;
      } else {
        i++;
      }
    }
    while (trimmed.length > max) {
      trimmed.shift();
    }
  }

  return saveWithLogos(HISTORY_KEY, (pack) =>
    trimmed.map((entry) => ({ ...entry, settings: pack(entry.settings) })),
  );
}

/**
 * 해당 종류의 입력값 중, 설정에서 기록이 허용되지 않은 민감 정보가 하나라도
 * 있으면 true. true인 경우 QR 데이터 자체(및 썸네일)는 히스토리에 저장하지 않는다.
 * (QR 이미지를 저장하면 스캔으로 민감정보가 그대로 노출되기 때문)
 */
function typeHasDisallowedSensitiveField(type) {
  const defs = TYPE_FIELD_DEFS[type] || [];
  const privacy = getPrivacySettings();
  return defs.some((def) => def.sensitive && !privacy[def.id]);
}

function buildHistoryFieldsSnapshot(type) {
  const defs = TYPE_FIELD_DEFS[type] || [];
  const privacy = getPrivacySettings();

  return defs.map((def) => {
    const el = document.getElementById(def.id);
    if (!el) return { label: def.label, value: null, redacted: true };

    if (def.sensitive && !privacy[def.id]) {
      return { label: def.label, value: null, redacted: true };
    }

    const value = def.isCheckbox ? (el.checked ? "예" : "아니오") : el.value;
    return { label: def.label, value, redacted: false };
  });
}

/*
 * 지금 편집 중인 QR이 어느 기록인지 기억해 둔다. 입력하는 동안에는 같은 기록을
 * 갱신하고, 다운로드·복사·전체화면으로 한 번 쓴(finished) 뒤에 내용이 바뀌면
 * 새 기록을 만든다. 디자인만 바뀌면 언제나 기존 기록을 갱신한다.
 */
let historySession = { entryId: null, type: null, data: null, finished: false };
let historyFailureNotified = false;

function recordHistoryEntry(type, data, settings, { finished = false } = {}) {
  if (!getHistoryEnabled()) return;

  const history = getHistory();
  const previous =
    historySession.type === type
      ? history.find((entry) => entry.id === historySession.entryId)
      : undefined;
  const sameContent = Boolean(previous) && historySession.data === data;
  const sameDesign =
    sameContent &&
    JSON.stringify(previous.settings) === JSON.stringify(packLogo(settings, {}));

  if (sameDesign) {
    historySession.finished ||= finished;
    return;
  }

  // 즐겨찾기한 기록은 일부러 남겨 둔 것이므로 덮어쓰지 않는다
  const canUpdate =
    Boolean(previous) && !previous.favorite && (sameContent || !historySession.finished);
  const entry = {
    id: canUpdate ? previous.id : Date.now(),
    type,
    createdAt: new Date().toISOString(),
    fields: buildHistoryFieldsSnapshot(type),
    data: typeHasDisallowedSensitiveField(type) ? null : data,
    settings,
    favorite: false,
  };

  const next = canUpdate ? history.filter((item) => item.id !== previous.id) : history;
  if (!saveHistory([...next, entry]) && lastStorageError === "full") {
    // 기록은 못 남겨도 QR은 계속 만들 수 있으므로 한 번만 알려준다
    if (!historyFailureNotified) {
      historyFailureNotified = true;
      showToast("저장 공간이 부족해서 기록을 남기지 못했어요. 오래된 기록을 지워 주세요.");
    }
    return;
  }
  historyFailureNotified = false;
  historySession = {
    entryId: entry.id,
    type,
    data,
    finished: finished || (canUpdate && sameContent && historySession.finished),
  };
  renderHistoryList();
}

function formatHistoryDate(iso) {
  const d = new Date(iso);
  return `${d.getFullYear()}.${pad2(d.getMonth() + 1)}.${pad2(d.getDate())} ${pad2(
    d.getHours(),
  )}:${pad2(d.getMinutes())}`;
}

function deleteHistoryEntry(id) {
  const history = getHistory().filter((entry) => entry.id !== id);
  saveHistory(history);
  renderHistoryList();
}

function toggleFavorite(id) {
  const history = getHistory();
  const entry = history.find((item) => item.id === id);
  if (!entry) return;
  entry.favorite = !entry.favorite;
  saveHistory(history);
  renderHistoryList();
}

async function clearHistory() {
  const ok = await showConfirm("만든 QR 기록을 모두 지울까요? 즐겨찾기한 기록도 함께 지워져요.", {
    title: "기록 전체 삭제",
    confirmText: "모두 삭제",
    danger: true,
  });
  if (!ok) return;
  saveHistory([]);
  renderHistoryList();
}

/**
 * 히스토리 항목을 입력 폼에 다시 채워줌.
 * 비공개(redacted) 항목은 빈 값으로 채워 사용자가 재입력할 수 있도록 함.
 */
function loadHistoryEntry(id) {
  const history = getHistory();
  const entry = history.find((item) => item.id === id);
  if (!entry) return;

  document.getElementById("qr-type-select").value = entry.type;
  syncTypeFields();
  storageSet(LAST_QR_TYPE_KEY, entry.type);

  const defs = TYPE_FIELD_DEFS[entry.type] || [];
  defs.forEach((def, index) => {
    const snapshot = entry.fields[index];
    const el = document.getElementById(def.id);
    if (!el || !snapshot) return;

    if (snapshot.redacted) {
      if (def.isCheckbox) el.checked = false;
      else el.value = "";
      return;
    }

    if (def.isCheckbox) {
      el.checked = snapshot.value === "예";
    } else {
      el.value = snapshot.value ?? "";
    }
  });

  applySettingsToForm(unpackLogo(entry.settings));

  // 불러온 기록에서 디자인만 바꾸면 그 기록을 갱신하고, 내용을 바꾸면 새로 기록한다
  historySession = {
    entryId: entry.id,
    type: entry.type,
    data: buildDataString(entry.type, { silent: true }),
    finished: true,
  };

  suppressHistoryRecord = true;
  clearTimeout(autoHistoryTimer);
  scheduleAutoPreview();
  setTimeout(() => {
    suppressHistoryRecord = false;
  }, 2500);

  const hasRedacted = entry.fields.some((field) => field.redacted);
  if (hasRedacted) {
    showAlert(
      "개인정보 보호 설정 때문에 기록되지 않은 항목은 비워져 있어요. 직접 입력해 주세요.",
    );
  }
}

function renderHistoryList() {
  const container = document.getElementById("history-list");
  const paginationEl = document.getElementById("history-pagination");
  const countLabel = document.getElementById("history-count-label");
  const allHistory = getHistory();

  if (countLabel) countLabel.textContent = `총 ${allHistory.length}개`;

  const reversed = allHistory.slice().reverse();
  const favorites = reversed.filter((e) => e.favorite);
  const nonFavorites = reversed.filter((e) => !e.favorite);
  const sorted = [...favorites, ...nonFavorites];

  container.innerHTML = "";

  if (sorted.length === 0) {
    container.innerHTML =
      '<p class="history-empty">아직 만든 QR이 없어요.</p>';
    if (paginationEl) paginationEl.innerHTML = "";
    return;
  }

  const pageSize = getHistoryPageSize();
  const totalPages = Math.max(1, Math.ceil(sorted.length / pageSize));

  if (historyCurrentPage > totalPages) historyCurrentPage = totalPages;
  if (historyCurrentPage < 1) historyCurrentPage = 1;

  const startIdx = (historyCurrentPage - 1) * pageSize;
  const pageItems = sorted.slice(startIdx, startIdx + pageSize);

  pageItems.forEach((entry) => {
    const item = document.createElement("div");
    item.className = "history-item" + (entry.favorite ? " is-favorite" : "");

    const thumb = document.createElement("div");
    thumb.className = "history-thumb";

    if (entry.data) {
      try {
        const thumbQr = generate(entry.data, {
          ...entry.settings,
          // 45px로 만들면 내용이 많은 QR은 점이 1px보다 작아져서, 크게 만들고 CSS로 줄인다
          width: 180,
          height: 180,
          margin: 0,
          image: undefined,
        });
        const tempDiv = document.createElement("div");
        thumbQr.append(tempDiv);
        const canvasEl = tempDiv.querySelector("canvas");
        const canvasCtx = canvasEl.getContext("2d");
        if (canvasEl) {
          const svgStr = new XMLSerializer().serializeToString(canvasEl); // svg 로드
          const b64 = btoa(unescape(encodeURIComponent(svgStr)));
          const img = new Image();
          img.src = `data:image/svg+xml;base64,${b64}`;
          img.onload = function () {
            // drawImage(이미지객체, x좌표, y좌표, 가로크기, 세로크기)
            canvasCtx.drawImage(img, 0, 0, canvasEl.width, canvasEl.height);
            // console.log(thumb);
          };
          thumb.appendChild(tempDiv);
        }
      } catch (e) {
        // 오류 예외 처리
        console.error(e);
        thumb.classList.add("history-thumb-locked");
        thumb.textContent = "?";
      }
    } else {
      // 민감 정보 포함 시 랜더링 x
      thumb.classList.add("history-thumb-locked");
      thumb.textContent = "🔒";
    }

    const info = document.createElement("div");
    info.className = "history-info";

    const titleRow = document.createElement("div");
    titleRow.className = "history-title-row";

    const title = document.createElement("strong");
    title.textContent = QR_TYPE_LABELS[entry.type] || entry.type;

    const date = document.createElement("span");
    date.className = "history-date";
    date.textContent = formatHistoryDate(entry.createdAt);

    titleRow.appendChild(title);
    titleRow.appendChild(date);

    const fieldList = document.createElement("ul");
    entry.fields.forEach((field) => {
      const li = document.createElement("li");
      li.textContent = `${field.label}: ${field.redacted ? "비공개" : field.value || "-"}`;
      fieldList.appendChild(li);
    });

    const actions = document.createElement("div");
    actions.className = "history-actions";

    const favBtn = document.createElement("button");
    favBtn.type = "button";
    favBtn.className = "history-fav-btn" + (entry.favorite ? " favorited" : "");
    favBtn.title = entry.favorite ? "즐겨찾기 해제" : "즐겨찾기";
    favBtn.textContent = "★";
    favBtn.addEventListener("click", () => toggleFavorite(entry.id));

    const loadBtn = document.createElement("button");
    loadBtn.type = "button";
    loadBtn.textContent = "불러오기";
    loadBtn.addEventListener("click", () => loadHistoryEntry(entry.id));

    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.textContent = "삭제";
    deleteBtn.addEventListener("click", () => deleteHistoryEntry(entry.id));

    actions.appendChild(favBtn);
    actions.appendChild(loadBtn);
    actions.appendChild(deleteBtn);

    info.appendChild(titleRow);
    info.appendChild(fieldList);
    info.appendChild(actions);

    item.appendChild(thumb);
    item.appendChild(info);
    container.appendChild(item);
  });

  // 페이지네이션 컨트롤 렌더링
  if (!paginationEl) return;
  paginationEl.innerHTML = "";

  const row = document.createElement("div");
  row.className = "history-pagination-row";

  const prevBtn = document.createElement("button");
  prevBtn.type = "button";
  prevBtn.className = "history-page-btn";
  prevBtn.textContent = "‹";
  prevBtn.setAttribute("aria-label", "이전 페이지");
  prevBtn.disabled = historyCurrentPage <= 1;
  prevBtn.addEventListener("click", () => {
    historyCurrentPage--;
    renderHistoryList();
  });

  const pageInfo = document.createElement("span");
  pageInfo.className = "history-page-info";
  pageInfo.textContent = `${historyCurrentPage} / ${totalPages}`;

  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "history-page-btn";
  nextBtn.textContent = "›";
  nextBtn.setAttribute("aria-label", "다음 페이지");
  nextBtn.disabled = historyCurrentPage >= totalPages;
  nextBtn.addEventListener("click", () => {
    historyCurrentPage++;
    renderHistoryList();
  });

  const pageSizeInput = document.createElement("input");
  pageSizeInput.type = "number";
  pageSizeInput.setAttribute("aria-label", "페이지당 기록 개수");
  pageSizeInput.className = "history-page-size-input";
  pageSizeInput.value = pageSize;
  pageSizeInput.min = 1;
  pageSizeInput.max = 100;
  pageSizeInput.addEventListener("change", (e) => {
    const v = parseInt(e.target.value, 10);
    if (!isNaN(v) && v >= 1) {
      setHistoryPageSize(v);
      historyCurrentPage = 1;
      renderHistoryList();
    }
  });

  const pageSizeLabel = document.createElement("span");
  pageSizeLabel.className = "history-page-size-label";
  pageSizeLabel.textContent = "개 씩 표시";

  row.appendChild(prevBtn);
  row.appendChild(pageInfo);
  row.appendChild(nextBtn);
  row.appendChild(document.createElement("br"));
  row.appendChild(pageSizeInput);
  row.appendChild(pageSizeLabel);
  paginationEl.appendChild(row);
}

/* ==================== 디자인 초기값 리셋 버튼 ==================== */

const DESIGN_DEFAULTS = {
  "shape-select": "square",
  "width-input": "300",
  "height-input": "300",
  "margin-input": "", // 비어 있으면 4칸으로 자동 계산
  "error-corr-select": "Q",
  "logo-url-input": "",
  "image-size-input": "0.4",
  "image-margin-input": "0",
  "dots-transparent-toggle": false,
  "dots-color-input": "#000000",
  "dots-type-select": "square",
  "dots-gradient-toggle": false,
  "dots-gradient-type-select": "linear",
  "dots-gradient-rotation-input": "0",
  "dots-gradient-color1-input": "#000000",
  "dots-gradient-color2-input": "#2563eb",
  "bg-transparent-toggle": false,
  "bg-color-input": "#ffffff",
  "bg-gradient-toggle": false,
  "bg-gradient-type-select": "linear",
  "bg-gradient-rotation-input": "0",
  "bg-gradient-color1-input": "#ffffff",
  "bg-gradient-color2-input": "#dbeafe",
  "corners-square-color-mode-select": "follow-dots",
  "corners-square-color-input": "#000000",
  "corners-square-type-select": "",
  "corners-square-gradient-toggle": false,
  "corners-square-gradient-type-select": "linear",
  "corners-square-gradient-rotation-input": "0",
  "corners-square-gradient-color1-input": "#000000",
  "corners-square-gradient-color2-input": "#2563eb",
  "corners-dot-color-mode-select": "follow-dots",
  "corners-dot-color-input": "#000000",
  "corners-dot-type-select": "",
  "corners-dot-gradient-toggle": false,
  "corners-dot-gradient-type-select": "linear",
  "corners-dot-gradient-rotation-input": "0",
  "corners-dot-gradient-color1-input": "#000000",
  "corners-dot-gradient-color2-input": "#2563eb",
};

function initDesignResetButtons() {
  Object.entries(DESIGN_DEFAULTS).forEach(([id, defaultValue]) => {
    const el = document.getElementById(id);
    if (!el) return;

    const label = el.closest("label");
    if (!label) return;

    const isCheckbox = typeof defaultValue === "boolean";

    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "input-reset-btn";
    resetBtn.title = "초기값으로 되돌리기";
    resetBtn.textContent = "↺";
    resetBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (isCheckbox) {
        el.checked = defaultValue;
        el.dispatchEvent(new Event("change", { bubbles: true }));
      } else {
        el.value = defaultValue;
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
      scheduleAutoPreview();
    });

    if (isCheckbox) {
      label.appendChild(resetBtn);
    } else {
      let textNode = null;
      for (const node of label.childNodes) {
        if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) {
          textNode = node;
          break;
        }
      }
      if (textNode) {
        const headerSpan = document.createElement("span");
        headerSpan.className = "label-header";
        headerSpan.textContent = textNode.textContent.trim();
        headerSpan.appendChild(resetBtn);
        label.replaceChild(headerSpan, textNode);
      }
    }
  });
}

/* ==================== 아코디언 (접기/펼치기) ==================== */

/**
 * .accordion-header 클릭 시 형제 .accordion-body를 부드럽게 펼치거나 접음.
 * height: 0 <-> height: scrollHeight px로 전환한 뒤, 펼친 상태에서는
 * height를 "auto"로 되돌려 내부 콘텐츠(중첩 아코디언 등)가 늘어나도
 * 잘리지 않도록 한다.
 */
function toggleAccordion(header) {
  const accordion = header.closest(".accordion");
  const body = accordion.querySelector(":scope > .accordion-body");
  const isOpen = accordion.classList.contains("open");

  // 같은 그룹(.accordion-group) 안에서는 한 번에 하나만 펼쳐지도록,
  // 새로 열기 전에 이미 열려있는 다른 아코디언들을 먼저 닫음.
  if (!isOpen) {
    const group = accordion.closest(".accordion-group");
    if (group) {
      group.querySelectorAll(".accordion.open").forEach((otherAccordion) => {
        if (otherAccordion !== accordion) {
          const otherBody = otherAccordion.querySelector(
            ":scope > .accordion-body",
          );
          closeAccordion(otherAccordion, otherBody);
        }
      });
    }
  }

  if (isOpen) {
    closeAccordion(accordion, body);
  } else {
    openAccordion(accordion, body);
  }
}

function openAccordion(accordion, body) {
  accordion.classList.add("open");

  const targetHeight = body.scrollHeight;
  body.style.height = "0px";

  requestAnimationFrame(() => {
    body.style.height = `${targetHeight}px`;
  });

  body.addEventListener("transitionend", function handler(event) {
    if (event.propertyName === "height") {
      if (accordion.classList.contains("open")) {
        body.style.height = "auto";
      }
      body.removeEventListener("transitionend", handler);
    }
  });
}

function closeAccordion(accordion, body) {
  const currentHeight = body.scrollHeight;
  body.style.height = `${currentHeight}px`;
  accordion.classList.remove("open");

  requestAnimationFrame(() => {
    body.style.height = "0px";
  });
}

function initAccordions() {
  document.querySelectorAll(".accordion-header").forEach((header) => {
    header.addEventListener("click", () => toggleAccordion(header));
  });
}

/* ==================== 브라우저 안내 ==================== */

const BROWSER_NOTICE_DISMISSED_KEY = "qrgen-browser-notice-dismissed";

/** 메신저·SNS 앱 안에서 열린 브라우저면 앱 이름을, 아니면 null을 돌려준다. */
function detectInAppBrowser(ua) {
  const apps = [
    [/KAKAOTALK/i, "카카오톡"],
    [/NAVER\(inapp/i, "네이버 앱"],
    [/DaumApps/i, "다음 앱"],
    [/Instagram/i, "인스타그램"],
    [/FBAN|FBAV/, "페이스북"],
    [/\bLine\//, "라인"],
  ];
  return apps.find(([pattern]) => pattern.test(ua))?.[1] ?? null;
}

/** 이 사이트에 꼭 필요한데 브라우저에 없는 기능이 있는지 확인한다. */
function lacksRequiredFeatures() {
  return !(
    typeof TextEncoder !== "undefined" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function" &&
    typeof HTMLCanvasElement.prototype.toBlob === "function" &&
    "download" in HTMLAnchorElement.prototype
  );
}

/** 외부 브라우저로 여는 링크. 만들 수 없는 환경이면 null. */
function getExternalBrowserUrl(ua) {
  const currentUrl = window.location.href;
  if (/KAKAOTALK/i.test(ua)) {
    return `kakaotalk://web/openExternal?url=${encodeURIComponent(currentUrl)}`;
  }
  if (/Android/.test(ua)) {
    const scheme = window.location.protocol.replace(":", "");
    return `intent://${currentUrl.replace(/^https?:\/\//, "")}#Intent;scheme=${scheme};end`;
  }
  return null;
}

/** 브라우저 이름이 아니라, 실제로 문제가 될 수 있는 환경일 때만 안내한다. */
function initBrowserNotice() {
  const ua = navigator.userAgent;
  const appName = detectInAppBrowser(ua);
  if (!appName && !lacksRequiredFeatures()) return;
  if (storageGet(BROWSER_NOTICE_DISMISSED_KEY) === "true") return;

  const openLink = document.getElementById("browser-warning-open-link");
  const externalUrl = appName ? getExternalBrowserUrl(ua) : null;
  if (externalUrl) openLink.href = externalUrl;
  else openLink.hidden = true;

  document.getElementById("browser-warning-title").textContent = appName
    ? `${appName} 안에서 열려 있어요.`
    : "이 브라우저에는 필요한 기능이 없어요.";
  document.getElementById("browser-warning-text").textContent = !appName
    ? "다운로드가 안 될 수 있으니 브라우저를 최신 버전으로 업데이트해 주세요."
    : externalUrl
      ? "다운로드나 복사가 안 되면 다른 브라우저로 열어 주세요."
      : "다운로드나 복사가 안 되면 앱 메뉴에서 Safari 같은 외부 브라우저로 열어 주세요.";

  const warningEl = document.getElementById("browser-warning");
  warningEl.style.display = "";
  updatePreviewSize();

  document
    .getElementById("browser-warning-close")
    .addEventListener("click", () => {
      if (document.getElementById("browser-warning-noshow").checked) {
        storageSet(BROWSER_NOTICE_DISMISSED_KEY, "true");
      }
      warningEl.style.display = "none";
      updatePreviewSize();
    });
}

// DOM 로드 후 이벤트 연결
document.addEventListener("DOMContentLoaded", () => {
  previewPlaceholder = document.querySelector("#qr-preview .qr-placeholder");
  initTheme();
  document
    .getElementById("theme-toggle")
    .addEventListener("click", toggleTheme);

  initBrowserNotice();
  initAccordions();
  initDesignResetButtons();

  // 마지막으로 사용한 QR 유형 복원
  const savedType = storageGet(LAST_QR_TYPE_KEY) || "url";
  const typeSelect = document.getElementById("qr-type-select");
  typeSelect.value = savedType;
  syncTypeFields();

  typeSelect.addEventListener("change", (e) => {
    syncTypeFields();
    storageSet(LAST_QR_TYPE_KEY, e.target.value);
    updatePreviewSize();
  });

  // 미리보기 보기 모드(너비/높이 기준) 복원 + 초기 크기 계산
  initPreviewViewMode();
  initPreviewBgSettings();

  document
    .getElementById("btn-export")
    .addEventListener("click", openExportModal);
  document
    .getElementById("btn-download")
    .addEventListener("click", downloadQrCode);
  document
    .getElementById("modal-close-btn")
    .addEventListener("click", closeExportModal);
  document
    .getElementById("download-ext-select")
    .addEventListener("change", updateExportTransparentNote);

  // 모달 바깥(배경) 클릭 시 닫기
  document.getElementById("export-modal").addEventListener("click", (event) => {
    if (event.target.id === "export-modal") {
      closeExportModal();
    }
  });

  // 패치노트 모달
  document
    .getElementById("btn-patch-notes")
    .addEventListener("click", openPatchNotesModal);
  document
    .getElementById("patch-notes-close-btn")
    .addEventListener("click", closePatchNotesModal);
  document
    .getElementById("patch-notes-modal")
    .addEventListener("click", (event) => {
      if (event.target.id === "patch-notes-modal") {
        closePatchNotesModal();
      }
    });

  // 그라데이션 체크박스 4개: 체크 안 되어 있으면 관련 입력 숨김
  ["dots", "bg", "corners-square", "corners-dot"].forEach((prefix) => {
    const toggle = document.getElementById(`${prefix}-gradient-toggle`);
    const fields = document.getElementById(`${prefix}-gradient-fields`);

    const syncVisibility = () => {
      fields.style.display = toggle.checked ? "" : "none";
    };

    toggle.addEventListener("change", syncVisibility);
    syncVisibility(); // 초기 상태 반영
  });

  // 투명 체크박스(도트/배경): 켜지면 색상·그라데이션 입력 숨김.
  ["bg", "dots"].forEach((prefix) => {
    document
      .getElementById(`${prefix}-transparent-toggle`)
      .addEventListener("change", () => syncTransparentVisibility(prefix));
    syncTransparentVisibility(prefix); // 초기 상태 반영
  });

  // 모서리 사각형/도트 색상 선택(따라가기/직접 지정): 직접 지정일 때만 입력 표시
  ["corners-square", "corners-dot"].forEach((prefix) => {
    document
      .getElementById(`${prefix}-color-mode-select`)
      .addEventListener("change", () => syncColorModeVisibility(prefix));
    syncColorModeVisibility(prefix); // 초기 상태 반영
  });

  // 스타일 저장/불러오기
  refreshPresetSelect();
  document
    .getElementById("btn-save-preset")
    .addEventListener("click", saveCurrentStylePreset);
  document
    .getElementById("btn-load-preset")
    .addEventListener("click", loadSelectedStylePreset);
  document
    .getElementById("btn-delete-preset")
    .addEventListener("click", deleteSelectedStylePreset);

  // 히스토리 사용 여부 토글
  const historyToggle = document.getElementById("history-enabled-toggle");
  historyToggle.checked = getHistoryEnabled();
  historyToggle.addEventListener("change", (event) => {
    setHistoryEnabled(event.target.checked);
  });

  // 히스토리 최대 개수 설정
  const historyMaxInput = document.getElementById("history-max-input");
  historyMaxInput.value = getHistoryMaxItems();
  historyMaxInput.addEventListener("change", (e) => {
    const v = parseInt(e.target.value, 10);
    if (!isNaN(v) && v >= 1) {
      setHistoryMaxItems(v);
      const history = getHistory();
      saveHistory(history);
      renderHistoryList();
    }
  });

  // 개인정보 항목별 기록 허용 토글
  const privacySettings = getPrivacySettings();
  document
    .querySelectorAll("#history-settings input[data-field]")
    .forEach((input) => {
      const fieldId = input.dataset.field;
      input.checked = Boolean(privacySettings[fieldId]);
      input.addEventListener("change", () => {
        const current = getPrivacySettings();
        current[fieldId] = input.checked;
        setPrivacySettings(current);
      });
    });

  // 히스토리 목록 + 전체 삭제
  renderHistoryList();
  document
    .getElementById("btn-clear-history")
    .addEventListener("click", clearHistory);

  // 자동 미리보기: 입력값/디자인 변경 시 디바운스 후 갱신
  ["input", "change"].forEach((eventName) => {
    document.addEventListener(eventName, (e) => {
      const t = e.target;
      if (t.id === "logo-file-input") return;
      if (t.id === "history-max-input") return;
      if (t.name === "preview-view-mode") return;
      if (t.closest(".preview-bg-controls")) return;

      if (t.name === "logo-source") {
        const isUpload = t.value === "upload";
        document.getElementById("logo-url-area").style.display = isUpload
          ? "none"
          : "";
        document.getElementById("logo-upload-area").style.display = isUpload
          ? ""
          : "none";
      }

      if (
        t.closest(".type-fields-section") ||
        t.closest(".panel-design") ||
        t.id === "qr-type-select"
      ) {
        scheduleAutoPreview();
      }
    });
  });

  // 로고 파일 업로드: FileReader로 data URL 변환 후 자동 미리보기
  document.getElementById("logo-file-input").addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) {
      setUploadedLogo(null);
      scheduleAutoPreview();
      return;
    }
    const reader = new FileReader();
    reader.onload = async (ev) => {
      const original = ev.target.result;
      const compact = await compactLogo(original);
      // 줄이는 사이에 다른 파일을 골랐거나 제거했으면 버린다
      if (e.target.files[0] !== file) return;
      setUploadedLogo(original, compact);
      scheduleAutoPreview();
    };
    reader.readAsDataURL(file);
  });

  // 로고 이미지 제거 버튼
  document.getElementById("logo-file-clear").addEventListener("click", () => {
    document.getElementById("logo-file-input").value = "";
    setUploadedLogo(null);
    scheduleAutoPreview();
  });

  // 로고 크기: 범위를 벗어난 값을 입력하면 칸에도 실제로 쓰이는 값을 보여준다
  document.getElementById("image-size-input").addEventListener("change", (e) => {
    e.target.value = clampLogoSize(e.target.value);
  });

  // 새 편집 화면(레일 메뉴, 타일, 견본, 전체화면 등)
  initEditorUi();

  if (typeof QRCodeStyling === "undefined") resetQrPreview(getGenerateErrorMessage());
});

/* ==================== 새 편집 화면 UI (v2 레이아웃) ==================== */
/*
 * 기존 입력칸(select, color input, checkbox 등)은 그대로 두고, 그 위에
 * 타일·견본·탭 같은 "보기 좋은 버튼"을 얹는 방식이다. 버튼을 누르면 기존
 * 입력칸의 값을 바꾸고 change 이벤트를 발생시켜서, 미리보기·히스토리·
 * 스타일 저장 등 기존 로직이 그대로 동작하게 한다.
 */

const EDITOR_TAB_KEY = "qrgen-editor-tab";

const TYPE_FIELD_TITLES = {
  url: "주소 입력",
  wifi: "와이파이 정보",
  text: "텍스트 입력",
  email: "이메일 정보",
  tel: "전화번호",
  sms: "문자 보내기",
  vcard: "연락처 정보",
  event: "일정 정보",
  geo: "위치 (좌표)",
};

const QUICK_PRESETS = {
  basic: { dots: "#000000", bg: "#ffffff", dotsType: "square", corner: "" },
  soft: { dots: "#1e3a8a", bg: "#e8f0fe", dotsType: "rounded", corner: "rounded" },
  dots: { dots: "#2563eb", bg: "#ffffff", dotsType: "dots", corner: "dot" },
  classy: { dots: "#14532d", bg: "#f5f0e6", dotsType: "classy-rounded", corner: "rounded" },
};

// 모서리 모양 타일 → [모서리 사각형 타입, 모서리 도트 타입]
const CORNER_STYLES = {
  "": ["", ""],
  square: ["square", "square"],
  rounded: ["extra-rounded", "dot"],
  dot: ["dot", "dot"],
};

const FORMAT_HINTS = {
  png: "가장 무난해요. 투명 배경도 지원해요.",
  jpeg: "용량이 작아요. 투명은 지원하지 않아요.",
  webp: "용량이 작고 투명도 지원해요.",
  svg: "픽셀 크기 제한 없이 확대할 수 있어요. 인쇄용으로 추천해요.",
};

/** 입력칸 값을 바꾸고, 기존 리스너들이 반응하도록 change 이벤트를 보낸다. */
function setFieldValue(id, value) {
  const el = document.getElementById(id);
  if (!el) return;
  if (el.type === "checkbox") {
    if (el.checked === value) return;
    el.checked = value;
  } else {
    if (el.value === value) return;
    el.value = value;
  }
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

/* ---------- 탭(왼쪽 아이콘 메뉴) ---------- */
function switchEditorTab(tab, { scroll = false } = {}) {
  document.querySelectorAll(".rail-btn").forEach((btn) => {
    const on = btn.dataset.tab === tab;
    setPressed(btn, on);
  });
  document.querySelectorAll("[data-tab-panel]").forEach((panel) => {
    panel.hidden = panel.dataset.tabPanel !== tab;
  });
  try {
    storageSet(EDITOR_TAB_KEY, tab);
  } catch {
    // 저장 못 해도 동작에는 문제 없음
  }
  const panel = document.getElementById("side-panel");
  if (panel) panel.scrollTop = 0;
  if (scroll && isMobileLayout()) {
    panel?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

/* ---------- QR 종류 타일 ---------- */
function syncTypeTiles(type) {
  document.querySelectorAll(".type-tile").forEach((tile) => {
    const on = tile.dataset.type === type;
    setPressed(tile, on);
  });
  const title = document.getElementById("type-fields-title");
  if (title) title.textContent = TYPE_FIELD_TITLES[type] || "내용 입력";
}

/** 선택 표시(is-active)와 스크린리더용 상태(aria-pressed)를 함께 바꾼다. */
function setPressed(btn, on) {
  btn.classList.toggle("is-active", Boolean(on));
  btn.setAttribute("aria-pressed", String(Boolean(on)));
}

/* ---------- 디자인 타일/견본 상태 동기화 ---------- */
function syncDesignUi() {
  const dotsColor = document.getElementById("dots-color-input")?.value.toLowerCase();
  const bgColor = document.getElementById("bg-color-input")?.value.toLowerCase();
  const bgTransparent = document.getElementById("bg-transparent-toggle")?.checked;
  const dotsTransparent = document.getElementById("dots-transparent-toggle")?.checked;
  const dotsGradient = document.getElementById("dots-gradient-toggle")?.checked;
  const bgGradient = document.getElementById("bg-gradient-toggle")?.checked;

  document.querySelectorAll('[data-swatch-target="dots"] .swatch[data-color]').forEach((sw) => {
    setPressed(
      sw,
      !dotsTransparent && !dotsGradient && sw.dataset.color === dotsColor,
    );
  });
  document.querySelectorAll('[data-swatch-target="bg"] .swatch[data-color]').forEach((sw) => {
    const on =
      sw.dataset.color === "transparent"
        ? bgTransparent
        : !bgTransparent && !bgGradient && sw.dataset.color === bgColor;
    setPressed(sw, on);
  });

  document.querySelectorAll('[data-swatch-target="dots"] .swatch[data-color="transparent"]').forEach((sw) => {
    setPressed(sw, dotsTransparent);
  });
  const holeHint = document.getElementById("dots-hole-hint");
  if (holeHint) holeHint.hidden = !dotsTransparent;

  // 단색 / 그라데이션 버튼
  document.querySelectorAll(".mode-toggle[data-mode-for]").forEach((group) => {
    const prefix = group.dataset.modeFor;
    const gradientOn = document.getElementById(`${prefix}-gradient-toggle`)?.checked;
    const transparent = document.getElementById(`${prefix}-transparent-toggle`)?.checked;
    group.hidden = Boolean(transparent);
    group.querySelectorAll("button[data-mode]").forEach((btn) => {
      const on = (btn.dataset.mode === "gradient") === Boolean(gradientOn);
      setPressed(btn, on);
    });
  });

  // QR 전체 모양
  const qrShape = document.getElementById("shape-select")?.value;
  document.querySelectorAll(".shape-tile[data-qr-shape]").forEach((tile) => {
    setPressed(tile, tile.dataset.qrShape === qrShape);
  });

  // 그라데이션 편집기 (종류 버튼, 각도 표시, 미리보기 막대)
  document.querySelectorAll(".seg-buttons[data-seg-target]").forEach((group) => {
    const value = document.getElementById(group.dataset.segTarget)?.value;
    group.querySelectorAll("button[data-value]").forEach((btn) => {
      const on = btn.dataset.value === value;
      setPressed(btn, on);
    });
  });
  ["dots", "bg"].forEach((prefix) => {
    const editor = document.querySelector(`.gradient-editor[data-gradient="${prefix}"]`);
    if (!editor) return;
    const type = document.getElementById(`${prefix}-gradient-type-select`).value;
    const deg = Number(document.getElementById(`${prefix}-gradient-rotation-input`).value) || 0;
    const c1 = document.getElementById(`${prefix}-gradient-color1-input`).value;
    const c2 = document.getElementById(`${prefix}-gradient-color2-input`).value;
    const preview = editor.querySelector(".gradient-preview");
    // qr-code-styling의 회전 0은 왼쪽→오른쪽 = CSS의 90deg
    if (preview) {
      preview.style.background =
        type === "radial"
          ? `radial-gradient(circle, ${c1}, ${c2})`
          : `linear-gradient(${deg + 90}deg, ${c1}, ${c2})`;
    }
    const angleRow = editor.querySelector(".angle-row");
    if (angleRow) {
      angleRow.hidden = type === "radial";
      const out = angleRow.querySelector(".angle-value");
      if (out) out.textContent = `${deg}°`;
    }
  });

  // Coloris 미리보기 칸 색 맞추기 (값을 코드로 바꾼 경우 대비)
  document.querySelectorAll(".clr-field").forEach((wrap) => {
    const input = wrap.querySelector("input");
    if (input) wrap.style.color = input.value;
  });

  const dotsType = document.getElementById("dots-type-select")?.value;
  document.querySelectorAll(".shape-tile[data-dots-type]").forEach((tile) => {
    setPressed(tile, tile.dataset.dotsType === dotsType);
  });

  const cornerSquareType = document.getElementById("corners-square-type-select")?.value;
  const cornerDotType = document.getElementById("corners-dot-type-select")?.value;
  document.querySelectorAll(".shape-tile[data-corner-style]").forEach((tile) => {
    const [sq, dot] = CORNER_STYLES[tile.dataset.cornerStyle] || [];
    setPressed(tile, sq === cornerSquareType && dot === cornerDotType);
  });
}

function applyQuickPreset(key) {
  const p = QUICK_PRESETS[key];
  if (!p) return;
  setFieldValue("dots-transparent-toggle", false);
  setFieldValue("dots-gradient-toggle", false);
  setFieldValue("bg-transparent-toggle", false);
  setFieldValue("bg-gradient-toggle", false);
  setFieldValue("corners-square-color-mode-select", "follow-dots");
  setFieldValue("corners-dot-color-mode-select", "follow-dots");
  setFieldValue("dots-color-input", p.dots);
  setFieldValue("bg-color-input", p.bg);
  setFieldValue("dots-type-select", p.dotsType);
  const [sq, dot] = CORNER_STYLES[p.corner];
  setFieldValue("corners-square-type-select", sq);
  setFieldValue("corners-dot-type-select", dot);
  scheduleAutoPreview();
}

async function resetDesignToDefaults() {
  const ok = await showConfirm("색상, 모양, 고급 설정까지 디자인을 모두 처음 상태로 되돌릴까요?", {
    title: "디자인 초기화",
    confirmText: "초기화",
    danger: true,
  });
  if (!ok) return;
  Object.entries(DESIGN_DEFAULTS).forEach(([id, value]) => setFieldValue(id, value));
  scheduleAutoPreview();
}

/* ---------- 다운로드 형식 버튼 ---------- */
function syncFormatButtons() {
  syncExportSize();
  const ext = document.getElementById("download-ext-select").value;
  document.querySelectorAll(".format-btn").forEach((btn) => {
    const on = btn.dataset.ext === ext;
    setPressed(btn, on);
  });
  const hint = document.getElementById("format-hint");
  if (hint) hint.textContent = FORMAT_HINTS[ext] || "";
  const dl = document.getElementById("btn-download");
  if (dl) dl.textContent = `${ext.toUpperCase()}로 다운로드`;
}

/* ---------- QR 전체화면 ---------- */
function openQrFullscreen() {
  const current = prepareCurrentQr();
  if (!current) return;
  const { type, data, settings } = current;

  const holePunch = {
    dots: settings.dotsOptions?.color === "transparent",
    cornersSquare: settings.cornersSquareOptions?.color === "transparent",
    cornersDot: settings.cornersDotOptions?.color === "transparent",
  };
  // 전체화면은 크게 확대되므로 깨지지 않는 svg로 그린다
  const qr = generate(data, settings, "svg");
  const temp = document.createElement("div");
  qr.append(temp);
  const svgEl = temp.querySelector("svg");
  if (svgEl && (holePunch.dots || holePunch.cornersSquare || holePunch.cornersDot)) {
    applyQrHolePunch(svgEl, holePunch);
  }
  makeQrSvgResponsive(temp);
  const el = temp.firstElementChild;
  if (!el) return;

  setQrAccessibleName(el, type);

  const overlay = document.getElementById("qr-fullscreen");
  const box = document.getElementById("qr-fullscreen-box");
  box.replaceChildren(el);

  // 화면 배경을 QR 배경색과 맞춰서, QR 바깥 여백(quiet zone)이 자연스럽게 생기게 한다
  const bg = settings.backgroundOptions;
  let fsBg = "#ffffff";
  if (bg?.gradient) fsBg = bg.gradient.colorStops?.[0]?.color || "#ffffff";
  else if (bg?.color && bg.color !== "transparent") fsBg = bg.color;
  overlay.style.background = fsBg;
  let isDark = false;
  try {
    isDark = getRelativeLuminance(fsBg) < 0.4;
  } catch {
    isDark = false;
  }
  overlay.classList.toggle("is-dark", isDark);

  overlay.hidden = false;
  document.getElementById("qr-fullscreen-close").focus();
  if (overlay.requestFullscreen) {
    overlay.requestFullscreen().catch(() => {
      // 전체화면 API가 막힌 환경(iOS Safari 등)에서는 화면 위 오버레이로만 보여준다
    });
  }
}

function closeQrFullscreen() {
  const overlay = document.getElementById("qr-fullscreen");
  if (overlay.hidden) return;
  overlay.hidden = true;
  document.getElementById("qr-fullscreen-box").replaceChildren();
  const restoreFocus = () =>
    document.getElementById("btn-fullscreen").focus({ preventScroll: true });
  if (document.fullscreenElement) {
    // 전체화면이 끝나기 전에는 바깥 버튼에 포커스를 줄 수 없다
    document.exitFullscreen().catch(() => {}).then(restoreFocus);
  } else {
    restoreFocus();
  }
}

/* ---------- 초기화 ---------- */
function initEditorUi() {
  // 탭
  document.querySelectorAll(".rail-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchEditorTab(btn.dataset.tab, { scroll: true }));
  });
  let savedTab = "content";
  try {
    savedTab = storageGet(EDITOR_TAB_KEY) || "content";
  } catch {
    savedTab = "content";
  }
  if (!document.querySelector(`[data-tab-panel="${savedTab}"]`)) savedTab = "content";
  switchEditorTab(savedTab);

  // QR 종류 타일
  document.querySelectorAll(".type-tile").forEach((tile) => {
    tile.addEventListener("click", () => {
      setFieldValue("qr-type-select", tile.dataset.type);
      const firstInput = document.querySelector(
        `#type-fields-${tile.dataset.type} input, #type-fields-${tile.dataset.type} textarea`,
      );
      if (firstInput && !isMobileLayout()) {
        firstInput.focus();
      }
    });
  });
  syncTypeTiles(document.getElementById("qr-type-select").value);

  // 색상 견본
  document.querySelectorAll('[data-swatch-target="dots"] .swatch[data-color]').forEach((sw) => {
    sw.addEventListener("click", () => {
      if (sw.dataset.color === "transparent") {
        setFieldValue("dots-transparent-toggle", true);
      } else {
        setFieldValue("dots-transparent-toggle", false);
        setFieldValue("dots-gradient-toggle", false);
        setFieldValue("dots-color-input", sw.dataset.color);
      }
      scheduleAutoPreview();
    });
  });
  document.querySelectorAll('[data-swatch-target="bg"] .swatch[data-color]').forEach((sw) => {
    sw.addEventListener("click", () => {
      if (sw.dataset.color === "transparent") {
        setFieldValue("bg-transparent-toggle", true);
      } else {
        setFieldValue("bg-transparent-toggle", false);
        setFieldValue("bg-gradient-toggle", false);
        setFieldValue("bg-color-input", sw.dataset.color);
      }
      scheduleAutoPreview();
    });
  });
  // "직접 고르기"로 색을 고르면 투명/그라데이션은 끈다
  document.getElementById("dots-color-input").addEventListener("input", () => {
    setFieldValue("dots-transparent-toggle", false);
    setFieldValue("dots-gradient-toggle", false);
  });
  document.getElementById("bg-color-input").addEventListener("input", () => {
    setFieldValue("bg-transparent-toggle", false);
    setFieldValue("bg-gradient-toggle", false);
  });

  // 빠른 스타일
  document.querySelectorAll("[data-quick-preset]").forEach((card) => {
    card.addEventListener("click", () => applyQuickPreset(card.dataset.quickPreset));
  });

  // 점 모양 / 모서리 모양 타일
  document.querySelectorAll(".shape-tile[data-dots-type]").forEach((tile) => {
    tile.addEventListener("click", () => {
      setFieldValue("dots-type-select", tile.dataset.dotsType);
      scheduleAutoPreview();
    });
  });
  document.querySelectorAll(".shape-tile[data-corner-style]").forEach((tile) => {
    tile.addEventListener("click", () => {
      const [sq, dot] = CORNER_STYLES[tile.dataset.cornerStyle] || ["", ""];
      setFieldValue("corners-square-type-select", sq);
      setFieldValue("corners-dot-type-select", dot);
      scheduleAutoPreview();
    });
  });

  // QR 전체 모양 타일
  document.querySelectorAll(".shape-tile[data-qr-shape]").forEach((tile) => {
    tile.addEventListener("click", () => {
      setFieldValue("shape-select", tile.dataset.qrShape);
      scheduleAutoPreview();
    });
  });

  // 그라데이션 종류 버튼
  document.querySelectorAll(".seg-buttons[data-seg-target]").forEach((group) => {
    group.querySelectorAll("button[data-value]").forEach((btn) => {
      btn.addEventListener("click", () => {
        setFieldValue(group.dataset.segTarget, btn.dataset.value);
        scheduleAutoPreview();
      });
    });
  });

  // 단색 / 그라데이션 전환
  document.querySelectorAll(".mode-toggle[data-mode-for]").forEach((group) => {
    const prefix = group.dataset.modeFor;
    group.querySelectorAll("button[data-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const toGradient = btn.dataset.mode === "gradient";
        const toggle = document.getElementById(`${prefix}-gradient-toggle`);
        if (toggle.checked === toGradient) return;
        if (toGradient) {
          // 시작 색을 지금 단색으로 맞춰서 자연스럽게 이어지게 한다
          const solid = document.getElementById(`${prefix}-color-input`).value;
          setFieldValue(`${prefix}-gradient-color1-input`, solid);
        }
        setFieldValue(`${prefix}-gradient-toggle`, toGradient);
        scheduleAutoPreview();
      });
    });
  });

  // 복사 버튼
  document.getElementById("btn-copy").addEventListener("click", copyQrToClipboard);

  initColorPickers();

  // 고급 설정 펼치기
  const advToggle = document.getElementById("adv-toggle");
  const advBody = document.getElementById("adv-body");
  advToggle.addEventListener("click", () => {
    const open = advToggle.getAttribute("aria-expanded") !== "true";
    advToggle.setAttribute("aria-expanded", String(open));
    advBody.hidden = !open;
  });

  // 디자인 초기화
  document.getElementById("btn-reset-design").addEventListener("click", resetDesignToDefaults);

  document.getElementById("export-size").addEventListener("change", syncExportSize);
  document.getElementById("export-custom").addEventListener("input", syncExportSize);

  // 다운로드 형식 버튼
  document.querySelectorAll(".format-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      setFieldValue("download-ext-select", btn.dataset.ext);
      syncFormatButtons();
    });
  });
  syncFormatButtons();

  // 전체화면
  document.getElementById("btn-fullscreen").addEventListener("click", openQrFullscreen);
  document.getElementById("qr-fullscreen").addEventListener("click", closeQrFullscreen);
  // 모바일에서는 작은 미리보기를 눌러도 크게 볼 수 있다
  document.getElementById("qr-preview").addEventListener("click", () => {
    if (isMobileLayout() && currentQrCode) openQrFullscreen();
  });
  document.addEventListener("fullscreenchange", () => {
    if (!document.fullscreenElement) closeQrFullscreen();
  });
  document.addEventListener("keydown", (e) => {
    const fullscreenEl = document.getElementById("qr-fullscreen");
    if (e.key === "Tab") {
      // 알림 창(app-dialog)이 떠 있으면 그쪽에서 이미 처리했다
      if (e.defaultPrevented) return;
      if (!fullscreenEl.hidden) trapTabKey(e, fullscreenEl);
      else if (activeModal) trapTabKey(e, activeModal.el);
    } else if (e.key === "Escape") {
      if (!fullscreenEl.hidden) closeQrFullscreen();
      else activeModal?.close();
    }
  });

  syncDesignUi();
  schedulePreviewSizeUpdate();
}

/* ---------- 색상 선택기 (Coloris) ---------- */
/*
 * 브라우저 기본 <input type="color">는 모바일에서 OS마다 모양이 제각각이라
 * Coloris(https://github.com/mdbassit/Coloris, MIT)로 바꿨다.
 * - .coloris-field : 이름표 옆 일반 색 입력칸 (왼쪽에 색 미리보기 버튼이 붙음)
 * - .coloris-swatch: 견본 줄 끝의 "직접 고르기" 동그라미
 */
function initColorPickers() {
  if (typeof Coloris === "undefined") return;
  const theme = document.documentElement.getAttribute("data-theme") || "light";
  Coloris({
    el: ".coloris-field, .coloris-swatch",
    wrap: false,
    theme: "large",
    themeMode: theme,
    format: "hex",
    alpha: false,
    focusInput: false,
    closeButton: true,
    closeLabel: "확인",
    margin: 6,
    swatches: [
      "#000000",
      "#ffffff",
      "#1e3a8a",
      "#2563eb",
      "#14532d",
      "#7f1d1d",
      "#7c3aed",
      "#b45309",
      "#f5f0e6",
      "#fde68a",
    ],
    a11y: {
      open: "색상 선택기 열기",
      close: "색상 선택기 닫기",
      clear: "색 지우기",
      marker: "채도: {s}. 밝기: {v}.",
      hueSlider: "색상 슬라이더",
      alphaSlider: "투명도 슬라이더",
      input: "색상 값",
      format: "색상 형식",
      swatch: "색 견본",
      instruction: "채도와 밝기를 고르는 영역이에요. 방향키로도 고를 수 있어요.",
    },
  });
  Coloris.wrap(".coloris-field");
}

/* ---------- 클립보드 복사 / 알림 ---------- */
let toastTimer = null;
function showToast(message) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
  requestAnimationFrame(() => el.classList.add("is-shown"));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove("is-shown");
    setTimeout(() => {
      el.hidden = true;
    }, 200);
  }, 2000);
}

/** 지금 설정 그대로의 QR을 PNG Blob으로 만든다 (구멍 뚫기 반영 포함). */
async function getCurrentQrPngBlob() {
  if (currentHolePunchedSvg) {
    const { el, width, height } = currentHolePunchedSvg;
    const svgString = serializeSvg(el);
    const svgUrl = URL.createObjectURL(new Blob([svgString], { type: "image/svg+xml" }));
    try {
      const img = await loadImageFromUrl(svgUrl);
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d").drawImage(img, 0, 0, width, height);
      return await new Promise((resolve, reject) =>
        canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("toBlob 실패"))), "image/png"),
      );
    } finally {
      URL.revokeObjectURL(svgUrl);
    }
  }
  return currentQrCode.getRawData("png");
}

async function copyQrToClipboard() {
  if (!prepareCurrentQr()) return;

  if (!window.isSecureContext) {
    // 브라우저는 https 또는 localhost에서만 클립보드 쓰기를 허용한다
    showAlert(
      `이미지 복사는 https 주소나 localhost에서만 쓸 수 있어요.\n지금은 http 주소(${location.host})로 열려 있어서 브라우저가 막고 있어요. 실제 사이트(https://qr.minchan.app)에서는 정상적으로 동작해요.`,
      "복사할 수 없어요",
    );
    return;
  }
  if (!navigator.clipboard || typeof ClipboardItem === "undefined") {
    showAlert("이 브라우저에서는 이미지 복사를 지원하지 않아요. 다운로드를 이용해 주세요.");
    return;
  }
  try {
    // Safari는 클릭 직후 바로 write를 불러야 해서 Blob 대신 Promise를 넘긴다
    await navigator.clipboard.write([
      new ClipboardItem({ "image/png": getCurrentQrPngBlob() }),
    ]);
    showToast("QR 이미지를 복사했어요. 원하는 곳에 붙여넣기 하세요.");
  } catch (err) {
    console.error(err);
    showAlert("복사하지 못했어요. 브라우저의 클립보드 권한을 확인하거나 다운로드를 이용해 주세요.");
  }
}

/* ---------- 알림 / 확인 모달 (alert, confirm 대신) ---------- */
let dialogResolve = null;
let dialogLastFocus = null;

/**
 * 사이트 디자인에 맞춘 모달 창. 확인을 누르면 true, 취소·ESC·바깥 클릭이면 false.
 * @returns {Promise<boolean>}
 */
function showDialog({ title = "알림", message = "", confirmText = "확인", cancelText = null, danger = false } = {}) {
  const dialog = ensureDialogElement();
  if (dialogResolve) closeDialog(false); // 이전 창이 열려 있으면 취소로 닫기

  document.getElementById("app-dialog-title").textContent = title;
  document.getElementById("app-dialog-message").textContent = message;
  const okBtn = document.getElementById("app-dialog-ok");
  const cancelBtn = document.getElementById("app-dialog-cancel");
  okBtn.textContent = confirmText;
  okBtn.classList.toggle("is-danger", danger);
  cancelBtn.hidden = !cancelText;
  if (cancelText) cancelBtn.textContent = cancelText;

  dialogLastFocus = document.activeElement;
  dialog.hidden = false;
  requestAnimationFrame(() => dialog.classList.add("is-open"));
  okBtn.focus();

  return new Promise((resolve) => {
    dialogResolve = resolve;
  });
}

function closeDialog(result) {
  const dialog = document.getElementById("app-dialog");
  if (!dialog || dialog.hidden) return;
  dialog.classList.remove("is-open");
  dialog.hidden = true;
  const resolve = dialogResolve;
  dialogResolve = null;
  if (dialogLastFocus && typeof dialogLastFocus.focus === "function") {
    dialogLastFocus.focus({ preventScroll: true });
  }
  if (resolve) resolve(result);
}

function showAlert(message, title = "확인해 주세요") {
  return showDialog({ title, message, confirmText: "확인" });
}

function showConfirm(message, { title = "확인", confirmText = "확인", cancelText = "취소", danger = false } = {}) {
  return showDialog({ title, message, confirmText, cancelText, danger });
}

/**
 * 모달 마크업이 페이지에 없으면(예: 옛 app.html이 캐시된 경우) 직접 만들어 붙인다.
 * 브라우저 기본 alert 창으로 돌아가지 않게 하기 위함.
 */
function ensureDialogElement() {
  let dialog = document.getElementById("app-dialog");
  if (dialog) return dialog;
  dialog = document.createElement("div");
  dialog.id = "app-dialog";
  dialog.className = "app-dialog";
  dialog.hidden = true;
  dialog.innerHTML = `
    <div class="app-dialog-box" role="alertdialog" aria-modal="true" aria-labelledby="app-dialog-title" aria-describedby="app-dialog-message">
      <h2 id="app-dialog-title">알림</h2>
      <p id="app-dialog-message"></p>
      <div class="app-dialog-actions">
        <button id="app-dialog-cancel" type="button" class="btn-secondary" hidden>취소</button>
        <button id="app-dialog-ok" type="button" class="btn-primary">확인</button>
      </div>
    </div>`;
  document.body.appendChild(dialog);
  bindDialogEvents(dialog);
  return dialog;
}

function bindDialogEvents(dialog) {
  if (dialog.dataset.bound) return;
  dialog.dataset.bound = "true";
  document.getElementById("app-dialog-ok").addEventListener("click", () => closeDialog(true));
  document.getElementById("app-dialog-cancel").addEventListener("click", () => closeDialog(false));
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) closeDialog(false);
  });
  document.addEventListener(
    "keydown",
    (e) => {
      if (dialog.hidden) return;
      if (e.key === "Escape") {
        e.stopImmediatePropagation();
        closeDialog(false);
      } else if (e.key === "Tab") {
        // 모달 안에서만 포커스가 돌도록
        const buttons = [...dialog.querySelectorAll("button:not([hidden])")];
        const i = buttons.indexOf(document.activeElement);
        e.preventDefault();
        const next = e.shiftKey ? (i <= 0 ? buttons.length - 1 : i - 1) : (i + 1) % buttons.length;
        buttons[next].focus();
      }
    },
    true,
  );
}

document.addEventListener("DOMContentLoaded", () => {
  const dialog = document.getElementById("app-dialog");
  if (dialog) bindDialogEvents(dialog);
});
