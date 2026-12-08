// hark's own components, built on tui's primitive contract: a scrolling pane of styled rows,
// clickable spots (footer keys, the back-to-live hint), and a row of dialog buttons.
import { definePrimitive, scrollByKey, text, widthOf } from "tui";

/** Draws one row of spans ({ text, style }) from x, clipped to `clip`. Returns the column after it. */
export function drawSpans(frame, x, y, spans, clip) {
  for (const span of spans) x = text(frame, x, y, span.text, span.style, clip);
  return x;
}

export const spansWidth = (spans) => spans.reduce((sum, span) => sum + widthOf(span.text), 0);

const SCROLL_KEYS = new Set(["up", "down", "pageup", "pagedown", "home", "end"]);
const WHEEL_ROWS = 3;

/**
 * Rows taller than their view: a transcript or the notes panel. The owner keeps where it is:
 * `offset` is the first row in view, or null to follow the end (from `anchor`, when that's
 * earlier). `onScroll(offset | null)` hears every scroll, null once it's back at the end.
 * The arrows, j k, the page keys, g and G (Home and End) scroll it while it has the focus; the
 * wheel scrolls it under the pointer, and a click on a row calls `onRowPress(index)`.
 * Space is left to the app (it pauses a recording), so it doesn't page. With `track`, the
 * bar's track shows even when everything fits.
 */
export const Pane = definePrimitive({
  name: "pane",
  state: () => ({ rows: 0 }),
  api: (context, state) => {
    const total = () => context.props().lines?.length ?? 0;
    const most = () => Math.max(0, total() - state.rows);
    /** Where the view sits while it follows: the end, or the anchor when that's earlier. */
    const followAt = () => Math.min(most(), Math.max(0, context.props().anchor ?? Infinity));
    /** The first row in view. */
    function offset() {
      const given = context.props().offset;
      if (given == null) return followAt();
      return Math.max(0, Math.min(most(), given));
    }
    /**
     * Scroll to a row. It follows again (null) where following would put it, or with `follow`
     * (G, End); anywhere else it stays put. Past an anchor, the end isn't where it follows, so
     * reaching the end there mustn't become null: the view would jump back to the anchor.
     */
    function scrollTo(next, { follow = false } = {}) {
      const to = Math.max(0, Math.min(most(), next));
      context.props().onScroll?.(follow || to === followAt() ? null : to);
      context.redraw();
      return true;
    }
    return {
      total,
      offset,
      scrollTo,
      isAtEnd: () => offset() >= most(),
      /** What a key does to the view. True when the key is one that scrolls. */
      scroll(key) {
        const ch = key.name === "char" && !key.ctrl && !key.alt ? key.text : "";
        if (ch === "j") return scrollTo(offset() + 1);
        if (ch === "k") return scrollTo(offset() - 1);
        if (ch === "g") return scrollTo(0);
        if (ch === "G" || key.name === "end") return scrollTo(Infinity, { follow: true });
        if (!SCROLL_KEYS.has(key.name) && !(key.ctrl && (key.text === "n" || key.text === "p"))) return false;
        const next = scrollByKey(offset(), key, state.rows, total());
        return next === null ? false : scrollTo(next);
      },
    };
  },
  agent: (root) => ({
    state: { offset: root.api.offset(), rows: root.state.rows, total: root.api.total() },
    items: [],
    actions: {
      scrollTo: (args) => {
        const offset = Number(args[0]);
        if (!Number.isFinite(offset)) return `"${args[0] ?? ""}" isn't a row`;
        root.api.scrollTo(offset);
        return "";
      },
      scrollToEnd: () => {
        root.api.scrollTo(Infinity, { follow: true });
        return "";
      },
    },
  }),
  slots: (slot, Root) => {
    const Viewport = slot("viewport", {
      focusable: true,
      keys: (key, view) => view.api.scroll(key),
      mouse: (key, view) => {
        const { action, button, y } = key.mouse;
        if (action === "scroll-up" || action === "scroll-down") {
          view.api.scrollTo(view.api.offset() + (action === "scroll-up" ? -WHEEL_ROWS : WHEEL_ROWS));
          return true;
        }
        if (action === "press" && button === "left") {
          const row = view.api.offset() + (y - view.rect.y);
          if (row >= 0 && row < view.api.total()) view.props.onRowPress?.(row);
          return true;
        }
        return false;
      },
      decorate: (view) => {
        const { rect } = view;
        const total = view.api.total();
        view.state.rows = rect.rows;
        const overflows = total > rect.rows;
        if ((!overflows && !view.props.track) || rect.columns < 3) return rect;
        // A bar on the right: a track, and a thumb as tall as the share in view. With `track`,
        // the track is drawn even when everything fits: it's the line beside the pane.
        const most = Math.max(1, total - rect.rows);
        const thumb = overflows ? Math.max(1, Math.round((rect.rows * rect.rows) / total)) : 0;
        const top = Math.round(((rect.rows - thumb) * view.api.offset()) / most);
        const x = rect.x + rect.columns - 1;
        const track = view.frame.styles.style(view.frame.theme.border);
        const bar = view.frame.styles.style(view.focused ? view.frame.theme.primary : view.frame.theme.muted);
        for (let row = 0; row < rect.rows; row++) {
          const inThumb = row >= top && row < top + thumb;
          text(view.frame, x, rect.y + row, inThumb ? "┃" : "│", inThumb ? bar : track, rect);
        }
        return { x: rect.x, y: rect.y, columns: rect.columns - 2, rows: rect.rows };
      },
      draw: (view) => {
        const lines = view.props.lines ?? [];
        const offset = view.api.offset();
        const { x, y, rows } = view.rect;
        for (let row = 0; row < rows && offset + row < lines.length; row++) {
          drawSpans(view.frame, x, y + row, lines[offset + row], view.rect);
        }
      },
    });
    return { Root, Viewport };
  },
});

