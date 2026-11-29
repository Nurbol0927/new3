"use strict";

const $ = id => document.getElementById(id);
const APP_KEY = "groupPortalSharedDataV7";
const THEME_KEY = "groupPortalTheme";
const DAYS_SHORT = ["ПН", "ВТ", "СР", "ЧТ", "ПТ"];
const TIME_DEFAULTS = [["13:00", "14:20"], ["14:30", "15:50"], ["16:00", "17:20"], ["17:30", "18:50"]];
const ROOM_CODES = ROOMS.map(room => room.code);
const ROOM_PRESETS = [...new Set([
  "509 / 506", "410 / 412", "320 / 323", "6К", "Уточнить", ...ROOMS.map(room => room.code)
])];

let data = { lessons: [], library: [] };
let selectedWeekStart = mondayOf(new Date());
let selectedDay = Math.min(Math.max(new Date().getDay() - 1, 0), 4);
let lessonSearch = "", librarySearch = "", roomSearch = "", accountSearch = "", memberSearch = "";
let placementFilter = "all";
let modalMode = "place";
let editingLessonId = null;
let selectedModalDay = "Понедельник";
let selectedModalWeek = "both";
let toastTimer;
let localDirty = false;
let selectedModalTemplateId = "";
let firebaseSdk = null;
let firestoreDb = null;
let firestoreRef = null;
let firebaseUser = null;
let remoteReady = false;
let remoteUnsubscribe = null;
let baseCloudData = null;
let remoteWriteTimer = null;
let remoteWriteQueue = Promise.resolve();
let mutationVersion = 0;
const FIREBASE_SDK_VERSION = "13.4.0";
const FIREBASE_GROUP_DOC = "pdao-9-1-25";

function mondayOf(date) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d;
}
function addDays(date, count) { const d = new Date(date); d.setDate(d.getDate() + count); return d; }
function dateISO(date) { return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,"0")}-${String(date.getDate()).padStart(2,"0")}`; }
function parseISO(value) { const [y,m,d] = value.split("-").map(Number); return new Date(y,m-1,d); }
function weekType(start) {
  const anchor = mondayOf(parseISO(CONFIG.blackWeekStart));
  const delta = Math.round((mondayOf(start) - anchor) / 604800000);
  return ((delta % 2) + 2) % 2 === 0 ? "black" : "white";
}
function dateLabel(date, options={day:"numeric",month:"short"}) { return date.toLocaleDateString("ru-RU", options); }
function escapeHTML(value) { return String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
function makeId(prefix="lesson") { return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2,7)}`; }
function lessonTimeParts(time="13:00–14:20") {
  const parts = String(time).split(/[–-]/).map(x=>x.trim());
  return [parts[0] || "13:00", parts[1] || "14:20"];
}
function makeLibraryFromLessons(lessons) {
  const seen = new Map();
  for (const item of lessons) {
    // Кабинет входит в идентичность шаблона: один предмет с разными постоянными
    // кабинетами получает отдельные карточки в библиотеке.
    const key = `${(item.subject||"").trim().toLowerCase()}|${(item.teacher||"").trim().toLowerCase()}|${(item.room||"").trim().toLowerCase()}`;
    if (!seen.has(key)) seen.set(key, {
      id: makeId("template"), subject: item.subject || "Без названия", teacher: item.teacher || "",
      defaultDay: item.day || "Понедельник", defaultTime: item.time || "13:00–14:20", defaultRoom: item.room || "",
      _sampleNeedsReview: Boolean(item.review)
    });
    else if (seen.get(key)._sampleNeedsReview && !item.review) {
      const current=seen.get(key);
      current.defaultDay=item.day||current.defaultDay;
      current.defaultTime=item.time||current.defaultTime;
      current._sampleNeedsReview=false;
    }
  }
  return [...seen.values()].map(({_sampleNeedsReview,...item})=>item);
}

function normaliseData(input) {
  if (!input || !Array.isArray(input.lessons)) throw new Error("В файле нет массива lessons.");
  const lessons = input.lessons.map(x => ({
    id: String(x.id || makeId()),
    subject: String(x.subject || "Без названия"), teacher: String(x.teacher || ""),
    day: DAYS.includes(x.day) ? x.day : "Понедельник", time: String(x.time || "13:00–14:20"),
    room: String(x.room || ""), week: ["black","white","both"].includes(x.week) ? x.week : "both",
    review: Boolean(x.review), templateId: x.templateId ? String(x.templateId) : ""
  }));
  let library = Array.isArray(input.library) ? input.library.map(x => {
    const sample = lessons.find(lesson => lesson.subject === x.subject && lesson.teacher === x.teacher && lesson.room === (x.defaultRoom || "") && !lesson.review)
      || lessons.find(lesson => lesson.subject === x.subject && lesson.teacher === x.teacher);
    return {
      id:String(x.id || makeId("template")), subject:String(x.subject || "Без названия"), teacher:String(x.teacher || ""),
      defaultDay: DAYS.includes(x.defaultDay) ? x.defaultDay : (sample?.day || "Понедельник"),
      defaultTime: String(x.defaultTime || sample?.time || "13:00–14:20"),
      defaultRoom: String(x.defaultRoom ?? sample?.room ?? "")
    };
  }) : makeLibraryFromLessons(lessons);

  // Добавляем отдельный шаблон, если предмет встречается в нескольких постоянных кабинетах.
  for (const lesson of lessons) {
    const exists = library.some(t => t.subject.toLowerCase() === lesson.subject.toLowerCase()
      && t.teacher.toLowerCase() === lesson.teacher.toLowerCase()
      && (t.defaultRoom || "").toLowerCase() === (lesson.room || "").toLowerCase());
    if (!exists) library.push({
      id: makeId("template"), subject: lesson.subject, teacher: lesson.teacher,
      defaultDay: lesson.day, defaultTime: lesson.time, defaultRoom: lesson.room
    });
  }
  const linkedLessons = lessons.map(lesson => {
    const template = library.find(t => t.id === lesson.templateId)
      || library.find(t => t.subject.toLowerCase() === lesson.subject.toLowerCase()
        && t.teacher.toLowerCase() === lesson.teacher.toLowerCase()
        && (t.defaultRoom || "").toLowerCase() === (lesson.room || "").toLowerCase())
      || library.find(t => t.subject.toLowerCase() === lesson.subject.toLowerCase()
        && t.teacher.toLowerCase() === lesson.teacher.toLowerCase());
    return template ? { ...lesson, templateId: template.id, room: template.defaultRoom || "" } : lesson;
  });
  return { lessons: linkedLessons, library };
}

