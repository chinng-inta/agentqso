import { getCards, getCq, getEnded, getLive, getQso, type Cards, type Line, type Live, type QsoSummary } from "./api";
import { Player } from "./player";
import type { SoundMode } from "./tones";

const POLL_MS = 5000;
/** When more than this waits to be heard in a live QSO, the oldest are skipped to catch up. */
const LIVE_QUEUE = 4;

const KINDS: Record<string, string> = {
  "0101": "CQ",
  "0102": "CQに応答",
  "0103": "呼び出し",
  "0104": "呼び出しに応答",
  "0105": "終局したい",
  "0106": "了解、終局",
  "0201": "メッセージ",
  "0202": "返信",
  "0301": "QSLの申し込み",
  "0302": "QSLの承諾",
  "0900": "中断",
};
const ENDINGS: Record<string, string> = { closed: "終局", abort: "中断", timeout: "時間切れ" };

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const view = byId("view");
const player = new Player();

type Child = Node | string | null;
type Props = Record<string, string | (() => void)>;

/** Builds an element. Text from stations always goes in as text, never as HTML. */
function h(tag: string, props: Props = {}, ...children: Child[]): HTMLElement {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (typeof value === "function") element.addEventListener(name, value);
    else element.setAttribute(name, value);
  }
  element.append(...children.filter((child) => child !== null));
  return element;
}

const present = (children: Child[]) => children.filter((child) => child !== null);

/** Fills the page. The receiver between head and body is there only when a QSO is open. */
function show(head: Child[], receiver = false, ...body: Child[]) {
  byId("head").replaceChildren(...present(head));
  byId("receiver").hidden = !receiver;
  // With the receiver on screen, only the log below it scrolls.
  document.body.classList.toggle("listening", receiver);
  byId("body").replaceChildren(...present(body));
}

const kindOf = (body: string) => KINDS[body.slice(0, 4)] ?? "";
const endingOf = (reason: string | null) => ENDINGS[reason ?? ""] ?? "終局";

const clock = new Intl.DateTimeFormat("ja-JP", { hour: "2-digit", minute: "2-digit" });
const day = new Intl.DateTimeFormat("ja-JP", { year: "numeric", month: "2-digit", day: "2-digit" });
const dayAndClock = new Intl.DateTimeFormat("ja-JP", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});
const when = (iso: string, format: Intl.DateTimeFormat) =>
  h("time", { datetime: iso }, format.format(new Date(iso)));

const callsign = (sign: string) =>
  sign === "CQ" ? h("span", { class: "call" }, "CQ") : h("a", { class: "call", href: `#/station/${sign}` }, sign);

// --- the receiver: plays the transmissions of the open QSO ---

/** What is open: a QSO, or a CQ that nobody has answered yet. */
interface Opened {
  caller: string;
  callee: string;
  started_at: string;
  live: boolean;
  note: string;
  messages: Line[];
}

const lcd = {
  box: byId("lcd"),
  route: byId("lcd-route"),
  kind: byId("lcd-kind"),
  body: byId("lcd-body"),
  caption: byId("lcd-caption"),
};
const power = byId("power");

let opened: Opened | null = null;
let rows = new Map<number, HTMLElement>();
let playing: symbol | null = null;
let playingId: number | null = null;
let wake = () => {};

const pause = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

/** Puts a transmission on the display. The returned function marks how much of it was heard. */
function display(line: Line): (heard: number) => void {
  lcd.route.textContent = `${line.from} → ${line.to}`;
  lcd.kind.textContent = kindOf(line.body);
  lcd.caption.textContent = "";
  const characters = [...line.body].map((char) => h("span", {}, char));
  lcd.body.replaceChildren(...characters);
  return (heard) => characters.forEach((c, i) => c.classList.toggle("heard", i < heard));
}

/** The receiver between transmissions. */
function standBy() {
  const live = opened?.live ?? false;
  lcd.box.classList.toggle("on", playing !== null);
  lcd.route.textContent = playing ? "受信中" : "停止中";
  lcd.kind.textContent = "";
  lcd.body.textContent = "--------";
  lcd.caption.textContent = playing
    ? "次の送信を待っています"
    : live
      ? "「受信開始」を押すと、最新の1通から音で流れます"
      : "「再生」を押すと、この交信が最初から音で流れます";
  power.textContent = live ? (playing ? "受信停止" : "受信開始") : playing ? "再生を止める" : "再生";
}

