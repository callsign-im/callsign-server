import { config } from "../config.ts";

// Email domains that anyone can sign up for. Two owners on one of these are strangers, not
// colleagues, so their domain must never count as an organization. Wrongly calling a company
// domain personal only hides a hint; wrongly calling a personal domain a company lets strangers
// share as colleagues, so when in doubt a domain belongs here.

// Providers that hand out addresses under many country domains (hotmail.com.ar, yahoo.co.jp,
// gmx.at…). Any domain made of one of these names and a country or generic ending is personal.
const PROVIDER_NAMES = new Set([
  "aol",
  "fastmail",
  "gmail",
  "gmx",
  "googlemail",
  "hotmail",
  "hushmail",
  "icloud",
  "inbox",
  "live",
  "mail",
  "mailbox",
  "msn",
  "naver",
  "outlook",
  "posteo",
  "proton",
  "protonmail",
  "qq",
  "rambler",
  "rediffmail",
  "rocketmail",
  "tuta",
  "tutamail",
  "tutanota",
  "windowslive",
  "yahoo",
  "yandex",
  "ymail",
  "zoho",
  "zohomail",
]);

// A name followed by one of these: com, net, org, a country code, or a second-level country
// domain such as com.ar, co.uk or ne.jp.
const PROVIDER_ENDING = /^(?:com|net|org|[a-z]{2}|(?:ac|co|com|ne|net|or|org)\.[a-z]{2})$/;

// Single domains: webmail, internet providers, privacy relays and disposable inboxes.
const PERSONAL_DOMAINS = new Set([
  // Webmail
  "126.com",
  "139.com",
  "163.com",
  "188.com",
  "189.cn",
  "aim.com",
  "aliyun.com",
  "argentina.com",
  "bk.ru",
  "bol.com.br",
  "cock.li",
  "daum.net",
  "disroot.org",
  "email.com",
  "email.it",
  "foxmail.com",
  "free.fr",
  "freenet.de",
  "globo.com",
  "hanmail.net",
  "hey.com",
  "ig.com.br",
  "internet.ru",
  "keemail.me",
  "laposte.net",
  "libero.it",
  "list.ru",
  "mac.com",
  "me.com",
  "myself.com",
  "ngs.ru",
  "o2.pl",
  "onet.pl",
  "orange.fr",
  "pm.me",
  "post.com",
  "riseup.net",
  "runbox.com",
  "sapo.pt",
  "seznam.cz",
  "sina.cn",
  "sina.com",
  "sohu.com",
  "startmail.com",
  "terra.com",
  "terra.com.ar",
  "terra.com.br",
  "terra.es",
  "tiscali.it",
  "ukr.net",
  "uol.com.br",
  "usa.com",
  "virgilio.it",
  "wanadoo.fr",
  "web.de",
  "wp.pl",
  "ya.ru",
  "yeah.net",
  "interia.pl",
  "abv.bg",
  "alice.it",
  "arcor.de",
  "t-online.de",
  "sfr.fr",
  "nifty.com",
  // Internet and mobile providers
  "arnet.com.ar",
  "att.net",
  "bellsouth.net",
  "bigpond.com",
  "bigpond.net.au",
  "biglobe.ne.jp",
  "blueyonder.co.uk",
  "btinternet.com",
  "centurylink.net",
  "charter.net",
  "ciudad.com.ar",
  "comcast.net",
  "cox.net",
  "docomo.ne.jp",
  "earthlink.net",
  "embarqmail.com",
  "ezweb.ne.jp",
  "fibertel.com.ar",
  "frontier.com",
  "i.softbank.jp",
  "iinet.net.au",
  "juno.com",
  "mchsi.com",
  "netzero.net",
  "ntlworld.com",
  "ocn.ne.jp",
  "ono.com",
  "optonline.net",
  "optusnet.com.au",
  "prodigy.net.mx",
  "rogers.com",
  "roadrunner.com",
  "rr.com",
  "sbcglobal.net",
  "shaw.ca",
  "sinectis.com.ar",
  "sky.com",
  "softbank.ne.jp",
  "speedy.com.ar",
  "suddenlink.net",
  "sympatico.ca",
  "talktalk.net",
  "telefonica.net",
  "telus.net",
  "twc.com",
  "uolsinectis.com.ar",
  "verizon.net",
  "videotron.ca",
  "virginmedia.com",
  "windstream.net",
  "xtra.co.nz",
  // Forwarding and privacy relays
  "addy.io",
  "aleeas.com",
  "anonaddy.com",
  "anonaddy.me",
  "duck.com",
  "mozmail.com",
  "passinbox.com",
  "passmail.net",
  "privaterelay.appleid.com",
  "relay.firefox.com",
  "simplelogin.com",
  "simplelogin.io",
  "slmail.me",
  "noreply.github.com",
  // Disposable inboxes
  "10minutemail.com",
  "dispostable.com",
  "emailondeck.com",
  "fakeinbox.com",
  "getnada.com",
  "guerrillamail.com",
  "guerrillamail.net",
  "maildrop.cc",
  "mailinator.com",
  "mintemail.com",
  "mohmal.com",
  "sharklasers.com",
  "temp-mail.org",
  "tempmail.com",
  "throwawaymail.com",
  "trashmail.com",
  "yopmail.com",
]);

function isProviderDomain(domain: string): boolean {
  const dot = domain.indexOf(".");
  if (dot <= 0) return false;
  return PROVIDER_NAMES.has(domain.slice(0, dot)) && PROVIDER_ENDING.test(domain.slice(dot + 1));
}

export function normalizeEmailDomain(email: string): string {
  return email
    .slice(email.lastIndexOf("@") + 1)
    .trim()
    .toLowerCase()
    .replace(/\.+$/, "");
}

/** Whether anyone can get an address at this domain, including its subdomains. */
export function isPersonalEmailDomain(domain: string): boolean {
  const labels = domain.toLowerCase().replace(/\.+$/, "").split(".");
  if (labels.length < 2 || labels.some((label) => label === "")) return true;
  const extra = config.PERSONAL_EMAIL_DOMAINS;
  for (let i = 0; i < labels.length - 1; i++) {
    const candidate = labels.slice(i).join(".");
    if (PERSONAL_DOMAINS.has(candidate) || extra.includes(candidate)) return true;
    if (isProviderDomain(candidate)) return true;
  }
  return false;
}