function initialData() {
  const seedLessons = LESSONS.map(x => ({...x}));
  return { lessons: seedLessons, library: makeLibraryFromLessons(seedLessons) };
}
function showToast(message) {
  const toast = $("toast"); toast.textContent = message; toast.classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => toast.classList.remove("show"), 2200);
}
function setSaveStatus(text, state="ok") {
  const node = $("saveStatus"); node.className = `save-status ${state}`;
  node.innerHTML = `<i></i>${escapeHTML(text)}`;
}
function persistData() {
  try {
    localStorage.setItem(APP_KEY, JSON.stringify(data));
    localDirty = true;
    mutationVersion += 1;
    if (remoteReady) {
      setSaveStatus("Синхронизация…", "dirty");
      queueRemoteSave();
    } else {
      setSaveStatus("Только это устройство", "dirty");
    }
  } catch {
    setSaveStatus("Не удалось сохранить", "error");
    showToast("Браузер не смог сохранить изменения. Сделай экспорт JSON.");
  }
}
async function loadData() {
  // Локальная копия нужна как резерв, но при подключённой общей базе она будет заменена серверной версией.
  try {
    const local = localStorage.getItem(APP_KEY);
    if (local) {
      data = normaliseData(JSON.parse(local));
      localDirty = false;
      setSaveStatus("Загружаю общую версию…", "dirty");
      return;
    }
  } catch { localStorage.removeItem(APP_KEY); }

  if (location.protocol !== "file:") {
    try {
      const response = await fetch(`schedule-data.json?v=${Date.now()}`, {cache:"no-store"});
      if (response.ok) {
        data = normaliseData(await response.json());
        setSaveStatus("Версия сайта", "ok");
        return;
      }
    } catch { /* fallback to embedded schedule.js */ }
  }
  data = initialData();
  setSaveStatus("Исходные данные", "ok");
}
function cloneData(value) { return JSON.parse(JSON.stringify(value)); }
function packData(value, uid = "") {
  return {
    schemaVersion: 1,
    group: CONFIG.groupName,
    blackWeekStart: CONFIG.blackWeekStart,
    lessons: value.lessons,
    library: value.library,
    updatedAt: new Date().toISOString(),
    updatedBy: uid
  };
}
function mergeListById(baseList, localList, remoteList) {
  const base = new Map(baseList.map(x => [x.id, x]));
  const local = new Map(localList.map(x => [x.id, x]));
  const result = new Map(remoteList.map(x => [x.id, x]));
  const order = remoteList.map(x => x.id);
  const touched = new Set([...base.keys(), ...local.keys()]);
  for (const id of touched) {
    const hadBase = base.has(id), hasLocal = local.has(id);
    if (!hadBase && hasLocal) {
      result.set(id, local.get(id));
      if (!order.includes(id)) order.push(id);
    } else if (hadBase && !hasLocal) {
      result.delete(id);
    } else if (hadBase && hasLocal && JSON.stringify(base.get(id)) !== JSON.stringify(local.get(id))) {
      result.set(id, local.get(id));
      if (!order.includes(id)) order.push(id);
    }
  }
  return order.filter(id => result.has(id)).map(id => result.get(id));
}
function mergeChangedData(base, local, remote) {
  return {
    lessons: mergeListById(base.lessons, local.lessons, remote.lessons),
    library: mergeListById(base.library, local.library, remote.library)
  };
}
function queueRemoteSave() {
  if (!remoteReady) return;
  clearTimeout(remoteWriteTimer);
  remoteWriteTimer = setTimeout(() => {
    remoteWriteQueue = remoteWriteQueue.then(commitRemoteChanges).catch(error => {
      console.error("Shared schedule save failed:", error);
      setSaveStatus("Ошибка общей синхронизации", "error");
      showToast("Не удалось отправить изменения в общую базу. Локальная копия сохранена.");
    });
  }, 350);
}
async function commitRemoteChanges() {
  if (!remoteReady || !localDirty || !firestoreDb || !firestoreRef || !firebaseSdk) return;
  const versionAtStart = mutationVersion;
  const localSnapshot = cloneData(data);
  const baseSnapshot = cloneData(baseCloudData || data);
  setSaveStatus("Сохраняю для всей группы…", "dirty");
  const merged = await firebaseSdk.runTransaction(firestoreDb, async transaction => {
    const snap = await transaction.get(firestoreRef);
    const remote = snap.exists() ? normaliseData(snap.data()) : initialData();
    const next = mergeChangedData(baseSnapshot, localSnapshot, remote);
    const revision = Number(snap.data()?.revision || 0) + 1;
    transaction.set(firestoreRef, { ...packData(next, firebaseUser.uid), revision });
    return next;
  });
  baseCloudData = cloneData(merged);
  if (versionAtStart === mutationVersion) {
    data = normaliseData(merged);
    localDirty = false;
    localStorage.setItem(APP_KEY, JSON.stringify(data));
    renderAll();
    setSaveStatus("Общее расписание обновлено", "ok");
  } else {
    queueRemoteSave();
  }
}
async function connectSharedDatabase() {
  const config = window.GROUP_PORTAL_FIREBASE_CONFIG || {};
  const requiredConfig = [config.apiKey, config.authDomain, config.projectId, config.appId];
  const configured = requiredConfig.every(value => value && !/(ВСТАВЬ|ТВОЙ_|YOUR_|PROJECT_ID|SENDER_ID|APP_ID)/i.test(String(value)));
  if (!configured) {
    updateCollabNotice(false, "Локальный режим", "Общая синхронизация ещё не настроена. Заполни firebase-config.js и опубликуй правила Firestore — после этого каждый участник сможет менять общее расписание.");
    setSaveStatus("Только это устройство", "dirty");
    return;
  }
  if (location.protocol === "file:") {
    updateCollabNotice(false, "Нужен опубликованный сайт", "Firebase-синхронизация работает на HTTPS-сайте (например, GitHub Pages), а не при прямом открытии index.html.");
    return;
  }
  try {
    const root = `https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}`;
    const [appSdk, authSdk, dbSdk] = await Promise.all([
      import(`${root}/firebase-app.js`), import(`${root}/firebase-auth.js`), import(`${root}/firebase-firestore.js`)
    ]);
    const app = appSdk.initializeApp(config);
    const auth = authSdk.getAuth(app);
    const credential = await authSdk.signInAnonymously(auth);
    firebaseUser = credential.user;
    firestoreDb = dbSdk.getFirestore(app);
    firestoreRef = dbSdk.doc(firestoreDb, "groups", FIREBASE_GROUP_DOC);
    firebaseSdk = dbSdk;

    const initialRemote = await dbSdk.runTransaction(firestoreDb, async transaction => {
      const snap = await transaction.get(firestoreRef);
      if (snap.exists()) return snap.data();
      const seed = packData(data, firebaseUser.uid);
      transaction.set(firestoreRef, { ...seed, revision: 1 });
      return seed;
    });
    data = normaliseData(initialRemote);
    baseCloudData = cloneData(data);
    localDirty = false;
    localStorage.setItem(APP_KEY, JSON.stringify(data));
    remoteReady = true;
    renderAll();
    updateCollabNotice(true, "Общее расписание подключено", "Все посетители сайта могут добавлять, переносить и изменять пары. Изменения синхронизируются между устройствами автоматически.");
    setSaveStatus("Общая версия синхронизирована", "ok");

    if (remoteUnsubscribe) remoteUnsubscribe();
    remoteUnsubscribe = dbSdk.onSnapshot(firestoreRef, snapshot => {
      if (!snapshot.exists() || snapshot.metadata.hasPendingWrites) return;
      const incoming = normaliseData(snapshot.data());
      if (localDirty) {
        // Incoming updates from another user are merged on the next transaction.
        queueRemoteSave();
        return;
      }
      data = incoming;
      baseCloudData = cloneData(incoming);
      try { localStorage.setItem(APP_KEY, JSON.stringify(data)); } catch {}
      renderAll();
      setSaveStatus("Обновлено для всех участников", "ok");
    }, error => {
      console.error("Realtime listener failed:", error);
      setSaveStatus("Потеряна связь с общей базой", "error");
      updateCollabNotice(false, "Нет связи с общей базой", "Проверь настройки Firestore и подключение к интернету. Локальная копия остаётся на устройстве.");
    });
  } catch (error) {
    console.error("Firebase setup failed:", error);
    remoteReady = false;
    setSaveStatus("Общая база не подключена", "error");
    updateCollabNotice(false, "Общая база не подключена", `Нужно проверить Firebase Config, Anonymous Authentication и Firestore Rules. Ошибка: ${error.code || error.message || "неизвестная ошибка"}`);
  }
}
function updateCollabNotice(connected, title, text) {
  const node = $("collabNotice");
  if (!node) return;
  node.classList.toggle("connected", connected);
  node.classList.toggle("local-mode", !connected);
  $("collabTitle").textContent = title;
  $("collabText").textContent = text;
}

