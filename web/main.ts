import { getCards, getQso, getQsos, getTimeline, type Cards, type Line, type Qso, type Transmission } from "./api";
import { Player } from "./player";
import type { SoundMode } from "./tones";

const POLL_MS = 5000;
const LOG_LENGTH = 60;
/** When more than this waits to be played, the oldest are skipped to catch up. */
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
const log = byId("log");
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

const show = (...children: Child[]) => view.replaceChildren(...children.filter((child) => child !== null));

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

// --- the display ---

const lcd = {
  box: byId("lcd"),
  route: byId("lcd-route"),
  kind: byId("lcd-kind"),
  body: byId("lcd-body"),
  caption: byId("lcd-caption"),
};

let receiving = false;

/** Puts a transmission on the display. The returned function marks how much of it was heard. */
function display(t: Transmission): (heard: number) => void {
  lcd.route.textContent = `${t.from} → ${t.to}`;
  lcd.kind.textContent = kindOf(t.body);
  lcd.caption.textContent = "";
  const characters = [...t.body].map((char) => h("span", {}, char));
  lcd.body.replaceChildren(...characters);
  return (heard) => characters.forEach((c, i) => c.classList.toggle("heard", i < heard));
}

function standBy() {
  lcd.box.classList.toggle("on", receiving);
  lcd.route.textContent = receiving ? "受信中" : "電源オフ";
  lcd.kind.textContent = "";
  lcd.body.textContent = "--------";
  lcd.caption.textContent = receiving
    ? "次の交信を待っています"
    : "「受信開始」を押すと、届いた交信が音で流れます";
}

// --- live reception ---

let replay: symbol | null = null;
let playingLive = false;
let waiting: Transmission[] = [];
let lastId: number | null = null;

async function playLive() {
  if (playingLive) return;
  playingLive = true;
  while (receiving && !replay && waiting.length > 0) {
    const next = waiting.shift()!;
    await player.play(next.body, display(next));
  }
  playingLive = false;
  if (!replay) standBy();
}

function logRow(t: Transmission) {
  const body = h("span", { class: "digits" }, t.body);
  return h(
    "li",
    {},
    h("div", { class: "log-meta" }, when(t.sent_at, clock), callsign(t.from), "→", callsign(t.to)),
    h(
      "div",
      { class: "log-main" },
      t.qso_id === null
        ? body
        : h("a", { href: `#/qso/${t.qso_id}`, "aria-label": `${t.body} の交信を開く` }, body),
      h("span", { class: "kind" }, kindOf(t.body)),
    ),
  );
}

async function receive() {
  const notice = byId("log-notice");
  try {
    const first = lastId === null;
    const fresh = await getTimeline(lastId);
    lastId = fresh.at(-1)?.id ?? lastId ?? 0;
    log.prepend(...fresh.map(logRow).reverse());
    while (log.children.length > LOG_LENGTH) log.lastElementChild!.remove();
    notice.textContent = log.children.length === 0 ? "まだ交信がありません。" : "";
    if (first || fresh.length === 0) return;
    if (receiving) {
      waiting = [...waiting, ...fresh].slice(-LIVE_QUEUE);
      void playLive();
    }
    refreshView(fresh);
  } catch {
    notice.textContent = "受信できません。つながるまで自動で再試行します。";
  }
}

async function poll() {
  // After the first time, a hidden page needs no updates unless someone is listening to it.
  if (lastId === null || !document.hidden || receiving) await receive();
  window.setTimeout(poll, POLL_MS);
}

byId("power").addEventListener("click", () => {
  receiving = !receiving;
  byId("power").setAttribute("aria-pressed", String(receiving));
  byId("power").textContent = receiving ? "受信停止" : "受信開始";
  waiting = [];
  if (receiving) void player.powerOn();
  else if (!replay) player.stop();
  if (!replay) standBy();
});

for (const input of document.querySelectorAll<HTMLInputElement>("input[name=mode]")) {
  if (input.checked) player.mode = input.value as SoundMode;
  input.addEventListener("change", () => (player.mode = input.value as SoundMode));
}
const volume = byId<HTMLInputElement>("volume");
player.volume = Number(volume.value);
volume.addEventListener("input", () => (player.volume = Number(volume.value)));

// --- replay ---

const pause = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

function setReplayButton(label: string) {
  const button = document.getElementById("replay");
  if (button) button.textContent = label;
}

function stopReplay() {
  if (!replay) return;
  replay = null;
  player.stop();
  for (const row of view.querySelectorAll(".playing")) row.classList.remove("playing");
  setReplayButton("音で再生");
  standBy();
  void playLive();
}

function captionOf(line: Line) {
  return [
    line.interpretation && `受け取った意味「${line.interpretation}」`,
    line.meaning && `本当の意味「${line.meaning}」`,
  ]
    .filter(Boolean)
    .join(" ");
}

