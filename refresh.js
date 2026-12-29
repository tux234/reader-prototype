// @bun
// src/feeds.ts
import { decodeHTML } from "entities";
import { XMLParser } from "fast-xml-parser";
import { isIP } from "net";
import sanitize from "sanitize-html";

// src/text.ts
var WORDS_A_MINUTE = 230;
var cut = (s, n) => s.length <= n ? s : `${s.slice(0, s.lastIndexOf(" ", n))}\u2026`;
var countWords = (text) => text.split(/\s+/).filter(Boolean).length;
var minutesFor = (words) => Math.max(1, Math.round(words / WORDS_A_MINUTE));

// src/feeds.ts
var USER_AGENT = "Mozilla/5.0 (compatible; FeedReader/1.0)";
var MAX_BYTES = 8000000;
var SHORT_WORDS = 120;
var TEASER_WORDS = 25;
var EXCERPT_WORDS = 500;
function publicUrl(input) {
  const url = new URL(/^[a-z]+:\/\//i.test(input) ? input : `https://${input}`);
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const isPrivate = isIP(host) !== 0 || !host.includes(".") || /(^|\.)(localhost|local|internal|lan|home|test)$/.test(host);
  if (!/^https?:$/.test(url.protocol) || isPrivate)
    throw new Error("That isn't a public web address.");
  return url;
}
var get = async (url) => {
  let next = publicUrl(url);
  for (let hop = 0;hop < 5; hop++) {
    const res = await fetch(next, { redirect: "manual", signal: AbortSignal.timeout(1e4), headers: { "User-Agent": USER_AGENT } });
    const to = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (to) {
      next = publicUrl(new URL(to, next).href);
      continue;
    }
    if (!res.ok)
      throw new Error(`The site answered with an error (${res.status}).`);
    const body = await res.arrayBuffer();
    if (body.byteLength > MAX_BYTES)
      throw new Error("That feed is too large.");
    return new TextDecoder().decode(body);
  }
  throw new Error("That address redirects too many times.");
};
var plain = (html) => decodeHTML(sanitize(html.replace(/<\/(p|div|li|h\d|blockquote|figcaption)>|<br\s*\/?>/gi, " $&"), { allowedTags: [], allowedAttributes: {} })).replace(/\s+/g, " ").trim();
var absolute = (href, base) => {
  try {
    return href ? new URL(href, base).href : "";
  } catch {
    return "";
  }
};
function clean(html, base) {
  return sanitize(html, {
    allowedTags: ["p", "br", "hr", "h2", "h3", "h4", "ul", "ol", "li", "blockquote", "pre", "code", "em", "strong", "b", "i", "s", "sub", "sup", "a", "img", "figure", "figcaption", "table", "thead", "tbody", "tr", "th", "td"],
    allowedAttributes: { a: ["href", "target", "rel"], img: ["src", "alt", "loading"] },
    allowedSchemes: ["http", "https", "mailto"],
    allowProtocolRelative: false,
    transformTags: {
      h1: "h2",
      h5: "h4",
      h6: "h4",
      a: (_t, a) => ({ tagName: "a", attribs: { href: absolute(a.href, base), target: "_blank", rel: "noopener noreferrer nofollow" } }),
      img: (_t, a) => ({ tagName: "img", attribs: { src: a.width === "1" || a.height === "1" ? "" : absolute(a.src, base), alt: a.alt ?? "", loading: "lazy" } })
    },
    exclusiveFilter: (f) => f.tag === "img" && !/^https:/.test(f.attribs.src ?? "") || /subscription-widget|subscribe-widget|button-wrapper|kg-signup-card|kg-cta-card/.test(f.attribs.class ?? "") || ["p", "a", "li", "figure", "h2", "h3", "h4", "blockquote"].includes(f.tag) && !f.text.trim() && !f.mediaChildren?.length
  });
}
var parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@", cdataPropName: "#cdata", processEntities: false, parseTagValue: false, trimValues: true });
var list = (n) => n == null ? [] : Array.isArray(n) ? n : [n];
var str = (n) => {
  const one = Array.isArray(n) ? n[0] : n;
  if (one == null)
    return "";
  if (typeof one !== "object")
    return decodeHTML(String(one));
  if (one["#cdata"] != null)
    return list(one["#cdata"]).join("");
  return one["#text"] != null ? decodeHTML(String(one["#text"])) : "";
};
var link = (n) => {
  const links = list(n);
  const alt = links.find((l) => l?.["@href"] && (l["@rel"] ?? "alternate") === "alternate");
  return alt ? decodeHTML(alt["@href"]) : links.map(str).find(Boolean) ?? "";
};
function toItem(raw) {
  const when = Date.parse(raw.published);
  if (!/^https?:/.test(raw.url) || Number.isNaN(when))
    return null;
  const teaserEnd = /<a[^>]*>\s*(read more|continue reading|keep reading|read here)[^<]*<\/a>\s*(<\/p>)?\s*$/i.test(raw.html);
  const html = clean(raw.html, raw.url);
  const text = plain(html);
  const words = countWords(text);
  const preview = teaserEnd || words < TEASER_WORDS;
  const summary = plain(raw.summary);
  const image = raw.image || /<img src="(https:[^"]+)"/.exec(html)?.[1]?.replace(/&amp;/g, "&");
  return {
    url: raw.url,
    title: plain(raw.title) || cut(text, 70) || "Untitled",
    summary: cut(summary.length > 24 ? summary : text, 240),
    html,
    published: new Date(when).toISOString(),
    tags: [...new Set(raw.tags.map(plain).filter((t) => t && !t.startsWith("#")))].slice(0, 8),
    image: image && /^https:/.test(image) ? image : undefined,
    minutes: preview ? null : minutesFor(words),
    preview,
    short: !preview && words < SHORT_WORDS
  };
}
function markRepeats(items) {
  const seen = new Map;
  for (const i of items)
    seen.set(i.html, (seen.get(i.html) ?? 0) + 1);
  return items.map((i) => seen.get(i.html) > 1 ? { ...i, preview: true, short: false, minutes: null } : i);
}
function markExcerpts(items, hasFullText) {
  if (hasFullText || items.length < 5 || items.some((i) => countWords(plain(i.html)) >= EXCERPT_WORDS))
    return items;
  return items.map((i) => i.preview ? i : { ...i, short: true, minutes: null });
}
function parseFeed(xml, feedUrl) {
  const doc = parser.parse(xml);
  const rss = doc.rss?.channel ?? doc["rdf:RDF"]?.channel;
  const atom = doc.feed;
  if (!rss && !atom)
    throw new Error("That page isn't a feed.");
  const site = absolute(link((rss ?? atom).link), feedUrl) || new URL(feedUrl).origin;
  const entries = rss ? list(rss.item ?? doc["rdf:RDF"]?.item) : list(atom.entry);
  const items = entries.slice(0, 40).map((e) => {
    const media = list(e["media:content"]).find((m) => (m["@medium"] ?? m["@type"] ?? "").startsWith("image"));
    const enclosure = list(e.enclosure).find((m) => m["@type"]?.startsWith("image"));
    const summary = str(e.description) || str(e.summary);
    return toItem({
      url: absolute(link(e.link) || str(e.guid), site),
      title: str(e.title),
      html: str(e["content:encoded"]) || str(e.content) || summary,
      summary,
      published: str(e.pubDate) || str(e.published) || str(e.updated) || str(e["dc:date"]),
      tags: list(e.category).map((c) => c?.["@term"] ? decodeHTML(c["@term"]) : str(c)),
      image: decodeHTML(media?.["@url"] ?? enclosure?.["@url"] ?? "")
    });
  });
  return {
    title: plain(str((rss ?? atom).title)) || new URL(site).hostname,
    about: cut(plain(str(rss ? rss.description : atom.subtitle)), 160),
    site,
    items: markExcerpts(markRepeats(items.filter((i) => i !== null)), entries.some((e) => e["content:encoded"] || e.content))
  };
}