function exportData() {
  const payload = {
    schemaVersion: 1,
    group: CONFIG.groupName,
    blackWeekStart: CONFIG.blackWeekStart,
    exportedAt: new Date().toISOString(),
    lessons: data.lessons,
    library: data.library
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], {type:"application/json;charset=utf-8"});
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a"); link.href = url; link.download = "schedule-data.json";
  document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(url);
  setSaveStatus("Экспортирован файл для GitHub", "dirty");
  showToast("Файл schedule-data.json скачан. Замени им файл в GitHub.");
}
async function importData(file) {
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    data = normaliseData(parsed);
    persistData(); renderAll(); showToast("Данные импортированы.");
  } catch (error) { showToast(`Не удалось импортировать: ${error.message}`); }
}
function resetLocalData() {
  if (!confirm("Отменить несинхронизированные правки и загрузить последнюю общую версию?")) return;
  if (remoteReady && baseCloudData) {
    data = cloneData(baseCloudData);
    localDirty = false;
    mutationVersion += 1;
    localStorage.setItem(APP_KEY, JSON.stringify(data));
    renderAll();
    setSaveStatus("Общая версия восстановлена", "ok");
    showToast("Загружена последняя общая версия.");
    return;
  }
  localStorage.removeItem(APP_KEY);
  location.reload();
}

