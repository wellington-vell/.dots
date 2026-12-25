// Opens a terminal over the tab, like Herdr's own `terminal.peek`, with the image strip inside it.
// The tab's strip is part of the layout, which every dialog covers, so the popup brings its own.
import { openOverlay, setShared, shared } from "herdr";

// Herdr only starts the floating blocks that layouts/hub.json declares, and draws one wherever its
// id appears. The layout has this one in a row of no height, so that it shows in the popup alone.
// (In a hidden row it would never start.)
export const POPUP_STRIP = "popup-image-strip";

// Whose images that is: a press on the strip takes the keyboard off the terminal, so focused() can't tell.
export const popupTerminal = () => shared("hub.peek.terminal");

export function peek(terminal) {
  if (!terminal) return null;
  setShared("hub.peek.terminal", terminal);
  return openOverlay({
    kind: "dialog",
    width: 0.8,
    height: 0.8,
    layout: {
      type: "column",
      children: [
        { type: "block", size: { px: 34 }, content: { mod: "peek", props: { terminal } } },
        {
          type: "row",
          floating: [{ id: POPUP_STRIP, content: { mod: "image-strip" }, edge: "right", align: "center" }],
          children: [{ type: "block", content: { terminal } }],
        },
      ],
    },
  });
}
