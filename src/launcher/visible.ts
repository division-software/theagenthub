/**
 * Text a person decides on, with every character that would show as nothing or change the order of the rest (the
 * right-to-left override, say) spelled out as `\u202e`: what's shown is then what runs. New lines stay.
 */
export function showHidden(s: string): string {
  return s.replace(/[\p{Cf}\u2028\u2029\x7f-\x9f]/gu, (c) => [...Array(c.length).keys()].map((i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, "0")}`).join(""));
}