function renderWeekBanner() {
  const type = weekType(selectedWeekStart), end = addDays(selectedWeekStart, 6);
  $("weekBadge").textContent = type === "black" ? "ЧЁРНАЯ НЕДЕЛЯ" : "БЕЛАЯ НЕДЕЛЯ";
  $("weekBadge").className = `week-badge ${type}`;
  $("weekDates").textContent = `${dateLabel(selectedWeekStart,{day:"numeric",month:"long"})} — ${dateLabel(end,{day:"numeric",month:"long",year:"numeric"})}`;
  $("weekCaption").textContent = `Чередование от 30 ноября 2026 года · ${type === "black" ? "чёрная" : "белая"} неделя`;
  $("goCurrentWeek").textContent = dateISO(selectedWeekStart) === dateISO(mondayOf(new Date())) ? "Текущая" : "Сегодня";
}
function renderDayStrip() {
  const today = dateISO(new Date());
  $("dayStrip").innerHTML = DAYS.map((day,index) => {
    const date = addDays(selectedWeekStart,index);
    return `<button class="day-chip ${index===selectedDay?"active":""}" data-day-index="${index}"><span>${DAYS_SHORT[index]}</span><strong>${dateLabel(date,{day:"numeric",month:"short"})}</strong>${dateISO(date)===today?"<em>сегодня</em>":""}</button>`;
  }).join("");
  document.querySelectorAll("[data-day-index]").forEach(button => button.addEventListener("click", () => {
    selectedDay = Number(button.dataset.dayIndex); renderDayStrip(); renderSchedule();
  }));
}
function weekLabel(value) {
  if (value === "black") return "ЧЁРНАЯ";
  if (value === "white") return "БЕЛАЯ";
  return "КАЖДУЮ НЕДЕЛЮ";
}
function visibleForWeek(item,type) { return item.week === type || item.week === "both"; }
function renderSchedule() {
  const type = weekType(selectedWeekStart), query = lessonSearch.trim().toLowerCase();
  const dayIndexes = query ? [0,1,2,3,4] : [selectedDay];
  const blocks = [];
  for (const index of dayIndexes) {
    const day = DAYS[index];
    const matches = data.lessons.filter(x => x.day === day && visibleForWeek(x,type))
      .filter(x => !query || [x.subject,x.teacher,x.room,x.time].join(" ").toLowerCase().includes(query))
      .sort((a,b) => String(a.time).localeCompare(String(b.time)));
    if (query && matches.length===0) continue;
    const cards = matches.map(item => `
      <article class="lesson-card ${item.review?"needs-review":""}">
        <div class="lesson-time">${escapeHTML(item.time)}</div>
        <div class="lesson-main"><div class="lesson-subject">${escapeHTML(item.subject)}${item.review?'<span class="review-mark">ПРОВЕРИТЬ</span>':""}</div><div class="lesson-teacher">${escapeHTML(item.teacher||"Преподаватель не указан")}</div></div>
        <div class="lesson-side"><span class="room-tag">${escapeHTML(item.room||"Кабинет —")}</span><span class="week-label ${item.week}">${weekLabel(item.week)}</span><button class="edit-inline" data-edit-lesson="${escapeHTML(item.id)}" aria-label="Изменить пару">✎ Изменить</button></div>
      </article>`).join("");
    blocks.push(`<section class="day-block"><div class="day-heading"><h2>${day}</h2><span>${dateLabel(addDays(selectedWeekStart,index),{day:"numeric",month:"long"})}</span></div>${cards || '<div class="empty-state">На этот день пар нет. Добавь занятие через конструктор.</div>'}</section>`);
  }
  $("scheduleContent").innerHTML = blocks.length ? blocks.join("") : `<div class="empty-state">По запросу «${escapeHTML(lessonSearch)}» ничего не найдено.</div>`;
  $("scheduleNote").textContent = "Видишь значок «ПРОВЕРИТЬ» — значит, исходное фото было не вполне разборчивым. Изменить пару можно прямо отсюда.";
  document.querySelectorAll("[data-edit-lesson]").forEach(button => button.addEventListener("click",()=>openEditLesson(button.dataset.editLesson)));
}
function switchWeek(delta) {
  selectedWeekStart = addDays(selectedWeekStart,delta*7); selectedDay=0;
  renderWeekBanner(); renderDayStrip(); renderSchedule();
}