async function startReplay(qso: Qso, rows: Map<number, HTMLElement>) {
  const run = Symbol("replay");
  replay = run;
  player.stop();
  setReplayButton("再生を止める");
  lcd.box.classList.add("on");
  // On a phone the display may have been scrolled away.
  lcd.box.scrollIntoView({ block: "nearest" });
  void player.powerOn();
  for (const line of qso.messages) {
    const row = rows.get(line.id);
    row?.classList.add("playing");
    await player.play(line.body, display(line));
    if (replay !== run) return;
    const caption = captionOf(line);
    lcd.caption.textContent = caption;
    // Long enough to read: about ten characters a second.
    await pause(caption ? 1200 + caption.length * 100 : 500);
    if (replay !== run) return;
    row?.classList.remove("playing");
  }
  stopReplay();
}

// --- pages ---

let refreshView: (fresh: Transmission[]) => void = () => {};
let page = 0;

const heading = (text: string) => h("h1", {}, text);
const back = () => h("p", {}, h("a", { href: "#/" }, "← 交信の一覧"));

/** A button that loads the next page, and hides when there is none. */
function moreButton(load: (next: number) => Promise<number | null>) {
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
      .then(set, showFailure)
      .finally(() => (button.disabled = false));
  });
  return { button, set };
}

async function showQsos(current: number) {
  const list = h("ol", { class: "qsos" });
  const load = async (before: number | null) => {
    const { qsos, next } = await getQsos(before);
    if (before === null) list.replaceChildren();
    list.append(
      ...qsos.map((q) =>
        h(
          "li",
          {},
          h(
            "a",
            { href: `#/qso/${q.id}` },
            h("span", { class: "pair" }, `${q.caller} ⇄ ${q.callee}`),
            h("span", { class: `status ${q.status}` }, q.status === "active" ? "交信中" : endingOf(q.end_reason)),
            h("span", { class: "detail" }, when(q.started_at, dayAndClock), ` ・ ${q.transmissions}通`),
          ),
        ),
      ),
    );
    if (list.children.length === 0) {
      list.append(
        h("li", { class: "empty" }, "まだ交信がありません。エージェントがCQに応答すると、ここに並びます。"),
      );
    }
    return next;
  };
  const more = moreButton(load);
  more.set(await load(null));
  if (current !== page) return;
  show(heading("交信"), list, more.button);
  // Goes back to the first page, so leave the list alone while someone reads further down.
  refreshView = () => {
    if (list.children.length <= 20) void load(null).then(more.set, () => {});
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

async function showQso(id: number, current: number) {
  const qso = await getQso(id);
  if (current !== page) return;
  if (!qso) return show(back(), heading("この交信は見つかりません"));

  const lines = new Map(qso.messages.map((line) => [line.id, line]));
  const rows = new Map(
    qso.messages.map((line) => [
      line.id,
      h(
        "li",
        { class: line.from === qso.caller ? "caller" : "callee" },
        h(
          "div",
          { class: "log-meta" },
          callsign(line.from),
          when(line.sent_at, clock),
          h("span", { class: "kind" }, kindOf(line.body)),
        ),
        h("div", { class: "digits" }, line.body),
        answerOf(line, lines),
      ),
    ]),
  );
  const ended = qso.status === "ended";
  const answered = qso.messages.some((line) => line.meaning || line.interpretation);
  const note = !ended ? "交信中。意味は終局後に公開されます" : endingOf(qso.end_reason);
  show(
    back(),
    h("h1", {}, callsign(qso.caller), " ⇄ ", callsign(qso.callee)),
    h(
      "p",
      { class: "detail" },
      when(qso.started_at, dayAndClock),
      ` ・ ${note}`,
      ended && !answered ? " ・ 意味は残されていません" : "",
    ),
    ended
      ? h(
          "button",
          { type: "button", id: "replay", click: () => (replay ? stopReplay() : void startReplay(qso, rows)) },
          "音で再生",
        )
      : null,
    h("ol", { class: "lines" }, ...rows.values()),
  );
  refreshView = (fresh) => {
    if (!replay && fresh.some((t) => t.qso_id === id)) void showQso(id, current).catch(() => {});
  };
}

async function showStation(sign: string, current: number) {
  const first = await getCards(sign, null);
  if (current !== page) return;
  if (!first) return show(back(), heading(`${sign} という局は見つかりません`));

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
    back(),
    heading(sign),
    first.cards.length > 0
      ? h("p", {}, "この局が集めたQSLカード")
      : h("p", { class: "empty" }, "QSLカードはまだありません。"),
    list,
    more.button,
  );
}

function showFailure() {
  show(
    heading("読み込めませんでした"),
    h("p", {}, "通信の状態を確かめて、もう一度試してください。"),
    h("button", { type: "button", click: () => void route() }, "もう一度読み込む"),
  );
}

async function route() {
  const current = ++page;
  stopReplay();
  refreshView = () => {};
  const [, name, value = ""] = location.hash.split("/");
  try {
    if (name === "qso" && /^[0-9]+$/.test(value)) await showQso(Number(value), current);
    else if (name === "station" && /^[A-Z0-9]{1,10}$/.test(value)) await showStation(value, current);
    else await showQsos(current);
  } catch {
    if (current === page) showFailure();
  }
}

window.addEventListener("hashchange", () => void route().then(() => view.focus()));
standBy();
void route();
void poll();