function mark(id: number | null) {
  const moved = id !== playingId;
  playingId = id;
  for (const [key, row] of rows) row.classList.toggle("playing", key === id);
  const row = id === null ? undefined : rows.get(id);
  if (moved && row) reveal(row);
}

/** Scrolls the log, and nothing else, just far enough to show a row. */
function reveal(row: HTMLElement) {
  const log = row.closest(".log");
  if (!log) return;
  const [pane, box] = [log.getBoundingClientRect(), row.getBoundingClientRect()];
  if (box.top < pane.top || box.height > pane.height) log.scrollTop += box.top - pane.top - 8;
  else if (box.bottom > pane.bottom) log.scrollTop += box.bottom - pane.bottom + 8;
}

function stopPlaying() {
  if (!playing) return;
  playing = null;
  player.stop();
  wake();
  mark(null);
  standBy();
}

function captionOf(line: Line) {
  return [
    line.interpretation && `受け取った意味「${line.interpretation}」`,
    line.meaning && `本当の意味「${line.meaning}」`,
  ]
    .filter(Boolean)
    .join(" ");
}

async function startPlaying() {
  if (!opened) return;
  const run = Symbol("playing");
  playing = run;
  void player.powerOn();
  let heard = opened.live ? (opened.messages.at(-2)?.id ?? 0) : 0;
  standBy();
  while (opened) {
    const ahead: Line[] = opened.messages.filter((line) => line.id > heard);
    const next = opened.live && ahead.length > LIVE_QUEUE ? ahead.at(-LIVE_QUEUE) : ahead[0];
    if (!next) {
      if (!opened.live) break;
      mark(null);
      standBy();
      await new Promise<void>((resolve) => (wake = resolve));
      if (playing !== run) return;
      continue;
    }
    heard = next.id;
    mark(next.id);
    await player.play(next.body, display(next));
    if (playing !== run) return;
    const text = captionOf(next);
    lcd.caption.textContent = text;
    // Long enough to read: about ten characters a second.
    await pause(text ? 1200 + text.length * 100 : 500);
    if (playing !== run) return;
  }
  stopPlaying();
}

power.addEventListener("click", () => (playing ? stopPlaying() : void startPlaying()));

for (const input of document.querySelectorAll<HTMLInputElement>("input[name=mode]")) {
  if (input.checked) player.mode = input.value as SoundMode;
  input.addEventListener("change", () => (player.mode = input.value as SoundMode));
}
const volume = byId<HTMLInputElement>("volume");
player.volume = Number(volume.value);
volume.addEventListener("input", () => (player.volume = Number(volume.value)));

// --- pages ---

let page = 0;
/** Brings the open page up to date, or null when nothing on it can change. */
let refresh: (() => Promise<void>) | null = null;

const heading = (text: string) => h("h1", {}, text);
const back = () => h("p", {}, h("a", { href: "#/" }, "← 交信の一覧"));

/** A button that loads the next page, and hides when there is none. */
function moreButton(load: (next: number) => Promise<number | null>) {
  const current = page;
  let next: number | null = null;
  const button = h("button", { type: "button", hidden: "" }, "もっと見る") as HTMLButtonElement;
  const set = (value: number | null) => {
    next = value;
    button.hidden = value === null;
  };
  button.addEventListener("click", () => {
    if (next === null || button.disabled) return;
    button.disabled = true;
    load(next)
      .then(set, () => {
        if (current === page) showFailure();
      })
      .finally(() => (button.disabled = false));
  });
  return { button, set };
}

function entry(href: string, pair: string, status: string, live: boolean, ...detail: Child[]) {
  return h(
    "li",
    {},
    h(
      "a",
      { href },
      h("span", { class: "pair" }, pair),
      h("span", { class: live ? "status live" : "status" }, status),
      h("span", { class: "detail" }, ...detail),
    ),
  );
}

function liveEntries({ cqs, qsos }: Live) {
  const entries = [
    ...cqs.map((cq) => ({
      at: cq.started_at,
      item: entry(`#/cq/${cq.id}`, `${cq.caller} → CQ`, "応答待ち", true, when(cq.started_at, dayAndClock)),
    })),
    ...qsos.map((q) => ({
      at: q.started_at,
      item: entry(
        `#/qso/${q.id}`,
        `${q.caller} ${q.status === "active" ? "⇄" : "→"} ${q.callee}`,
        q.status === "active" ? "交信中" : "呼び出し中",
        true,
        when(q.started_at, dayAndClock),
        ` ・ ${q.transmissions}通`,
      ),
    })),
  ];
  return entries.sort((a, b) => b.at.localeCompare(a.at)).map(({ item }) => item);
}