function renderLibrary() {
  const q = librarySearch.trim().toLowerCase();
  const list = data.library.filter(x => `${x.subject} ${x.teacher}`.toLowerCase().includes(q));
  $("libraryCount").textContent = `${data.library.length} ${plural(data.library.length,["шаблон","шаблона","шаблонов"])}`;
  $("libraryGrid").innerHTML = list.length ? list.map(template => {
    const uses = data.lessons.filter(x => (x.templateId && x.templateId===template.id) || (!x.templateId && x.subject===template.subject && x.teacher===template.teacher)).length;
    const defaults=[template.defaultDay,template.defaultTime,template.defaultRoom?`каб. ${template.defaultRoom}`:"кабинет не задан"].filter(Boolean).join(" · ");
    return `<article class="library-card"><div class="template-icon">✣</div><div class="template-copy"><strong>${escapeHTML(template.subject)}</strong><span>${escapeHTML(template.teacher||"Преподаватель не указан")}</span><small>${escapeHTML(defaults)} · ${uses} ${plural(uses,["размещение","размещения","размещений"])}</small></div><div class="template-actions"><button class="place-template" data-place-template="${escapeHTML(template.id)}">＋ В расписание</button><button class="template-edit" data-edit-template="${escapeHTML(template.id)}" aria-label="Изменить шаблон">✎</button></div></article>`;
  }).join("") : `<div class="empty-state">Такого урока нет в библиотеке. Создай новый шаблон.</div>`;
  document.querySelectorAll("[data-place-template]").forEach(button => button.addEventListener("click",()=>openPlaceTemplate(button.dataset.placeTemplate)));
  document.querySelectorAll("[data-edit-template]").forEach(button => button.addEventListener("click",()=>openEditTemplate(button.dataset.editTemplate)));
}
function plural(n,forms) { const n10=n%10,n100=n%100; if(n10===1&&n100!==11)return forms[0];if(n10>=2&&n10<=4&&(n100<12||n100>14))return forms[1];return forms[2]; }
function renderPlacements() {
  let list = [...data.lessons];
  if (placementFilter !== "all") list = list.filter(x=>x.week===placementFilter);
  const dayIndex = d => DAYS.indexOf(d);
  list.sort((a,b)=>dayIndex(a.day)-dayIndex(b.day)||String(a.time).localeCompare(String(b.time)));
  $("placementsList").innerHTML = list.length ? list.map(item => `
    <article class="placement-row"><div class="placement-day">${DAYS_SHORT[dayIndex(item.day)]||"—"}</div><div class="placement-main"><strong>${escapeHTML(item.subject)}</strong><span>${escapeHTML(item.day)} · ${escapeHTML(item.time)} · каб. ${escapeHTML(item.room||"—")}</span></div><span class="week-pill ${item.week}">${weekLabel(item.week)}</span><button class="placement-edit" data-edit-placement="${escapeHTML(item.id)}">Изменить</button></article>`).join("") : `<div class="empty-state">Пока нет пар с таким фильтром.</div>`;
  document.querySelectorAll("[data-edit-placement]").forEach(button=>button.addEventListener("click",()=>openEditLesson(button.dataset.editPlacement)));
}
function renderBuilder() { renderLibrary(); renderPlacements(); }

function renderRooms() {
  const query=roomSearch.trim().toLowerCase();
  const list=ROOMS.filter(room=>`${room.name} ${room.code}`.toLowerCase().includes(query));
  $("roomsGrid").innerHTML = list.length ? list.map(room=>`<button class="room-card" data-room="${escapeHTML(room.code)}"><span><strong>${escapeHTML(room.name)}</strong><span class="room-subtitle">${escapeHTML(room.building)} · открыть QR</span></span><img class="qr-mini" src="${escapeHTML(room.qr)}" alt="QR ${escapeHTML(room.code)}" loading="lazy"></button>`).join("") : `<div class="empty-state">Кабинет не найден.</div>`;
  document.querySelectorAll("[data-room]").forEach(button=>button.addEventListener("click",()=>openQR(button.dataset.room)));
}
function openQR(code) {
  const room=ROOMS.find(x=>x.code===code);if(!room)return;
  $("qrOverlayTitle").textContent=room.name;$("qrOverlayDescription").textContent=`${room.building} · QR-код`;
  $("largeQr").src=room.qr;$("downloadQr").href=room.qr;$("downloadQr").download=`QR-${room.code}.png`;
  $("qrOverlay").hidden=false;document.body.classList.add("modal-open");
}
function closeQR(){ $("qrOverlay").hidden=true;document.body.classList.remove("modal-open"); }

function renderAccounts() {
  const q=accountSearch.trim().toLowerCase();
  const list=ACCOUNTS.filter(x=>`${x.number} ${x.name} ${x.login}`.toLowerCase().includes(q));
  $("accountCount").textContent=ACCOUNTS.length;
  $("accountsGrid").innerHTML=list.length?list.map(x=>`<article class="account-card"><span class="account-number">${x.number}</span><div class="account-details"><strong>${escapeHTML(x.name)}</strong><span>AVN · ${escapeHTML(x.login)}</span></div><button class="copy-button" data-copy-login="${escapeHTML(x.login)}">Копировать</button></article>`).join(""):`<div class="empty-state">Аккаунт не найден.</div>`;
  document.querySelectorAll("[data-copy-login]").forEach(button=>button.addEventListener("click",()=>copyText(button.dataset.copyLogin,button)));
}
function renderMembers() {
  const q=memberSearch.trim().toLowerCase();
  const list=GROUP_MEMBERS.filter(x=>`${x.number} ${x.name}`.toLowerCase().includes(q));
  $("memberCount").textContent=GROUP_MEMBERS.length;
  $("membersGrid").innerHTML=list.length?list.map(x=>`<article class="member-card"><span class="member-number">${x.number}</span><strong>${escapeHTML(x.name)}</strong><button class="copy-name-button" data-copy-name="${escapeHTML(x.name)}">Копировать</button></article>`).join(""):`<div class="empty-state">Студент не найден.</div>`;
  document.querySelectorAll("[data-copy-name]").forEach(button=>button.addEventListener("click",()=>copyText(button.dataset.copyName,button)));
}
async function copyText(value,button) {
  try {
    if(navigator.clipboard&&window.isSecureContext) await navigator.clipboard.writeText(value);
    else {const t=document.createElement("textarea");t.value=value;t.style.position="fixed";t.style.opacity="0";document.body.appendChild(t);t.select();document.execCommand("copy");t.remove();}
    if(button){const before=button.textContent;button.textContent="Скопировано ✓";setTimeout(()=>button.textContent=before,1300);}else showToast("Скопировано в буфер обмена.");
  } catch { showToast("Не удалось скопировать текст."); }
}
function copyAllMembers(){ copyText(GROUP_MEMBERS.map(x=>`${x.number}. ${x.name}`).join("\n"),$("copyAllMembers")); }

