// intake.js — reads a ?add= address. Pure: no DOM, no storage.
//
// A Shortcut that forgets URL Encode sends a bare "&", "#" or "+", and
// URLSearchParams would cut the text there or turn "+" into a space. add= is the
// last value, so everything after it (the fragment included) is the text; only
// the options that Today's own senders put after it are taken off the end.
// Same rules as Clip's readAddIntake.

const ADD_PARAM = /[?&]add(?:=|(?=&|$))/;
const TRAILING_OPTION = /^(?:from=(?:focus|tide|clip)|startedAt=[^&#]*|endedAt=[^&#]*|durationSec=[\d.]*)$/;

// Returns null without add=; otherwise { text, from, startedAt, endedAt }.
export function readAddIntake(search, hash = "") {
  const found = ADD_PARAM.exec(search);
  if (!found) return null;
  let value = search.slice(found.index + found[0].length) + hash;
  const whole = value;
  const after = [];
  for (let amp = value.lastIndexOf("&"); amp >= 0; amp = value.lastIndexOf("&")) {
    if (!TRAILING_OPTION.test(value.slice(amp + 1))) break;
    after.unshift(value.slice(amp + 1));
    value = value.slice(0, amp);
  }
  // Peeled off a text that has its own "?", it is more likely the rest of a link.
  if (after.length && value.includes("?")) { value = whole; after.length = 0; }

  const options = new URLSearchParams([search.slice(1, found.index), ...after].filter(Boolean).join("&"));
  const from = options.get("from") || "";
  // Focus builds its address with URLSearchParams, where "+" does mean a space
  // (a real plus is %2B). Anywhere else a bare "+" is a plus sign.
  const formEncoded = from === "focus" && options.has("startedAt");
  const encoded = value
    .replace(/%00/g, "") // Replace Text breaks from the Shortcut recipe, never text
    .replace(/&/g, "%26")
    .replace(/\+/g, formEncoded ? "%20" : "%2B");
  return {
    text: new URLSearchParams(`add=${encoded}`).get("add"),
    from,
    startedAt: Date.parse(options.get("startedAt") || ""),
    endedAt: Date.parse(options.get("endedAt") || ""),
  };
}
