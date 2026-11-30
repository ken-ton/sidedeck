import { canToggle, showsGraph, toggledFace, type Action, type ButtonSize, type DeckButton, type DeckData, type Icon, type InfoKind, type Stats } from "./deck";

export type RemoteFace = { label: string; icon: Icon; color: string | null };

export type RemoteButton = {
  id: string;
  slot: number;
  size?: ButtonSize;
  face: RemoteFace;
  /** トグルがオンのときの見た目 */
  onFace?: RemoteFace;
  /** 開くフォルダの id。端末の中だけでページを移る */
  folder?: string;
  disabled?: boolean;
  calendar?: boolean;
  /** 押している間に意味があるので、スクロールより優先する */
  hold?: boolean;
  graph?: InfoKind;
};

export type RemotePage = { id: string; name: string; folder: boolean; buttons: RemoteButton[] };

export type RemoteLayout = { columns: number; rows: number; monoEmoji: boolean; autoSwitch: boolean; pages: RemotePage[] };

export type RemoteButtonState = {
  cls: string;
  on?: boolean;
  sub?: string | null;
  title?: string | null;
  icon?: string | null;
  /** title の各行を表に並べる */
  table?: boolean;
};

/** 使用率の履歴を送るときの鍵。ボタンの id とは重ならない */
export const HISTORY_KEY = "$history";

/** 前面のアプリに合わせたページの id。なければ null */
export const AUTO_PAGE_KEY = "$auto";

export type RemotePatch = Record<string, RemoteButtonState | Stats[] | string | null>;

export type ServerMessage =
  | { type: "layout"; layout: RemoteLayout }
  | { type: "state"; patch: RemotePatch }
  | { type: "toast"; message: string }
  | { type: "unauthorized" }
  | { type: "pong" };

export type RemoteInput = { client: number; type: "down" | "up" | "cancel" | "gone"; id: string };

/** PC の画面に開くものや PC のマイクで話すものは、端末からは使えない */
export const remoteUnsupported = (a: Action) => ["system_panel", "calendar", "assistant"].includes(a.type);

const faceOf = ({ label, icon, color }: DeckButton): RemoteFace => ({ label, icon, color });

/** 操作の中身（定型文やパスなど）やパスワードは含めない */
export function remoteLayout(deck: DeckData): RemoteLayout {
  return {
    columns: deck.columns,
    rows: deck.rows,
    monoEmoji: !!deck.monoEmoji,
    autoSwitch: deck.autoSwitch !== false && deck.pages.some((p) => !p.folder && !!p.apps?.length),
    pages: deck.pages.map((p) => ({
      id: p.id,
      name: p.name,
      folder: p.folder,
      buttons: p.buttons.map((b) => ({
        id: b.id,
        slot: b.slot,
        size: b.size,
        face: faceOf(b),
        onFace: b.toggle && canToggle(b.action) ? faceOf(toggledFace(b)) : undefined,
        folder: b.action.type === "page" ? b.action.pageId : undefined,
        disabled: b.noRemote || remoteUnsupported(b.action) || undefined,
        calendar: b.action.type === "calendar" || undefined,
        hold: !!b.hold || b.action.type === "midi" || b.action.type === "plugin" || undefined,
        graph: showsGraph(b) ? b.info : undefined,
      })),
    })),
  };
}
