// A QR code over a game for spectators, for a phone to open the game with:
// to spectate it, or to play in it while it has room. ?qr=spectate or
// ?qr=play shows one from the start, as on a screen at a booth.

import { canJoin, link } from "./doomq.js";
import { qrSvg } from "./qr.js";

const KINDS = ["spectate", "play"];
const asked = new URLSearchParams(location.search).get("qr");
let kind = KINDS.includes(asked) ? asked : null;

// Where a phone goes for a game as listed, and as what, if anywhere
export function invitation(id, game, as = kind) {
  if (!as || !game) return null;
  if (as === "play" && canJoin(game)) return { as, href: link("./", { game: id }) };
  if (game.spectators === false) return null;
  return { as: "spectate", href: link("./", { game: id, spectate: 1 }) };
}

// Shows the QR code for a game in a figure, or hides the figure
export function invite(figure, id, game) {
  const invited = invitation(id, game);
  figure.hidden = !invited;
  if (!invited || figure.dataset.href === invited.href) return;
  figure.dataset.href = invited.href;
  figure.innerHTML = `${qrSvg(invited.href)}<figcaption>Scan to ${invited.as}</figcaption>`;
  Object.assign(figure.firstElementChild, { role: "img", ariaLabel: `QR code of ${invited.href}` });
}

// Buttons that choose the kind of QR code, data-qr="" for none, kept in
// the address. Calls back to show the new kind.
export function chooseInvites(buttons, changed) {
  const press = () => buttons.forEach((button) => (button.ariaPressed = String(button.dataset.qr === (kind ?? ""))));
  for (const button of buttons) {
    button.addEventListener("click", () => {
      kind = button.dataset.qr || null;
      const url = new URL(location.href);
      if (kind) url.searchParams.set("qr", kind);
      else url.searchParams.delete("qr");
      history.replaceState(history.state, "", url);
      press();
      changed();
    });
  }
  press();
}