/**
 * Spots that act when clicked, without taking the focus: the footer's keys and a pane's
 * title. `Spot(root, rect, body, { value, label })` calls `onPress(value)` on a click.
 */
export const Clickable = definePrimitive({
  name: "clickable",
  state: () => ({}),
  api: () => ({}),
  agent: (root) => {
    const values = root.core.drawn.length ? root.core.drawn : root.core.last;
    return {
      state: {},
      items: values.map((value) => ({ value, label: root.core.labels.get(value) ?? value })),
      actions: {
        click: (args) => {
          const value = args[0] ?? "";
          if (!values.includes(value)) return `no item "${value}"`;
          root.props.onPress?.(value);
          return "";
        },
      },
    };
  },
  slots: (slot, Root) => {
    const Spot = slot("spot", {
      press: (spot) => spot.props.onPress?.(spot.value),
      draw: (spot) => text(spot.frame, spot.rect.x, spot.rect.y, spot.label, 0, spot.rect),
    });
    return { Root, Spot };
  },
});

/**
 * A dialog's buttons, in a row: `[ Yes ]  [ No ]`. Left and Right move between them, Enter or
 * Space presses the one the keys are on, and a button's `key` (y, n) presses it from anywhere
 * in the row. `items` are `{ value, label, key?, primary? }`; `onPress(value)` hears a press.
 */
export const Buttons = definePrimitive({
  name: "buttons",
  state: () => ({ at: 0 }),
  api: (context, state) => {
    const items = () => context.props().items ?? [];
    const press = (value) => {
      context.props().onPress?.(value);
      return true;
    };
    return {
      items,
      press,
      current: () => items()[Math.min(state.at, items().length - 1)]?.value ?? "",
      keys(key) {
        const list = items();
        if (!list.length) return false;
        if (key.name === "left" || key.name === "right") {
          state.at = Math.max(0, Math.min(list.length - 1, state.at + (key.name === "left" ? -1 : 1)));
          context.redraw();
          return true;
        }
        if (key.name === "enter" || (key.name === "char" && key.text === " " && !key.ctrl)) {
          return key.alone !== false && press(list[Math.min(state.at, list.length - 1)].value);
        }
        if (key.name === "char" && !key.ctrl && !key.alt && key.alone !== false) {
          const hit = list.find((item) => item.key && item.key === key.text.toLowerCase());
          if (hit) return press(hit.value);
        }
        return false;
      },
    };
  },
  agent: (root) => ({
    state: {},
    items: root.api.items().map(({ value, label }) => ({ value, label })),
    actions: {
      click: (args) => {
        const value = args[0] ?? "";
        if (!root.api.items().some((item) => item.value === value)) return `no button "${value}"`;
        root.api.press(value);
        return "";
      },
    },
  }),
  slots: (slot, Root) => {
    const Button = slot("button", {
      press: (button) => button.api.press(button.value),
      draw: (button) => {
        const { frame } = button;
        const item = button.api.items().find((it) => it.value === button.value);
        const current = button.focusWithin && button.api.current() === button.value;
        const style = current ? frame.theme.highlight : {};
        const look = item?.primary ? frame.theme.primary : frame.theme.muted;
        text(frame, button.rect.x, button.rect.y, `[ ${button.label} ]`, { ...look, ...style }, button.rect);
      },
    });
    const Row = slot("row", {
      focusable: true,
      keys: (key, row) => row.api.keys(key),
      draw: (row) => {
        let x = row.rect.x;
        for (const item of row.api.items()) {
          const w = widthOf(`[ ${item.label} ]`);
          Button(row, { x, y: row.rect.y, columns: w, rows: 1 }, null, { value: item.value, label: item.label });
          x += w + 2;
        }
      },
    });
    return { Root, Row };
  },
});