function showView(name) {
  document.querySelectorAll(".view").forEach(v=>v.classList.toggle("active",v.id===`view-${name}`));
  document.querySelectorAll("[data-view]").forEach(b=>b.classList.toggle("active",b.dataset.view===name));
  window.scrollTo({top:0,behavior:"smooth"});
}
function applyTheme(theme) {
  document.body.classList.toggle("light",theme==="light");$("themeToggle").textContent=theme==="light"?"☾":"☼";
  try{localStorage.setItem(THEME_KEY,theme);}catch{}
}

// ---------- MODAL / LEGO BUILDER ----------
function renderModalLibrary() {
  const query = ($("modalLibrarySearch")?.value || "").trim().toLowerCase();
  const list = data.library.filter(x => `${x.subject} ${x.teacher} ${x.defaultRoom}`.toLowerCase().includes(query));
  $("modalLibraryGrid").innerHTML = list.length ? list.map(template => `
    <button type="button" class="modal-template-option ${template.id === selectedModalTemplateId ? "selected" : ""}" data-modal-template="${escapeHTML(template.id)}">
      <span class="modal-template-check">${template.id === selectedModalTemplateId ? "✓" : "＋"}</span>
      <span class="modal-template-copy"><strong>${escapeHTML(template.subject)}</strong><small>${escapeHTML(template.teacher || "Преподаватель не указан")}</small><small>${escapeHTML(template.defaultTime || "Время не задано")} · каб. ${escapeHTML(template.defaultRoom || "не указан")}</small></span>
    </button>`).join("") : `<div class="empty-state">Предмет не найден. Добавь его в библиотеку отдельной карточкой.</div>`;
  document.querySelectorAll("[data-modal-template]").forEach(button => button.addEventListener("click", () => selectModalTemplate(button.dataset.modalTemplate)));
}
function selectModalTemplate(templateId) {
  const template = data.library.find(x => x.id === templateId);
  if (!template) return;
  selectedModalTemplateId = template.id;
  const [start, end] = lessonTimeParts(template.defaultTime || "13:00–14:20");
  $("fieldStart").value = start;
  $("fieldEnd").value = end;
  $("pickedSubject").textContent = template.subject;
  $("pickedMeta").textContent = template.teacher || "Преподаватель не указан";
  $("pickedRoom").textContent = template.defaultRoom || "Кабинет не указан";
  renderModalLibrary();
  renderChoiceButtons();
}
function renderChoiceButtons() {
  $("dayChoices").innerHTML=DAYS.map((day,i)=>`<button type="button" class="choice day-choice ${selectedModalDay===day?"selected":""}" data-modal-day="${i}"><span>${DAYS_SHORT[i]}</span>${day}</button>`).join("");
  document.querySelectorAll("[data-modal-day]").forEach(button=>button.addEventListener("click",()=>{selectedModalDay=DAYS[Number(button.dataset.modalDay)];renderChoiceButtons();}));
  document.querySelectorAll("[data-week]").forEach(button=>button.classList.toggle("selected",button.dataset.week===selectedModalWeek));

  const currentTime=`${$("fieldStart").value}–${$("fieldEnd").value}`;
  const choices = [...TIME_DEFAULTS];
  if (!choices.some(([from,to]) => `${from}–${to}` === currentTime)) choices.push(lessonTimeParts(currentTime));
  $("timeChoices").innerHTML=choices.map(([from,to],i)=>{
    const value=`${from}–${to}`;
    return `<button type="button" class="choice time-choice ${currentTime===value?"selected":""}" data-time-index="${i}"><small>ПАРА ${i+1}</small><strong>${from}–${to}</strong></button>`;
  }).join("");
  document.querySelectorAll("[data-time-index]").forEach(button=>button.addEventListener("click",()=>{
    const [from,to]=choices[Number(button.dataset.timeIndex)];$("fieldStart").value=from;$("fieldEnd").value=to;renderChoiceButtons();
  }));
}

