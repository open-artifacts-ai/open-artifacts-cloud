// Shared brand header and 2x hosted PNG marks for the private-beta emails
// (approval email #2096 and waitlist email #2460, unified in #2452 so they
// cannot drift). The PNGs are rendered at 44x44 (2x for 22x22 CSS px) from
// packages/ui/src/brand/mark-light.svg and mark-dark.svg and served on
// signup.<app> by signupStatic.

export const EMAIL_MARK_LIGHT_PATH = "/email/mark-light@2x.png";
export const EMAIL_MARK_DARK_PATH = "/email/mark-dark@2x.png";
export const EMAIL_MARK_SIZE = 22;

const decodeBase64 = (b64: string): Uint8Array<ArrayBuffer> => {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

// 44x44 (2x) PNG rendered from packages/ui/src/brand/mark-light.svg
// (#15181C frame, #2350D0 corner cuts and inner rounded square).
const MARK_LIGHT_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAACwAAAAsCAYAAAAehFoBAAAABmJLR0QA/wD/AP+gvaeTAAADSElEQVRYhe2ZzWsTQRiHf+9u0mTTD8QPQtcoiFGr2NiCSNG/oB5ED3q3iKUePGn9KHrpQdCzX/jxD/RQ0UPxpkhLL8U2VqgaUezaGFCEJE2y7e6+HmJiYnbbZeraHPKcdmbed+ZhM7uzMwEaeAvZVaqqGjJNigHc4tXAyq4rhrTpiM+uTZLlbG55Ob7w7GDu77a/hWlLOHIJhCEAnskCAAXatdauuwD5Ig4hWYCHPz7pugUQl/MqI7aEI5dBuOGlaCUupAHiwY+j3bfKxdKFqqqhZUtKweM7W+OzunRG9+fC2sjhPABIpVrTlDrxn2UBgPVkJDM9ALChOYS0+pdDnaXCH2GC4rmdA6wnI9npfoktY96uXQaHSte2T2lVZ6ALMpsz/1LQlkIS+ffDO5Xd16+SJG93CltVGOCpVGrhxb8zc2YzTRnWzFlf84H78yT5ttnFSHaV64mlp9TFmX7ZaXrUnTCwsnRdCgPO0i7msDPR3sk2KxiMwbKCrhIkqSAVCvHEWE/aTbilp9TszIAW3HHGKNUJC0ePT59i4BExWkAufygGOBDMRk+87kuMdo+4StGTkdzccNlTaEpEeyfbGHgEsYWmhZke7zk21yoytpAwNwX2Y22rYosp5/aLJAoJE6FJJK8KpoBIWt2+JZxoCHtNQ9hrGsJe0xD2GjFhYn3NIwv2ISZcWHoLICuUWyQjm6FZkUQh4cRYT5qI+yAmnWHQ6XdPOzIiY5e/M0Md14zCp4ca60nnU5gKEqPdI9HeyeesBDrZZFdHBCRT3mcocVHZKuGmDYd8/q6D0mL83LyZ/2q7Y62RLu4cxkUHF6F6SpCsNsfuyLKy1XbHWg/UzuE6l7Z/6OpY2nkTWpReyCdu7gvzqzXtrt1igg4AvGLMyiIkq0p0cGgx99l0+yCuBVpFFqg8vQTVHM8Xe5HV5thtokC703Go5zBQdisL66YxC6eFgHyR1q67WCfptOLDm1KhLFz8A4SHHdN+S0vB9i8eC1bBhIuapuVLZbmy8efcvYmNe78tAtQDoHYbTlJbU/hoZun7yzTMbJvHrmkmnP+e1B5UKdhFRk5OKMpSc8yEaXs6Y/0YN/Ifbnj45pAyfj/ilXe2wf/iF6JzJewdDluqAAAAAElFTkSuQmCC";

// 44x44 (2x) PNG rendered from packages/ui/src/brand/mark-dark.svg
// (#E9EBEE frame, #7F9CFF corner cuts and inner rounded square).
const MARK_DARK_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAACwAAAAsCAYAAAAehFoBAAAABmJLR0QA/wD/AP+gvaeTAAADKUlEQVRYhe2Yz08TQRTHv29bKbTLriSosWn14I0AXvDgUeBg+ANISrhISTibKBpJzAYOJnLwD1A8ETByJ5oAejFe6sGKHrgpTQ2CQn+X2M7zAC1t2YU6sKWHfk6dmfc6n0xmdnce0MBeyKwzGo26FZerm5hVuyZe/OjJfd9sdpoO5pGEQNgYo3TlUJkwM9Pm7+0HzJgAYJssAMTSSmR+SYdg+CxCkgRMGUFMg4hNhX9t/XnIjCd2ipZShTSYMD4ZpOlCuygcjUbdjnPNG7B5ZSs5TpqAREzDpWeDlAEApTCgNDV1ocayAKC7hS/QH4NCiJiNM9Cqx9FVaBeFmR0ttRA0Q3cL31DfjqIQr5sGMNyFn+antDz6Hog/n5qdBZoKDNxIXVsMqY+EwBWruGOFBZRPl9vb3p+qnQU/N7dzQ707zrllfV0w+c1iFLPOs0TzsHeoL+aw2h51JwwcLV2XwoC1dBWHzhpjljXsohuE5qoSGFm4EDaGKV5NuOZhb6A/Hgl98+QKfdLCxgwPchYzAFTwseEHZJF8/IJHJkdpoZpw3S18t3qSRU+pLWHMssa8L/v/qAS8HJ/hVpm55fZwGp042VtRdQGdMolywoQmqbwSHAIumby6fUpY0RC2m4aw3TSE7aYhbDdSwnkFuyedWPY/pIQdLnwFkJTJBfau7rvAqkyu3NfaMMUZGIGENAEJQbjzNEgJmbmL35nvQmqupyMV0d3CsgpTyuQoLRiz/DafRZdDQVUlgrxAZpcQlpUtE16LOJ1rUU0J9MbXz6vC9MZayf7N4YPs5DKUbQlm8s6vaI6dpGJe0KgDDu3hepc2PXT1LG15Cd2T1qO3e5IdG1tbJ7pdVw2L6xY19iJHijDD+ybkmQho+Xy1B9FuDrYE4VB5Hthb6VcrOsXSimk5tCZQvuh2IJzHKixeBILhm1/ScUbS8Vwm86XQKAobY5QmYMoqSzB8c0s64inlh92GFdz3+/2ZQqPsKWEEMc2EcQJM30TM8M0t60qNVjoOYOxie9vz0k7TI3n3NbeoSXQ7ANPqzNUL2dzAzZRtTw4GEn8zmXDpyjaoFf8Adt4nk3j8zRAAAAAASUVORK5CYII=";

export const EMAIL_MARK_LIGHT_PNG = decodeBase64(MARK_LIGHT_B64);
export const EMAIL_MARK_DARK_PNG = decodeBase64(MARK_DARK_B64);

export const esc = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** Validates a host as an HTTPS origin for email image URLs, or null if invalid. */
export function emailOrigin(host: string): string | null {
  try {
    const u = new URL(`https://${host}/`);
    if (
      u.protocol !== "https:" ||
      u.host !== host.toLowerCase() ||
      u.username !== "" ||
      u.password !== "" ||
      u.pathname !== "/" ||
      u.search !== "" ||
      u.hash !== ""
    ) {
      return null;
    }
    return u.origin;
  } catch {
    return null;
  }
}

/** Dark-mode swap rules placed inside `@media (prefers-color-scheme: dark)`. */
export const EMAIL_MARK_DARK_CSS = [
  "    .oa-mark-light { display: none !important; }",
  "    .oa-mark-dark { display: block !important; max-height: none !important; overflow: visible !important; }",
].join("\n");

/** Outlook dark-mode swap rules placed alongside the `@media` block. */
export const EMAIL_MARK_OGSC_CSS = [
  "  [data-ogsc] .oa-mark-light { display: none !important; }",
  "  [data-ogsc] .oa-mark-dark { display: block !important; max-height: none !important; overflow: visible !important; }",
].join("\n");

/**
 * Shared brand header row: the real 2x mark PNG (light by default, dark in
 * dark mode) with alt text matching the product name, beside the name in live
 * text so the header still reads when images are blocked.
 */
export function emailBrandHeader(o: {
  origin: string | null;
  font: string;
  name: string;
}): string {
  const alt = esc(o.name);
  const sz = EMAIL_MARK_SIZE;
  const imgStyle = `display:block;width:${sz}px;height:${sz}px;border:0;outline:none;text-decoration:none;`;
  const markCell = o.origin
    ? `<td valign="middle" style="padding-right:9px;"><img class="oa-mark-light" src="${esc(`${o.origin}${EMAIL_MARK_LIGHT_PATH}`)}" width="${sz}" height="${sz}" alt="${alt}" style="${imgStyle}"><!--[if !mso]><!--><div class="oa-mark-dark" style="display:none;max-height:0;overflow:hidden;mso-hide:all;"><img src="${esc(`${o.origin}${EMAIL_MARK_DARK_PATH}`)}" width="${sz}" height="${sz}" alt="${alt}" style="${imgStyle}"></div><!--<![endif]--></td>\n          `
    : "";
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
          ${markCell}<td class="oa-text" valign="middle" style="font-family:${o.font};font-size:15px;line-height:22px;font-weight:600;color:#15181C;">${alt}</td>
        </tr></table>`;
}