// src/rank.ts
function postsPerMonth(published) {
  if (published.length < 2)
    return published.length;
  const dates = published.map((d) => Date.parse(d));
  const days = Math.max(1, (Math.max(...dates) - Math.min(...dates)) / 86400000);
  return (dates.length - 1) / days * 30.4;
}

// src/snapshot.ts
var SUMMARY = 160;
var idFor = (text) => Bun.hash(text).toString(36);
async function snapshot(o) {
  const parts = await Promise.all(o.sources.map(async (s) => {
    const id = idFor(s.feed);
    try {
      const feed = parseFeed(await (o.fetchText ?? get)(s.feed), s.feed);
      if (!feed.items.length)
        throw new Error("no posts in the feed");
      const posts = feed.items.map((i) => ({
        id: idFor(`${id} ${i.url}`),
        writerId: id,
        title: i.title,
        summary: cut(i.summary, SUMMARY),
        url: i.url,
        published: i.published,
        minutes: i.minutes,
        tags: i.tags,
        paid: false,
        locked: false,
        preview: i.preview,
        short: i.short,
        outside: true
      }));
      const writer = { id, name: s.name, about: feed.about, site: feed.site, postsPerMonth: postsPerMonth(posts.map((p) => p.published)), subscribed: false, starter: s.starter };
      return { writer, posts, fresh: true };
    } catch (e) {
      const writer = o.old?.writers.find((w) => w.id === id);
      o.log?.(`${s.name}: ${e instanceof Error ? e.message : e}${writer ? " Keeping the last posts." : " Skipped."}`);
      return writer ? { writer: { ...writer, saved: true }, posts: o.old.posts.filter((p) => p.writerId === id), fresh: false } : null;
    }
  }));
  const found = parts.filter((p) => p !== null);
  return {
    built: found.some((p) => p.fresh) || !o.old ? new Date().toISOString() : o.old.built,
    writers: found.map((p) => p.writer),
    posts: found.flatMap((p) => p.posts)
  };
}