function showModal(mode) {
  modalMode=mode;
  $("lessonModal").hidden=false;document.body.classList.add("modal-open");
  $("templateFields").hidden=mode!=="template"&&mode!=="edit-template";
  $("placementFields").hidden=mode==="template"||mode==="edit-template";
  if ($("modalLibrarySearch")) $("modalLibrarySearch").value = "";
  $("deleteLessonButton").hidden=mode!=="edit-placement";
  $("modalTitle").textContent=mode==="template"?"Новый урок в библиотеку":mode==="edit-template"?"Изменить шаблон":mode==="edit-placement"?"Изменить пару":"Добавить урок в расписание";
  $("modalEyebrow").textContent=mode==="template"?"СОЗДАНИЕ ШАБЛОНА":mode==="edit-template"?"БИБЛИОТЕКА УРОКОВ":mode==="edit-placement"?"РЕДАКТИРОВАНИЕ ПАРЫ":"РАЗМЕЩЕНИЕ УРОКА";
  $("modalDescription").textContent=mode==="template"?"Создай карточку предмета. Её можно будет добавлять в разные дни и недели.":mode==="edit-template"?"Кабинет и преподаватель этого предмета будут общими для всех его пар.":mode==="edit-placement"?"Можно выбрать другой предмет из библиотеки, день, неделю и номер пары.":"Выбери предмет из библиотеки, затем день, неделю и номер пары. Кабинет подставится автоматически.";
  $("saveLessonButton").textContent=mode==="template"?"Сохранить в библиотеку":mode==="edit-template"?"Сохранить шаблон":mode==="edit-placement"?"Сохранить изменения":"Добавить пару в расписание";
  renderChoiceButtons();
  if (mode !== "template" && mode !== "edit-template") renderModalLibrary();
  setTimeout(()=>{
    if(mode==="template"||mode==="edit-template") $("templateSubject").focus();
    else document.querySelector("#dayChoices [data-modal-day]")?.focus();
  },70);
}
function refreshPickedTemplate() {
  const template = data.library.find(x => x.id === selectedModalTemplateId);
  $("pickedSubject").textContent = template?.subject || "Сначала выбери предмет";
  $("pickedMeta").textContent = template?.teacher || "Преподаватель";
  $("pickedRoom").textContent = template?.defaultRoom || "Кабинет не указан";
}
function closeLessonModal(){$("lessonModal").hidden=true;document.body.classList.remove("modal-open");editingLessonId=null;selectedModalTemplateId="";}
function fillPlacementForm(item={}) {
  let template = data.library.find(x => x.id === item.templateId)
    || data.library.find(x => x.subject.toLowerCase() === String(item.subject||"").toLowerCase()
      && x.teacher.toLowerCase() === String(item.teacher||"").toLowerCase()
      && (x.defaultRoom||"").toLowerCase() === String(item.room||"").toLowerCase())
    || data.library.find(x => x.subject.toLowerCase() === String(item.subject||"").toLowerCase()
      && x.teacher.toLowerCase() === String(item.teacher||"").toLowerCase());
  selectedModalTemplateId = template?.id || "";
  const [start,end]=lessonTimeParts(item.time||template?.defaultTime||"13:00–14:20");
  $("fieldStart").value=start;$("fieldEnd").value=end;$("fieldReview").checked=Boolean(item.review);
  selectedModalDay=item.day||DAYS[selectedDay]||"Понедельник";
  selectedModalWeek=item.week||weekType(selectedWeekStart);
  refreshPickedTemplate();renderChoiceButtons();
}
function openPlaceTemplate(templateId) {
  const template=data.library.find(x=>x.id===templateId);if(!template)return;
  editingLessonId=null;
  fillPlacementForm({templateId:template.id,day:DAYS[selectedDay]||"Понедельник",week:weekType(selectedWeekStart),time:template.defaultTime});
  showModal("place");
}

function openEditLesson(id) {
  const item=data.lessons.find(x=>x.id===id);if(!item)return;
  editingLessonId=id;fillPlacementForm(item);showModal("edit-placement");
}
function openEditTemplate(id) {
  const item=data.library.find(x=>x.id===id);if(!item)return;
  editingLessonId=id;$("templateSubject").value=item.subject;$("templateTeacher").value=item.teacher;
  const [from,to]=lessonTimeParts(item.defaultTime||"13:00–14:20");$("templateStart").value=from;$("templateEnd").value=to;$("templateRoom").value=item.defaultRoom||"";showModal("edit-template");
}
function updateRoomOptions(){ $("roomOptions").innerHTML=ROOM_PRESETS.map(x=>`<option value="${escapeHTML(x)}"></option>`).join(""); }
function openNewTemplate(){editingLessonId=null;$("templateSubject").value="";$("templateTeacher").value="";$("templateStart").value="13:00";$("templateEnd").value="14:20";$("templateRoom").value="";showModal("template");}
function handleFormSubmit(event){
  event.preventDefault();
  if(modalMode==="template"||modalMode==="edit-template"){
    const subject=$("templateSubject").value.trim(),teacher=$("templateTeacher").value.trim();
    if(!subject){showToast("Введи название урока.");return;}
    const [defaultStart,defaultEnd]=[$("templateStart").value||"13:00",$("templateEnd").value||"14:20"];
    if(defaultEnd<=defaultStart){showToast("Время окончания должно быть позже начала.");return;}
    const existingTemplate=modalMode==="edit-template"?data.library.find(x=>x.id===editingLessonId):null;
    const templateData={subject,teacher,defaultDay:existingTemplate?.defaultDay||DAYS[selectedDay]||"Понедельник",defaultTime:`${defaultStart}–${defaultEnd}`,defaultRoom:$("templateRoom").value.trim()};
    if(modalMode==="template") data.library.push({id:makeId("template"),...templateData});
    else if(existingTemplate) {
      Object.assign(existingTemplate,templateData);
      // Постоянные свойства шаблона, включая кабинет, обновляются у всех связанных размещений.
      data.lessons.forEach(lesson=>{if(lesson.templateId===existingTemplate.id){lesson.subject=subject;lesson.teacher=teacher;lesson.room=templateData.defaultRoom;}});
    }
    persistData();closeLessonModal();renderAll();showToast(modalMode==="template"?"Урок добавлен в библиотеку.":"Шаблон и прикреплённые кабинеты обновлены.");return;
  }
  const template=data.library.find(x=>x.id===selectedModalTemplateId);
  if(!template){showToast("Сначала выбери предмет из библиотеки.");return;}
  const start=$("fieldStart").value,end=$("fieldEnd").value;
  if(!start||!end||end<=start){showToast("Проверь время пары.");return;}
  const item={
    id:editingLessonId||makeId(),templateId:template.id,
    subject:template.subject,teacher:template.teacher,
    day:selectedModalDay,time:`${start}–${end}`,
    room:template.defaultRoom||"",week:selectedModalWeek,
    review:$("fieldReview").checked
  };
  if(modalMode==="edit-placement"){
    const index=data.lessons.findIndex(x=>x.id===editingLessonId);if(index>=0)data.lessons[index]=item;
  } else data.lessons.push(item);
  persistData();closeLessonModal();renderAll();showToast(modalMode==="edit-placement"?"Пара обновлена.":"Пара добавлена в общее расписание.");
}