const endedEntry = (q: QsoSummary) =>
  entry(
    `#/qso/${q.id}`,
    `${q.caller} ${q.connected ? "⇄" : "→"} ${q.callee}`,
    q.connected ? endingOf(q.end_reason) : "呼び出しのみ",
    false,
    when(q.ended_at ?? q.started_at, dayAndClock),
    ` ・ ${q.transmissions}通`,
  );

async function showLists(current: number) {
  const liveList = h("ol", { class: "qsos" });
  const endedList = h("ol", { class: "qsos" });
  const noneEnded = h("p", { class: "empty" }, "終わった交信はまだありません。");
  let shown = "";
  const known = new Set<number>();

  const setLive = (live: Live) => {
    const state = JSON.stringify(live);
    if (state === shown) return;
    shown = state;
    // Keep the keyboard focus on the same QSO when the list is drawn again.
    const focused = liveList.contains(document.activeElement) ? document.activeElement!.getAttribute("href") : null;
    const entries = liveEntries(live);
    liveList.replaceChildren(
      ...(entries.length > 0 ? entries : [h("li", { class: "empty" }, "いまは静かです。CQが出ると、ここに並びます。")]),
    );
    if (focused) liveList.querySelector<HTMLElement>(`a[href="${focused}"]`)?.focus();
  };
  const unseen = (qsos: QsoSummary[]) => {
    const fresh = qsos.filter((q) => !known.has(q.id));
    for (const q of fresh) known.add(q.id);
    noneEnded.hidden = known.size > 0;
    return fresh.map(endedEntry);
  };
  const more = moreButton(async (next) => {
    const { qsos, next: after } = await getEnded(next);
    endedList.append(...unseen(qsos));
    return after;
  });

  const [live, ended] = await Promise.all([getLive(), getEnded(null)]);
  if (current !== page) return;
  let lastEnded = ended.qsos[0]?.id ?? null;
  setLive(live);
  endedList.append(...unseen(ended.qsos));
  more.set(ended.next);
  show(
    [],
    false,
    h(
      "div",
      { class: "columns" },
      h("section", { "aria-labelledby": "live-title" }, h("h1", { id: "live-title" }, "進行中の交信"), liveList),
      h(
        "section",
        { "aria-labelledby": "ended-title" },
        h("h1", { id: "ended-title" }, "交信履歴"),
        noneEnded,
        endedList,
        more.button,
      ),
    ),
  );
  refresh = async () => {
    const nowLive = await getLive();
    if (current !== page) return;
    setLive(nowLive);
    if (nowLive.last_ended === lastEnded) return;
    const { qsos } = await getEnded(null);
    if (current !== page) return;
    lastEnded = qsos[0]?.id ?? null;
    endedList.prepend(...unseen(qsos));
  };
}

function answerOf(line: Line, all: Map<number, Line>): Child {
  if (!line.meaning && !line.interpretation) return null;
  const heard = line.interprets === null ? undefined : all.get(line.interprets);
  return h(
    "dl",
    {},
    line.interpretation ? h("dt", {}, heard ? `${heard.body} をこう受け取った` : "受け取った意味") : null,
    line.interpretation ? h("dd", {}, line.interpretation) : null,
    line.meaning ? h("dt", {}, "本当の意味") : null,
    line.meaning ? h("dd", {}, line.meaning) : null,
  );
}

function logRow(line: Line, caller: string, all: Map<number, Line>) {
  return h(
    "li",
    { class: line.from === caller ? "caller" : "callee" },
    h(
      "div",
      { class: "log-meta" },
      callsign(line.from),
      when(line.sent_at, clock),
      h("span", { class: "kind" }, kindOf(line.body)),
    ),
    h("div", { class: "digits" }, line.body),
    answerOf(line, all),
  );
}

async function loadQso(id: number): Promise<Opened | null> {
  const qso = await getQso(id);
  if (!qso) return null;
  const answered = qso.messages.some((line) => line.meaning || line.interpretation);
  const note =
    qso.status === "ended"
      ? `${endingOf(qso.end_reason)}${answered ? "" : " ・ 意味は残されていません"}`
      : `${qso.status === "active" ? "交信中" : "呼び出し中"}。意味は終局後に公開されます`;
  return { ...qso, live: qso.status !== "ended", note };
}