// src/sources.ts
var FOLLOWED = [
  { name: "Platformer", feed: "https://www.platformer.news/rss/" },
  { name: "Citation Needed", feed: "https://www.citationneeded.news/rss/" },
  { name: "404 Media", feed: "https://www.404media.co/rss/" },
  { name: "Experimental History", feed: "https://www.experimental-history.com/feed" },
  { name: "The Marginalian", feed: "https://www.themarginalian.org/feed/" },
  { name: "Craig Mod", feed: "https://craigmod.com/index.xml" }
];
var TO_DISCOVER = [
  { name: "Astral Codex Ten", feed: "https://www.astralcodexten.com/feed" },
  { name: "Noahpinion", feed: "https://www.noahpinion.blog/feed" },
  { name: "Computer Things", feed: "https://buttondown.com/hillelwayne/rss" },
  { name: "Garbage Day", feed: "https://www.garbageday.email/feed" },
  { name: "The Honest Broker", feed: "https://tedgioia.substack.com/feed" },
  { name: "Austin Kleon", feed: "https://austinkleon.substack.com/feed" },
  { name: "Aftermath", feed: "https://aftermath.site/feed" }
];
var SOURCES = [...FOLLOWED.map((s) => ({ ...s, starter: true })), ...TO_DISCOVER];

// src/refresh.ts
var file = Bun.file(process.argv[2] ?? "site/data.json");
var old = await file.exists() ? await file.json() : undefined;
var fresh = await snapshot({ sources: SOURCES, old, log: (line) => console.log(line) });
if (!fresh.posts.length)
  throw new Error("No feed could be reached, and there are no earlier posts to keep.");
await Bun.write(file, JSON.stringify(fresh));
console.log(`${fresh.posts.length} posts from ${fresh.writers.length} publications.`);