function deleteCurrentLesson(){
  if(modalMode!=="edit-placement"||!editingLessonId)return;
  if(!confirm("Удалить эту пару из расписания?"))return;
  data.lessons=data.lessons.filter(x=>x.id!==editingLessonId);persistData();closeLessonModal();renderAll();showToast("Пара удалена.");
}
function renderAll(){renderWeekBanner();renderDayStrip();renderSchedule();renderBuilder();renderRooms();renderAccounts();renderMembers();}

async function init(){
  await loadData();
  let theme="dark";try{theme=localStorage.getItem(THEME_KEY)||"dark";}catch{}applyTheme(theme);
  updateRoomOptions();
  document.querySelectorAll("[data-view]").forEach(button=>button.addEventListener("click",()=>showView(button.dataset.view)));
  $("prevWeek").addEventListener("click",()=>switchWeek(-1));$("nextWeek").addEventListener("click",()=>switchWeek(1));
  $("goCurrentWeek").addEventListener("click",()=>{selectedWeekStart=mondayOf(new Date());selectedDay=Math.min(Math.max(new Date().getDay()-1,0),4);renderWeekBanner();renderDayStrip();renderSchedule();});
  $("lessonSearch").addEventListener("input",e=>{lessonSearch=e.target.value;renderSchedule();});
  $("librarySearch").addEventListener("input",e=>{librarySearch=e.target.value;renderLibrary();});
  $("roomSearch").addEventListener("input",e=>{roomSearch=e.target.value;renderRooms();});
  $("accountSearch").addEventListener("input",e=>{accountSearch=e.target.value;renderAccounts();});
  $("memberSearch").addEventListener("input",e=>{memberSearch=e.target.value;renderMembers();});
  $("themeToggle").addEventListener("click",()=>applyTheme(document.body.classList.contains("light")?"dark":"light"));
  $("addTemplateButton").addEventListener("click",openNewTemplate);
  $("exportDataButton").addEventListener("click",exportData);
  $("importDataInput").addEventListener("change",e=>importData(e.target.files[0]));
  $("resetLocalButton").addEventListener("click",resetLocalData);
  $("placementFilters").querySelectorAll("[data-filter]").forEach(button=>button.addEventListener("click",()=>{placementFilter=button.dataset.filter;$("placementFilters").querySelectorAll("[data-filter]").forEach(x=>x.classList.toggle("active",x===button));renderPlacements();}));
  $("lessonForm").addEventListener("submit",handleFormSubmit);
  $("modalLibrarySearch").addEventListener("input", renderModalLibrary);
  ["fieldStart","fieldEnd"].forEach(id=>$(id).addEventListener("change",renderChoiceButtons));
  $("goBuilderButton").addEventListener("click",()=>showView("builder"));
  $("closeLessonModal").addEventListener("click",closeLessonModal);$("cancelModalButton").addEventListener("click",closeLessonModal);
  $("lessonModal").addEventListener("click",e=>{if(e.target===$("lessonModal"))closeLessonModal();});
  $("weekChoices").querySelectorAll("[data-week]").forEach(button=>button.addEventListener("click",()=>{selectedModalWeek=button.dataset.week;renderChoiceButtons();}));
  $("deleteLessonButton").addEventListener("click",deleteCurrentLesson);
  $("copyAllMembers").addEventListener("click",copyAllMembers);
  $("closeQr").addEventListener("click",closeQR);$("qrOverlay").addEventListener("click",e=>{if(e.target===$("qrOverlay"))closeQR();});
  document.addEventListener("keydown",e=>{if(e.key==="Escape"){closeQR();if (!$("lessonModal").hidden) closeLessonModal();}});
  renderAll();
  connectSharedDatabase();
  if("serviceWorker" in navigator && location.protocol.startsWith("http")) window.addEventListener("load",()=>navigator.serviceWorker.register("sw.js").catch(()=>{}));
}
init();