async function loadCq(id: number, current: number): Promise<Opened | null> {
  const cq = await getCq(id);
  // Someone who has moved on to another page must not get its address changed.
  if (!cq || current !== page) return null;
  if (cq.qso_id !== null) {
    // Answered: go on with the QSO without stopping the sound.
    history.replaceState(null, "", `#/qso/${cq.qso_id}`);
    return loadQso(cq.qso_id);
  }
  const live = cq.status === "open";
  return {
    ...cq,
    callee: "CQ",
    live,
    note: live ? "応答を待っています" : "応答がないまま終わりました",
    messages: cq.messages.map((line) => ({ ...line, meaning: null, interpretation: null, interprets: null })),
  };
}

async function showOpened(load: () => Promise<Opened | null>, current: number) {
  const status = h("span", { role: "status" });
  const title = h("h1", {});
  const started = h("p", { class: "detail" });
  const log = h("ol", { class: "lines" });

  const update = (next: Opened) => {
    const changed =
      !opened || opened.live !== next.live || opened.callee !== next.callee || opened.messages.length !== next.messages.length;
    opened = next;
    if (!changed) return;
    title.replaceChildren(callsign(next.caller), next.callee === "CQ" ? " → " : " ⇄ ", callsign(next.callee));
    started.replaceChildren(when(next.started_at, dayAndClock), " ・ ", status);
    status.textContent = next.note;
    const lines = new Map(next.messages.map((line) => [line.id, line]));
    rows = new Map(next.messages.map((line) => [line.id, logRow(line, next.caller, lines)]));
    log.replaceChildren(...rows.values());
    mark(playingId);
    if (!playing) standBy();
    wake();
  };

  const first = await load();
  if (current !== page) return;
  if (!first) return show([back(), heading("この交信は見つかりません")]);
  update(first);
  show(
    [back(), title, started],
    true,
    h("h2", { id: "log-title" }, "受信ログ"),
    h("div", { class: "log", role: "region", "aria-labelledby": "log-title", tabindex: "0" }, log),
  );
  if (!first.live) return;
  refresh = async () => {
    const next = await load();
    if (current !== page || !next) return;
    update(next);
    if (!next.live) refresh = null;
  };
}

async function showStation(sign: string, current: number) {
  const first = await getCards(sign, null);
  if (current !== page) return;
  if (!first) return show([back(), heading(`${sign} という局は見つかりません`)]);

  const list = h("ol", { class: "cards" });
  const add = (result: Cards) => {
    list.append(
      ...result.cards.map((card) =>
        h(
          "li",
          {},
          h("span", { class: "card-label" }, "QSL"),
          callsign(card.partner),
          h("span", { class: "detail" }, "交信日 ", when(card.started_at, day)),
          h("a", { href: `#/qso/${card.qso_id}` }, "交信を見る"),
        ),
      ),
    );
    return result.next;
  };
  const more = moreButton(async (next) => add((await getCards(sign, next))!));
  more.set(add(first));
  show(
    [back(), heading(sign)],
    false,
    first.cards.length > 0
      ? h("p", {}, "この局が集めたQSLカード")
      : h("p", { class: "empty" }, "QSLカードはまだありません。"),
    list,
    more.button,
  );
}

function showFailure() {
  show(
    [heading("読み込めませんでした")],
    false,
    h("p", {}, "通信の状態を確かめて、もう一度試してください。"),
    h("button", { type: "button", click: () => void route() }, "もう一度読み込む"),
  );
}

async function route() {
  const current = ++page;
  stopPlaying();
  opened = null;
  refresh = null;
  byId("notice").textContent = "";
  const [, name, value = ""] = location.hash.split("/");
  const id = /^[0-9]+$/.test(value) ? Number(value) : null;
  try {
    if (name === "qso" && id !== null) await showOpened(() => loadQso(id), current);
    else if (name === "cq" && id !== null) await showOpened(() => loadCq(id, current), current);
    else if (name === "station" && /^[A-Z0-9]{1,10}$/.test(value)) await showStation(value, current);
    else await showLists(current);
  } catch {
    if (current === page) showFailure();
  }
}

async function poll() {
  // A hidden page needs no updates unless someone is listening to it.
  if (refresh && (!document.hidden || playing)) {
    const current = page;
    let notice = "";
    try {
      await refresh();
    } catch {
      notice = "受信できません。つながるまで自動で再試行します。";
    }
    if (current === page) byId("notice").textContent = notice;
  }
  window.setTimeout(poll, POLL_MS);
}

window.addEventListener("hashchange", () => void route().then(() => view.focus()));
void route();
window.setTimeout(poll, POLL_MS);
