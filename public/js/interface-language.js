(() => {
  "use strict";

  const html = document.documentElement;
  const dictionaryUrl = new URL("/i18n/en.json", location.origin);
  dictionaryUrl.search = new URL(document.currentScript.src).search;
  const controls = document.createElement("div");
  controls.className = "language-switcher";
  controls.setAttribute("role", "group");
  controls.setAttribute("translate", "no");
  const buttons = ["ko", "en"].map(lang => {
    const button = document.createElement("button");
    button.type = "button";
    button.lang = lang;
    button.textContent = lang === "ko" ? "한국어" : "English";
    button.addEventListener("click", () => select(lang, true));
    controls.append(button);
    return button;
  });
  const bar = document.querySelector(
    ".site-header .nav-actions, .auth-header, .topbar-actions, .exchange-header .header-actions, .arena-hud, .topbar, .parent-header, .academy-header"
  );
  const target = bar?.querySelector(".topbar-actions, .arena-account") || bar;
  if (target) target.prepend(controls);
  else {
    controls.classList.add("language-standalone");
    document.body.prepend(controls);
  }

  const skip = '#quick-prompt-content,#quick-solution,[data-registration-review] dd,script,style,noscript,svg,math,mjx-container,pre,code,[translate="no"],[contenteditable],.community-post-content,.MathJax,option:not([value])';
  const attrs = ["placeholder", "aria-label", "title", "alt"];
  const originals = new WeakMap();
  let translations;
  let pending;
  let selected;
  const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const dayName = day => weekdays["월화수목금토일".indexOf(day)];
  const count = (n, singular, plural = singular + "s") => n + " " + (Number(n) === 1 ? singular : plural);
  const local = label => translations[label] || label;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const difficulty = { "기초 일반": "Basic", "일반 하": "Standard I", "일반 상": "Standard II",
    "상위 일반 하": "Advanced I", "상위 일반 상": "Advanced II", "준킬러 하": "Challenge I",
    "준킬러 상": "Challenge II", "킬러 하": "Expert I", "킬러 상": "Expert II" };
  const dynamic = [
    [/^(.+) · (\d+)년 (\d+)월 (\d+)일 (오전|오후) (\d+:\d+)$/, (_, label, y, m, d, am, time) =>
      local(label) + " · " + months[m - 1] + " " + d + ", " + y + " · " + time + (am === "오전" ? " AM" : " PM")],
    [/^정답은 (.+)입니다\.$/, "The answer is $1."],
    [/^([\d.]+)초 만에 해결했습니다\.$/, "Solved in $1 seconds."],
    [/^(.+) · (본교|분교|제\d+캠퍼스) · (.+)$/, (_, name, type, region) =>
      name + " · " + (type === "본교" ? "Main campus" : type === "분교" ? "Branch campus" : "Campus " + type.slice(1, -3)) + " · " + local(region)],
    [/^1개의 질문$/, "1 question"],
    [/^1개 성취기준$/, "1 learning objective"],
    [/^(.+)님의 프로필 설정으로 이동$/, "Open profile settings for $1"],
    [/^(.+)님의 수학 교육과정$/, "$1’s math curriculum"],
    [/^(.+)님의 오답노트$/, "$1’s review list"],
    [/^(.+) 학습 진도$/, (_, course) => local(course) + " progress"],
    [/^(공통 과목|일반 선택|진로 선택|융합 선택) (과목 바로가기|교육과정)$/, (_, label, action) =>
      (action === "교육과정" ? "Curriculum · " : "Jump to ") + local(label)],
    [/^레벨 (\d+)$/, "Level $1"],
    [/^알림 (\d+)개 보기$/, (_, n) => "View " + count(n, "notification")],
    [/^오늘요일 (\d+)분, 오늘$/, "Today, $1 min"],
    [/^과목 (\d+)$/, "Course $1"],
    [/^(\d+)개 평가 열림$/, (_, n) => count(n, "assessment") + " available"],
    [/^(과목 통과|미통과|통과) · 최고 (\d+)점$/, (_, status, score) =>
      ({ "과목 통과": "Course passed", "미통과": "Not passed", "통과": "Passed" })[status] + " · Best score " + score],
    [/^(\d+)개 유형 · (\d+)개 변형$/, (_, t, v) => count(t, "type") + " · " + count(v, "variation")],
    [/^(\d+) \/ (\d+)점$/, "$1 / $2 pts"],
    [/^(\d+)년 (\d+)월 (\d+)일( 저장|에 틀린 문제)?$/, (_, y, m, d, action) =>
      (action === " 저장" ? "Saved " : action ? "Missed on " : "") + months[m - 1] + " " + d + ", " + y],
    [/^(\d+)월 (\d+)일 ([월화수목금토일])요일 (오전|오후) (\d+:\d+)$/, (_, m, d, w, am, time) =>
      dayName(w) + ", " + months[m - 1] + " " + d + " · " + time + (am === "오전" ? " AM" : " PM")],
    [/^(\d+)일 (\d+:\d+:\d+)$/, "$1d $2"],
    [/^차단한 사용자 (\d+)명$/, "Blocked users ($1)"],
    [/^Lv\.(\d+) · (\d+)판$/, (_, level, n) => "Lv." + level + " · " + count(n, "match", "matches")],
    [/^GOAT Arena 우편함, 읽지 않은 알림 (\d+)개$/, "GOAT Arena inbox, $1 unread"],
    [/^활동 레벨 (\d+)$/, "Activity level $1"],
    [/^GOAT ARENA TOUR · (일반전|경쟁전|친선전|친구) · (.*)$/, (_, mode, step) => "GOAT ARENA TOUR · " + local(mode) + " · " + step],
    [/^(\d+) \/ (\d+)경기$/, "$1 / $2 matches"],
    [/^(\d+) \/ (\d+)회$/, "$1 / $2 attempts"],
    [/^(\d+)번$/, "Q$1"],
    [/^Arena 사용자 · 활동 Lv\.(\d+)$/, "Arena player · Activity Lv.$1"],
    [/^(\d+)승 · (\d+)패 · (\d+)무$/, "$1 W · $2 L · $3 D"],
    [/^다음 레벨까지 (\d+)판$/, (_, n) => count(n, "match", "matches") + " to next level"],
    [/^1(과목|개념|문제|일|명|건|개 단원|개 개념|개 주제)$/, (_, unit) =>
      "1 " + ({ "과목": "course", "개념": "concept", "문제": "problem", "일": "day", "명": "person",
        "건": "item", "개 단원": "unit", "개 개념": "concept", "개 주제": "topic" })[unit]],

    [/^(\d+)일 연속$/, "$1-day streak"],
    [/^(공통 과목|일반 선택|진로 선택|융합 선택) · (\d+)과목$/, (_, label, n) =>
      translations[label] + " · " + n + " courses"],
    [/^(.*) · 학교별 개설·편성$/, "$1 · Varies by school"],
    [/^COMMON · (\d+)학기 기본 순서$/, "COMMON · Semester $1"],
    [/^(\d+)개 대단원 · (\d+)개 핵심 개념$/, "$1 units · $2 core concepts"],
    [/^한국 교육과정 \(2022 개정\) · 기본 순서 (\d+)$/, "Korean curriculum (2022 revision) · Semester $1"],
    [/^((?:\d+ )?\/ \d+) ?개념 완료$/, "$1 concepts completed"],
    [/^(.* · )?(\d+ ?\/ ?\d+) 주제 완료$/, (_, code, count) =>
      (code || "") + count + " topics completed"],
    [/^(\d+)개 과목$/, "$1 courses"],
    [/^(\d+) 오류는 무엇인가요\?$/, "What does error $1 mean?"],
    [/^(\d+)개 학교$/, "$1 schools"],
    [/^(\d+)개 공시대상 대학·캠퍼스$/, "$1 universities and campuses"],
    [/^(\d+) \/ (\d+)단계$/, "Step $1 of $2"],
    [/^지난 기간보다 ([+\-−]?[\d.]+)분$/, "$1 min vs. last week"],
    [/^지난 기간보다 ([+\-−]?[\d.]+)%p$/, "$1 pp vs. last week"],
    [/^지난 기간보다 ([+\-−]?[\d.]+)(일|문제|개)$/, (_, n, unit) =>
      n + (unit === "일" ? " days" : " problems") + " vs. last week"],
    [/^(\d+)시간(?: (\d+)분)?$/, (_, h, m) => h + " hr" + (m ? " " + m + " min" : "")],
    [/^(.* · )?고등학교 ([123])학년( · Lv\.\d+)?$/, (_, prefix, year, suffix) =>
      (prefix ? (translations[prefix.slice(0, -3)] || prefix.slice(0, -3)) + " · " : "") + "Grade " + (9 + Number(year)) + (suffix || "")],
    [/^([월화수목금토일])요일 (\d+)분(, 오늘)?$/, (_, w, m, today) =>
      dayName(w) + " " + m + " min" + (today ? ", today" : "")],
    [/^(\d+)개의 질문$/, "$1 questions"],
    [/^(\d+)개 성취기준$/, "$1 learning objectives"],
    [/^(\d+)학기 기본 순서$/, "Semester $1"],
    [/^(\d+)과목$/, "$1 courses"],
    [/^(\d+)개념$/, "$1 concepts"],
    [/^(\d+)문제$/, "$1 problems"],
    [/^(\d+)명$/, "$1 people"],
    [/^(\d+)분$/, "$1 min"],
    [/^(\d+)개$/, "$1"],
    [/^(\d+)건$/, "$1 items"],
    [/^(\d+)일$/, "$1 days"],
    [/^(\d+)위$/, "#$1"],
    [/^(\d+)단계$/, "Step $1"],
    [/^(\d+)개 단원$/, "$1 units"],
    [/^(\d+)개 개념$/, "$1 concepts"],
    [/^(\d+)개 주제$/, "$1 topics"],
    [/^(\d+)월 (\d+)일 (월|화|수|목|금|토|일)요일( · 오늘의 학습)?$/, (_, m, d, w, today) =>
      dayName(w) + ", " + m + "/" + d + (today ? " · Today’s lesson" : "")],
  ];
  // Substitute only the prose around complete inline TeX expressions.
  // Do this before typesetting. MathJax's generated SVG must remain untouched.
  function translateDrill(source) {
    if (html.lang !== "en" || !translations) return source;
    const expressions = [];
    const key = source.replace(/\\\(.*?\\\)/gs, tex => {
      expressions.push(tex);
      return "@";
    }).replace(/^[1-4](?=사분면)/, "#");
    const pattern = translations[key];
    if (!pattern || (pattern.match(/@/g) || []).length !== expressions.length) return source;
    let index = 0;
    return pattern.replace(/[@#]/g, mark => mark === "@" ? expressions[index++] : source[0]);
  }
  if (document.querySelector("[data-quick-practice]")) window.matthsDrillText = translateDrill;

  function translate(value, node) {
    if (!/[가-힣]/.test(value)) return value;
    const key = value.trim().replace(/\s+/g, " ");
    if (/^[월화수목금토일]$/.test(key) && node.parentElement?.closest(".chart-day")) return dayName(key);
    // Localize the Bold coach by feedback state. Keep the original Korean lines
    // out of the shared dictionary and leave learner-written text alone.
    if (node.parentElement?.matches('.coach-card[data-mode="spicy"] .coach-copy p')) {
      return "Enough planning. Pick one problem and start now.";
    }
    if (node.parentElement?.matches('#quick-coach-feedback[data-mode="spicy"] #quick-coach-message')) {
      const state = node.parentElement.closest("#quick-result")?.dataset.state;
      if (state === "correct") return "Nailed it. Now do it again.";
      if (state === "expired") return "Time’s up. Start with what you know next time.";
      return "Missed it. Check your steps and try again.";
    }
    if (key.startsWith("Matths 코치 · ")) return "Matths coach · " + local(key.split(" · ")[1]);
    if (key === "정답" && node.parentElement?.matches('label[for="quick-answer"]')) return "Your answer";
    if (key === "문제" && node.parentElement?.closest(".quick-stats")) return "problems";
    if (key === "학생님의 프로필 설정으로 이동" && node.closest?.("[data-profile-fallback]")) return "Open profile settings";
    if (key.includes(" · ") && node.parentElement?.id === "quick-topic-label") {
      return key.split(" · ").map(local).join(" · ");
    }
    if (key === "고등수학" && node.parentElement?.closest("#arena-hero-title")) return "High school math.";
    if (key === "문항" && node.parentElement?.closest(".arena-ranking-board")) return " problems";
    if (key.endsWith("문항") && key.includes(" · ")) {
      const groups = key.split(" · ").map(group => group.match(/^(.+) (\d+)문항$/));
      if (groups.every(match => match && difficulty[match[1]])) {
        return groups.map(([, label, n]) => difficulty[label] + " × " + n).join(" · ");
      }
    }
    let translated = translations[key];
    if (translated === undefined) {
      for (const [pattern, replacement] of dynamic) {
        if (pattern.test(key)) {
          translated = key.replace(pattern, replacement);
          break;
        }
      }
    }
    return translated === undefined ? value : value.replace(value.trim(), () => translated);
  }

  // Retain each original independently. A fresh value from the application
  // (e.g. a new validation message) supersedes an earlier translation.
  function update(node, attr) {
    const current = attr ? node.getAttribute(attr) : node.nodeValue;
    if (current === null) return;
    const saved = originals.get(node);
    const record = saved?.get(attr);
    if (html.lang === "en" && record?.english === current) return;
    const source = record?.english === current ? record.source : current;
    const next = html.lang === "en" ? translate(source, node) : source;
    if (next !== source) {
      const fields = saved || new Map();
      fields.set(attr, { source, english: next });
      originals.set(node, fields);
    } else saved?.delete(attr);
    if (current === next) return;
    if (attr) node.setAttribute(attr, next);
    else node.nodeValue = next;
  }

  // Preserve form values and validity flags. Only localize messages set by
  // our form code. Native browser errors follow the user’s system language.
  const customMessages = new WeakMap();
  document.addEventListener("invalid", event => {
    const field = event.target;
    if (!field.validity?.customError) return;
    const current = field.validationMessage;
    const saved = customMessages.get(field);
    const source = saved?.english === current ? saved.source : current;
    const next = html.lang === "en" && translations ? translate(source, field) : source;
    if (next !== current) field.setCustomValidity(next);
    if (next !== source) customMessages.set(field, { source, english: next });
    else customMessages.delete(field);
  }, true);

  function visit(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (node.parentElement?.tagName !== "TEXTAREA") update(node, null);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE || node.matches(skip)) return;
    for (const attr of attrs) if (node.hasAttribute(attr)) update(node, attr);
    if (node.matches('meta[name="description"], meta[property^="og:"]')) update(node, "content");
    for (const child of node.childNodes) visit(child);
  }
  const observer = new MutationObserver(records => {
    for (const record of records) {
      const el = record.target.parentElement;
      if (!el || el.closest(skip)) continue;
      if (record.type === "childList") {
        if (!record.target.matches(skip)) record.addedNodes.forEach(visit);
      } else if (record.type === "characterData") visit(record.target);
      else if (!record.target.matches(skip)) update(record.target, record.attributeName);
    }
  });

  function remember(lang) {
    const domain = /(^|\.)matths\.kr$/i.test(location.hostname) ? "; Domain=matths.kr" : "";
    try {
      document.cookie = "matths_language=" + lang + "; Max-Age=31536000; Path=/; SameSite=Lax" +
        domain + (location.protocol === "https:" ? "; Secure" : "");
    } catch { /* Local switching still works if cookies are disabled. */ }
  }
  function preference() {
    try { return /(?:^|;\s*)matths_language=en(?:;|$)/.test(document.cookie) ? "en" : "ko"; }
    catch { return "ko"; }
  }
  function syncControls() {
    controls.setAttribute("aria-label", html.lang === "en" ? "Language" : "언어");
    for (const button of buttons) button.setAttribute("aria-pressed", String(button.lang === html.lang));
  }
  async function select(lang, persist) {
    selected = lang;
    if (lang === "en" && !translations) {
      controls.setAttribute("aria-busy", "true");
      try {
        pending ||= fetch(dictionaryUrl).then(response => {
          if (!response.ok) throw new Error("Dictionary unavailable");
          return response.json();
        });
        translations = await pending;
      } catch {
        pending = null;
        if (selected === "en") controls.setAttribute("title", "Could not load English. Please try again.");
        return;
      } finally { controls.removeAttribute("aria-busy"); }
    }
    if (selected !== lang) return;
    if (persist) remember(lang);
    controls.removeAttribute("title");
    if (html.lang === lang) return;
    observer.disconnect();
    html.lang = lang;
    syncControls();
    visit(html);
    if (lang === "en") observer.observe(html, {
      subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: attrs,
    });
    document.dispatchEvent(new Event("matths:languagechange"));
  }
  syncControls();
  const url = new URL(location.href);
  const requested = url.searchParams.get("lang");
  if (requested === "en" || requested === "ko") {
    select(requested, true);
    // A shared link sets the initial language. Reloads should respect later changes.
    if (location.protocol !== "file:") {
      url.searchParams.delete("lang");
      history.replaceState(history.state, "", url.href);
    }
  } else select(preference(), false);
  window.addEventListener("pageshow", event => {
    if (event.persisted) select(preference(), false);
  });
})();
