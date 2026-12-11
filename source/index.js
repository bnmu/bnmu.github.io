"use strict";

const axios = require("axios");
const CryptoJS = require("crypto-js");
const he = require("he");

const PLATFORM = "bilibili-bilimusic";
const VERSION = "0.5.0";
const API_BASE = "https://api.bilibili.com";
const NETEASE_API_BASE = "https://music.163.com";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const REQUEST_TIMEOUT = 12000;
const METADATA_TIMEOUT = 8000;
const SESSION_TTL = 30 * 60 * 1000;
const SEARCH_PAGE_SIZE = 20;
const FAVORITE_PAGE_SIZE = 20;
const MAX_FAVORITE_ITEMS = 2000;
const COMMENT_PAGE_SIZE = 20;
const METADATA_TTL = 6 * 60 * 60 * 1000;
const MAX_METADATA_CACHE_ENTRIES = 300;
const COMMENT_CACHE_TTL = 10 * 60 * 1000;
const PLAYLIST_SEARCH_TTL = 10 * 60 * 1000;
const RECOMMEND_CACHE_TTL = 15 * 60 * 1000;
const MAX_COLLECTION_UPS = 4;
const MAX_REAL_COLLECTION_RESULTS = 8;
const METADATA_MATCH_THRESHOLD = 5;

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
];

const COMMON_HEADERS = {
  "user-agent": USER_AGENT,
  accept: "application/json, text/plain, */*",
  "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
  referer: "https://www.bilibili.com/",
  origin: "https://www.bilibili.com",
};

const NETEASE_HEADERS = {
  "user-agent": USER_AGENT,
  accept: "application/json, text/plain, */*",
  "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
  referer: "https://music.163.com/",
  origin: "https://music.163.com",
};

const sessionState = {
  cookie: "",
  imgKey: "",
  subKey: "",
  expiresAt: 0,
  inflight: null,
};

const metadataMatchCache = new Map();
const metadataDetailCache = new Map();
const lyricCache = new Map();
const metadataInflight = new Map();
const albumWorksCountCache = new Map();
const commentPageCache = new Map();
const commentOffsets = new Map();
const upCollectionsCache = new Map();
const derivedPlaylistCache = new Map();
const recommendPlaylistCache = new Map();

const RECOMMEND_TAG_DEFINITIONS = [
  {
    id: "hot_music",
    title: "热门音乐",
    query: "音乐",
    order: "click",
    pinned: true,
  },
  {
    id: "new_music",
    title: "新歌速递",
    query: "新歌",
    order: "pubdate",
    pinned: true,
  },
  {
    id: "chinese_pop",
    title: "华语流行",
    query: "华语流行 音乐",
    group: "曲风",
  },
  {
    id: "anime_music",
    title: "二次元",
    query: "二次元 音乐",
    group: "曲风",
  },
  {
    id: "instrumental",
    title: "纯音乐",
    query: "纯音乐",
    group: "曲风",
  },
  {
    id: "guofeng",
    title: "古风",
    query: "古风 音乐",
    group: "曲风",
  },
  {
    id: "live_music",
    title: "现场",
    query: "现场 音乐",
    group: "场景",
  },
  {
    id: "cover_music",
    title: "翻唱",
    query: "翻唱 音乐",
    group: "场景",
  },
  {
    id: "up_collections",
    title: "UP主精选合集",
    query: "音乐合集",
    group: "合集",
  },
];

function pluginError(message, options = {}) {
  const error = new Error(message);
  error.name = "BilibiliBiliMusicError";
  if (options.code !== undefined) {
    error.code = options.code;
  }
  if (options.cause !== undefined) {
    error.cause = options.cause;
  }
  return error;
}

function absoluteApiUrl(path) {
  return /^https?:\/\//i.test(path) ? path : `${API_BASE}${path}`;
}

async function rawGet(path, params, extraHeaders = {}) {
  const response = await axios.get(absoluteApiUrl(path), {
    timeout: REQUEST_TIMEOUT,
    params,
    headers: {
      ...COMMON_HEADERS,
      ...extraHeaders,
    },
  });
  return response.data;
}

function isRetryableApiCode(code) {
  return code === -352 || code === -403 || code === -412;
}

function isRetryableHttpError(error) {
  const status = error?.response?.status;
  return status === 403 || status === 412;
}

function invalidateSession() {
  sessionState.expiresAt = 0;
}

function keyFromUrl(url) {
  if (typeof url !== "string" || url.length === 0) {
    return "";
  }

  const cleanUrl = url.split("?")[0];
  const name = cleanUrl.slice(cleanUrl.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

async function buildGuestSession() {
  let b3 = "";
  let b4 = "";

  try {
    const finger = await rawGet("/x/frontend/finger/spi");
    b3 = String(finger?.data?.b_3 || "");
    b4 = String(finger?.data?.b_4 || "");
  } catch (_) {
    // The navigation request below may still provide WBI keys.
  }

  const cookieParts = [];
  if (b3) {
    cookieParts.push(`buvid3=${b3}`);
  }
  if (b4) {
    cookieParts.push(`buvid4=${b4}`);
  }
  const cookie = cookieParts.join("; ");

  const nav = await rawGet(
    "/x/web-interface/nav",
    undefined,
    cookie ? { cookie } : {},
  );
  const imgKey = keyFromUrl(nav?.data?.wbi_img?.img_url);
  const subKey = keyFromUrl(nav?.data?.wbi_img?.sub_url);
  if (!imgKey || !subKey) {
    throw pluginError("Bilibili did not return usable WBI keys.");
  }

  sessionState.cookie = cookie;
  sessionState.imgKey = imgKey;
  sessionState.subKey = subKey;
  sessionState.expiresAt = Date.now() + SESSION_TTL;
  return sessionState;
}

async function ensureSession(forceRefresh = false) {
  if (forceRefresh) {
    invalidateSession();
  }

  if (!forceRefresh && sessionState.expiresAt > Date.now()) {
    return sessionState;
  }

  if (sessionState.inflight) {
    return sessionState.inflight;
  }

  sessionState.inflight = buildGuestSession().finally(() => {
    sessionState.inflight = null;
  });
  return sessionState.inflight;
}

function getMixinKey(raw) {
  let result = "";
  for (const index of MIXIN_KEY_ENC_TAB) {
    if (index >= raw.length || result.length >= 32) {
      continue;
    }
    result += raw.charAt(index);
    if (result.length === 32) {
      break;
    }
  }
  return result;
}

function normalizeWbiValue(value) {
  return String(value ?? "").replace(/[!'()*]/g, "");
}

function signWbiParams(params, imgKey, subKey, timestamp = Math.floor(Date.now() / 1000)) {
  const mixinKey = getMixinKey(`${imgKey}${subKey}`);
  if (!mixinKey) {
    throw pluginError("Cannot sign a WBI request without session keys.");
  }

  const values = {
    ...(params || {}),
    wts: String(timestamp),
  };
  const query = Object.keys(values)
    .filter((key) => values[key] !== undefined && values[key] !== null)
    .sort()
    .map(
      (key) =>
        `${encodeURIComponent(key)}=${encodeURIComponent(
          normalizeWbiValue(values[key]),
        )}`,
    )
    .join("&");

  return {
    ...(params || {}),
    wts: timestamp,
    w_rid: CryptoJS.MD5(`${query}${mixinKey}`).toString(),
  };
}

async function requestJson(
  path,
  { params, requiresWbi = false, headers = {} } = {},
) {
  let lastError = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const session = await ensureSession(attempt > 0);
    const finalParams = requiresWbi
      ? signWbiParams(params, session.imgKey, session.subKey)
      : params;

    try {
      const json = await rawGet(path, finalParams, {
        ...headers,
        ...(session.cookie ? { cookie: session.cookie } : {}),
      });
      const code = Number(json?.code);
      if (code === 0) {
        return json;
      }

      lastError = pluginError(
        cleanText(json?.message || json?.msg || "") ||
          `Bilibili API request failed: ${path}`,
        { code: Number.isFinite(code) ? code : undefined },
      );
      if (attempt === 0 && isRetryableApiCode(code)) {
        continue;
      }
      throw lastError;
    } catch (error) {
      lastError = error;
      if (attempt === 0 && isRetryableHttpError(error)) {
        continue;
      }
      throw error;
    }
  }

  throw lastError || pluginError(`Bilibili API request failed: ${path}`);
}

function cleanText(value) {
  if (value === undefined || value === null) {
    return "";
  }

  const withoutHtml = String(value)
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();

  try {
    return he.decode(withoutHtml).trim();
  } catch (_) {
    return withoutHtml;
  }
}

function normalizeHttpUrl(value) {
  const text = String(value || "").trim();
  if (!text) {
    return "";
  }
  if (text.startsWith("//")) {
    return `https:${text}`;
  }
  if (text.startsWith("http://")) {
    return `https://${text.slice(7)}`;
  }
  return text;
}

function durationToSeconds(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.round(value));
  }
  if (typeof value !== "string") {
    return 0;
  }

  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }

  return trimmed.split(":").reduce((total, part) => {
    const number = Number(part);
    return total * 60 + (Number.isFinite(number) ? number : 0);
  }, 0);
}

function isSpokenContent(title, duration) {
  const text = cleanText(title);
  const seconds = durationToSeconds(duration);
  const strongPattern =
    /播客|有声书|有声剧|广播剧|助眠|白噪音|ASMR|电台|讲座|课程|访谈|评书|相声|新闻|发布会|直播回放|直播录像/i;
  if (strongPattern.test(text)) {
    return true;
  }
  return (
    seconds >= 3 * 60 * 60 &&
    /直播|回放|合集|访谈|课程|讲座|电台|助眠/i.test(text)
  );
}

function searchOrderValue() {
  const allowed = new Set(["totalrank", "click", "pubdate", "dm", "stow"]);
  const value = String(getPluginVariable("searchOrder", "totalrank"))
    .trim()
    .toLowerCase();
  return allowed.has(value) ? value : "totalrank";
}

function searchMusicOnlyValue() {
  const value = String(getPluginVariable("searchMusicOnly", "false"))
    .trim()
    .toLowerCase();
  return value === "true" || value === "1" || value === "on" || value === "yes";
}

function filterRawSearchResults(results) {
  const minimum = Math.max(
    0,
    positiveInteger(getPluginVariable("searchMinDuration", "15")),
  );
  const nonMusicPattern =
    /直播回放|直播录像|赛事回放|新闻发布会|招聘|软件教程|编程教程|网课/i;

  return (Array.isArray(results) ? results : []).filter((result) => {
    const duration = durationToSeconds(result?.duration);
    if (minimum > 0 && duration > 0 && duration < minimum) {
      return false;
    }
    return !nonMusicPattern.test(cleanText(result?.title));
  });
}

function dedupeMediaItems(items) {
  const unique = new Map();
  for (const item of items) {
    if (!item) {
      continue;
    }
    const key = String(item.bvid || item.id || item.aid || "");
    if (!key) {
      continue;
    }
    if (!unique.has(key)) {
      unique.set(key, item);
    }
  }
  return [...unique.values()];
}

function getUserVariables() {
  try {
    if (typeof env !== "undefined" && env?.getUserVariables) {
      return env.getUserVariables() || {};
    }
  } catch (_) {
    // MusicFree older runtimes may omit env or getUserVariables.
  }
  return {};
}

function getPluginVariable(key, fallback = "") {
  const value = getUserVariables()[key];
  return value === undefined || value === null ? fallback : value;
}

function metadataEnabled() {
  const value = String(getPluginVariable("enableMetadata", "true"))
    .trim()
    .toLowerCase();
  return value !== "false" && value !== "0" && value !== "off" && value !== "no";
}

function pruneTimedCache(cache) {
  if (cache.size < MAX_METADATA_CACHE_ENTRIES) {
    return;
  }
  const oldestKey = cache.keys().next().value;
  if (oldestKey !== undefined) {
    cache.delete(oldestKey);
  }
}

function getTimedCache(cache, key) {
  const entry = cache.get(key);
  if (!entry) {
    return undefined;
  }
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return entry.value;
}

function setTimedCache(cache, key, value, ttl = METADATA_TTL) {
  pruneTimedCache(cache);
  cache.set(key, {
    value,
    expiresAt: Date.now() + ttl,
  });
  return value;
}

function metadataCacheKey(musicItem) {
  const bvid = String(musicItem?.bvid || "").trim();
  const aid = positiveInteger(musicItem?.aid);
  const cid = positiveInteger(musicItem?.cid);
  const title = normalizeMatchText(musicItem?.title);
  if (bvid || aid) {
    return `${bvid || `av${aid}`}:${title || cid || 0}`;
  }
  return `${title}:${normalizeMatchText(musicItem?.artist)}`;
}

function normalizeMatchText(value) {
  return cleanText(value)
    .toLowerCase()
    .replace(
      /[\s\-_—–·.,，。!！?？:：;；'"“”‘’《》〈〉【】[\]()（）{}|｜/\\]+/g,
      "",
    );
}

function metadataSearchQueries(title) {
  const raw = cleanText(title);
  if (!raw) {
    return [];
  }

  const queries = [];
  const seen = new Set();
  const add = (value) => {
    const query = cleanText(value);
    const normalized = normalizeMatchText(query);
    if (
      normalized &&
      normalized.length >= 2 &&
      query.length <= 80 &&
      !seen.has(normalized)
    ) {
      seen.add(normalized);
      queries.push(query);
    }
  };

  const quoted = raw.match(/《(.+?)》|「(.+?)」/);
  if (quoted) {
    add(quoted[1] || quoted[2]);
  }

  const stripped = raw
    .replace(/【[^】]*】|\[[^\]]*\]|\([^)]*\)|（[^）]*）/g, " ")
    .replace(/《|》|「|」/g, " ")
    .replace(
      /(?:官方(?:MV|视频)?|完整版|高清|高音质|无损音质|纯享版?|动态歌词|歌词版|现场版|翻唱)/gi,
      " ",
    )
    .replace(/\b(?:MV|PV|LIVE|OFFICIAL|HD|4K|8K|1080P|2160P)\b/gi, " ")
    .replace(/[_\-]?(?:bilibili|哔哩哔哩|b站).*$/i, " ")
    .replace(/\s+/g, " ")
    .trim();

  add(stripped);
  const parts = stripped
    .split(/\s*[-–—|｜]\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length > 1) {
    parts.forEach(add);
  }
  add(raw);

  return queries.slice(0, 5);
}

function scoreMetadataCandidate(candidate, musicItem, queries) {
  const candidateTitle = normalizeMatchText(candidate?.title);
  if (!candidateTitle) {
    return Number.NEGATIVE_INFINITY;
  }

  const itemTitle = normalizeMatchText(musicItem?.title);
  let score = 0;
  if (
    candidateTitle.length >= 2 &&
    itemTitle &&
    itemTitle.includes(candidateTitle)
  ) {
    score = Math.max(score, candidateTitle === itemTitle ? 12 : 6);
  }

  for (const query of queries) {
    const normalizedQuery = normalizeMatchText(query);
    if (!normalizedQuery) {
      continue;
    }
    if (candidateTitle === normalizedQuery) {
      score = Math.max(score, 10);
    } else if (
      normalizedQuery.length >= 2 &&
      (candidateTitle.includes(normalizedQuery) ||
        normalizedQuery.includes(candidateTitle))
    ) {
      score = Math.max(score, 5);
    }
  }

  const itemArtist = normalizeMatchText(musicItem?.artist);
  const candidateArtist = normalizeMatchText(candidate?.artist);
  if (
    itemArtist.length >= 2 &&
    candidateArtist &&
    (candidateArtist.includes(itemArtist) || itemArtist.includes(candidateArtist))
  ) {
    score += 2;
  }

  const itemDuration = positiveInteger(musicItem?.duration);
  const candidateDuration = positiveInteger(candidate?.duration);
  if (itemDuration && candidateDuration) {
    const difference = Math.abs(itemDuration - candidateDuration);
    if (difference <= 3) {
      score += 5;
    } else if (difference <= 8) {
      score += 3;
    } else if (difference <= 15) {
      score += 1;
    } else if (difference > 60) {
      score -= 8;
    }
  }

  return score;
}

function cleanLyricText(value) {
  if (value === undefined || value === null) {
    return "";
  }
  return String(value)
    .replace(/^\uFEFF/, "")
    .replace(/\r/g, "")
    .split("\n")
    .filter((line) => line.trim() && !/^\s*\{.*\}\s*$/.test(line))
    .join("\n")
    .trim();
}

async function neteaseGet(path, params) {
  const response = await axios.get(`${NETEASE_API_BASE}${path}`, {
    timeout: METADATA_TIMEOUT,
    params,
    headers: NETEASE_HEADERS,
  });
  let data = response.data;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch (error) {
      throw pluginError("网易云返回了无法解析的数据。", { cause: error });
    }
  }
  const code = Number(data?.code);
  if (Number.isFinite(code) && code !== 200) {
    throw pluginError(
      cleanText(data?.message || data?.msg) || "网易云请求失败。",
      { code },
    );
  }
  return data || {};
}

async function searchNetease(keyword) {
  const data = await neteaseGet("/api/search/get", {
    s: keyword,
    type: 1,
    limit: 6,
    offset: 0,
  });
  const songs = Array.isArray(data?.result?.songs) ? data.result.songs : [];
  return songs
    .map((song) => {
      const id = positiveInteger(song?.id);
      const title = cleanText(song?.name);
      if (!id || !title) {
        return null;
      }
      return {
        id: String(id),
        title,
        artist: (Array.isArray(song?.artists) ? song.artists : [])
          .map((artist) => cleanText(artist?.name))
          .filter(Boolean)
          .join(" / "),
        album: cleanText(song?.album?.name),
        duration: Math.round(positiveInteger(song?.duration) / 1000),
        aliases: (Array.isArray(song?.alias) ? song.alias : [])
          .map(cleanText)
          .filter(Boolean),
      };
    })
    .filter(Boolean);
}

async function fetchNeteaseSongDetail(id) {
  const data = await neteaseGet("/api/song/detail/", {
    id,
    ids: `[${id}]`,
  });
  const song = (Array.isArray(data?.songs) ? data.songs : []).find(
    (item) => String(item?.id || "") === String(id),
  );
  if (!song) {
    return null;
  }
  return {
    id: String(id),
    title: cleanText(song?.name),
    artist: (Array.isArray(song?.artists) ? song.artists : [])
      .map((artist) => cleanText(artist?.name))
      .filter(Boolean)
      .join(" / "),
    album: cleanText(song?.album?.name),
    artwork: normalizeHttpUrl(
      song?.album?.picUrl || song?.album?.blurPicUrl,
    ),
    aliases: (Array.isArray(song?.alias) ? song.alias : [])
      .map(cleanText)
      .filter(Boolean),
  };
}

async function fetchNeteaseLyric(id) {
  const data = await neteaseGet("/api/song/lyric", {
    os: "pc",
    id,
    lv: -1,
    kv: -1,
    tv: -1,
    rv: -1,
  });
  return {
    rawLrc: cleanLyricText(data?.lrc?.lyric),
    translation: cleanLyricText(data?.tlyric?.lyric),
    romanization: cleanLyricText(data?.romalrc?.lyric),
  };
}

async function findMetadataMatch(musicItem) {
  if (
    musicItem?.isSpoken ||
    isSpokenContent(musicItem?.title, musicItem?.duration)
  ) {
    return null;
  }
  const queries = metadataSearchQueries(musicItem?.title);
  if (queries.length === 0) {
    return null;
  }

  const candidates = new Map();
  for (const query of queries.slice(0, 3)) {
    let results = [];
    try {
      results = await searchNetease(query);
    } catch (_) {
      break;
    }

    results.forEach((candidate) => {
      if (!candidates.has(candidate.id)) {
        candidates.set(candidate.id, candidate);
      }
    });

    const exact = results.some(
      (candidate) =>
        normalizeMatchText(candidate.title) === normalizeMatchText(query) &&
        (!musicItem?.duration ||
          !candidate.duration ||
          Math.abs(musicItem.duration - candidate.duration) <= 15),
    );
    if (exact) {
      break;
    }
  }

  const ranked = [...candidates.values()]
    .map((candidate) => ({
      candidate,
      score: scoreMetadataCandidate(candidate, musicItem, queries),
    }))
    .sort((left, right) => right.score - left.score);

  if (!ranked[0] || ranked[0].score < METADATA_MATCH_THRESHOLD) {
    return null;
  }
  return ranked[0];
}

async function resolveMetadataMatch(musicItem) {
  if (!metadataEnabled()) {
    return null;
  }

  const key = metadataCacheKey(musicItem);
  const cached = getTimedCache(metadataMatchCache, key);
  if (cached !== undefined) {
    return cached;
  }
  if (metadataInflight.has(key)) {
    return metadataInflight.get(key);
  }

  const task = findMetadataMatch(musicItem)
    .catch(() => null)
    .then((match) => setTimedCache(metadataMatchCache, key, match));
  metadataInflight.set(key, task);
  try {
    return await task;
  } finally {
    metadataInflight.delete(key);
  }
}

async function resolveNeteaseDetail(match) {
  const id = match?.candidate?.id;
  if (!id) {
    return null;
  }
  const cached = getTimedCache(metadataDetailCache, id);
  if (cached !== undefined) {
    return cached;
  }
  const detail = await fetchNeteaseSongDetail(id).catch(() => null);
  return setTimedCache(metadataDetailCache, id, detail);
}

async function resolveNeteaseLyric(match) {
  const id = match?.candidate?.id;
  if (!id) {
    return {
      rawLrc: "",
      translation: "",
      romanization: "",
    };
  }
  const cached = getTimedCache(lyricCache, id);
  if (cached !== undefined) {
    return cached;
  }
  const lyric = await fetchNeteaseLyric(id).catch(() => ({
    rawLrc: "",
    translation: "",
    romanization: "",
  }));
  return setTimedCache(lyricCache, id, lyric);
}

function positiveInteger(...values) {
  for (const value of values) {
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) {
      return Math.floor(number);
    }
  }
  return 0;
}

function normalizePage(page) {
  const number = Number(page);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 1;
}

function hasNextSearchPage(data, page, itemCount) {
  const totalPages = positiveInteger(
    data?.numPages,
    data?.num_pages,
    data?.pageinfo?.pages,
  );
  if (totalPages > 0) {
    return page < totalPages;
  }

  const totalResults = positiveInteger(data?.numResults, data?.num_results);
  if (totalResults > 0) {
    return page * SEARCH_PAGE_SIZE < totalResults;
  }

  return itemCount >= SEARCH_PAGE_SIZE;
}

function toMusicItem(result) {
  const aid = positiveInteger(result?.aid, result?.id);
  const bvid = String(result?.bvid || "").trim();
  if (!aid && !bvid) {
    return null;
  }

  const title = cleanText(result?.title);
  const artist = cleanText(result?.author || result?.owner?.name) || "未知UP主";
  const duration = durationToSeconds(result?.duration);

  return {
    id: bvid || String(aid),
    aid,
    bvid,
    ownerMid: positiveInteger(result?.mid, result?.owner?.mid),
    artist,
    title: title || "未命名视频",
    alias: title.match(/《(.+?)》/)?.[1],
    album: cleanText(result?.typename) || "Bilibili",
    artwork: normalizeHttpUrl(result?.pic || result?.cover),
    duration,
    description: cleanText(result?.description || result?.desc),
    isSpoken: isSpokenContent(title, duration),
  };
}

function toAlbumItem(result) {
  const music = toMusicItem(result);
  if (!music) {
    return null;
  }

  return {
    id: music.id,
    aid: music.aid,
    bvid: music.bvid,
    artist: music.artist,
    title: music.title,
    artwork: music.artwork,
    description: music.description,
    worksNum: positiveInteger(result?.videos, result?.pages, result?.page) || 1,
  };
}

function toArtistItem(result) {
  const mid = positiveInteger(result?.mid);
  if (!mid) {
    return null;
  }
  return {
    id: String(mid),
    mid,
    name: cleanText(result?.uname) || "未知UP主",
    avatar: normalizeHttpUrl(result?.upic),
    fans: positiveInteger(result?.fans),
    description: cleanText(result?.usign),
    worksNum: positiveInteger(result?.videos),
  };
}

async function fetchSearchData(
  keyword,
  page,
  searchType,
  orderOverride = "",
) {
  const params = {
    search_type: searchType,
    keyword,
    page,
    page_size: SEARCH_PAGE_SIZE,
    platform: "pc",
  };
  if (searchType === "video") {
    params.order = orderOverride || searchOrderValue();
    if (searchMusicOnlyValue()) {
      params.tids = 3;
    }
  } else if (searchType === "bili_user") {
    params.user_type = 0;
  }
  const json = await requestJson("/x/web-interface/wbi/search/type", {
    requiresWbi: true,
    params,
  });
  return json?.data || {};
}

async function search(keyword, page, type) {
  const query = cleanText(keyword);
  const pageNumber = normalizePage(page);
  if (!query) {
    return { isEnd: true, data: [] };
  }

  if (type === "artist") {
    const data = await fetchSearchData(query, pageNumber, "bili_user");
    const items = dedupeMediaItems(
      (Array.isArray(data.result) ? data.result : [])
        .map(toArtistItem)
        .filter(Boolean),
    );
    return {
      isEnd: !hasNextSearchPage(data, pageNumber, items.length),
      data: items,
    };
  }

  if (type === "playlist") {
    return searchPlaylists(query, pageNumber);
  }

  if (type === "music" || type === "album") {
    const data = await fetchSearchData(query, pageNumber, "video");
    const rawItems = filterRawSearchResults(data.result);
    const mapper = type === "album" ? toAlbumItem : toMusicItem;
    let items = dedupeMediaItems(rawItems.map(mapper).filter(Boolean));
    if (type === "album") {
      items = await enrichAlbumWorksCounts(items);
    }
    return {
      isEnd: !hasNextSearchPage(data, pageNumber, items.length),
      data: items,
    };
  }

  return { isEnd: true, data: [] };
}

function derivedPlaylistId(keyword, ownerKey = "all", order = "") {
  const suffix = order ? `:${order}` : "";
  return `derived:${encodeURIComponent(cleanText(keyword))}:${ownerKey}${suffix}`;
}

function parseDerivedPlaylistId(value) {
  const match = String(value || "").match(
    /^derived:([^:]+):(all|up-\d+)(?::([a-z]+))?$/,
  );
  if (!match) {
    return null;
  }
  try {
    return {
      keyword: decodeURIComponent(match[1]),
      ownerKey: match[2],
      order: match[3] || "",
    };
  } catch (_) {
    return null;
  }
}

function buildDerivedPlaylistItems(keyword, tracks, order = "") {
  const groups = new Map();
  tracks.forEach((track) => {
    const mid = positiveInteger(track?.ownerMid);
    if (!mid) {
      return;
    }
    if (!groups.has(mid)) {
      groups.set(mid, []);
    }
    groups.get(mid).push(track);
  });

  const result = [...groups.entries()]
    .filter(([, items]) => items.length >= 2)
    .sort((left, right) => right[1].length - left[1].length)
    .slice(0, 8)
    .map(([mid, items]) => ({
      id: derivedPlaylistId(keyword, `up-${mid}`, order),
      title: `${items[0].artist} · ${keyword}`,
      artist: items[0].artist,
      artwork: items[0].artwork,
      worksNum: items.length,
      description: `根据关键字“${keyword}”聚合的UP主曲目`,
      sourceType: "derived",
      derivedOwnerKey: `up-${mid}`,
      ownerMid: mid,
      keyword,
      searchOrder: order || undefined,
    }));

  if (tracks.length > 0) {
    result.push({
      id: derivedPlaylistId(keyword, "all", order),
      title: `${keyword} · 搜索结果歌单`,
      artist: "Bilibili",
      artwork: tracks[0].artwork,
      worksNum: tracks.length,
      description: `关键字“${keyword}”的当前搜索结果`,
      sourceType: "derived",
      keyword,
      searchOrder: order || undefined,
    });
  }
  return result;
}

async function fetchDerivedTracks(keyword, page, order = "") {
  const pageNumber = normalizePage(page);
  const cacheKey = `${normalizeMatchText(keyword)}:${pageNumber}:${order}`;
  const cached = getTimedCache(derivedPlaylistCache, cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const data = await fetchSearchData(keyword, pageNumber, "video", order);
  const rawItems = filterRawSearchResults(data.result);
  const tracks = dedupeMediaItems(
    rawItems.map(toMusicItem).filter(Boolean),
  );
  const result = {
    tracks,
    hasMore: hasNextSearchPage(data, pageNumber, rawItems.length),
  };
  return setTimedCache(
    derivedPlaylistCache,
    cacheKey,
    result,
    PLAYLIST_SEARCH_TTL,
  );
}

function toPlaylistItemFromUpCollection(item, collectionType, artistByMid) {
  const meta = item?.meta || item || {};
  const mid = positiveInteger(meta.mid, item?.mid);
  const seasonId = positiveInteger(
    meta.season_id,
    meta.series_id,
    meta.id,
    item?.season_id,
    item?.series_id,
    item?.id,
  );
  if (!mid || !seasonId) {
    return null;
  }

  const type = collectionType === "series" ? "series" : "season";
  return {
    id: `${type}:${mid}:${seasonId}`,
    type,
    mid,
    seasonId,
    title: cleanText(meta.name || meta.title) || "Bilibili 合集",
    artist: cleanText(artistByMid?.get(mid)) || cleanText(meta.upper?.name),
    artwork: normalizeHttpUrl(meta.cover),
    description: cleanText(meta.description),
    worksNum: positiveInteger(meta.total),
    sourceType: "real",
  };
}

async function fetchUpCollections(mid, artistByMid) {
  const numericMid = positiveInteger(mid);
  if (!numericMid) {
    return [];
  }
  const cached = getTimedCache(upCollectionsCache, String(numericMid));
  if (cached !== undefined) {
    return cached.map((item) => ({
      ...item,
      artist: item.artist || cleanText(artistByMid?.get(numericMid)),
    }));
  }

  try {
    const json = await requestJson("/x/polymer/web-space/seasons_series_list", {
      requiresWbi: true,
      params: {
        mid: numericMid,
        page_num: 1,
        page_size: 20,
      },
    });
    const lists = json?.data?.items_lists || {};
    const collections = [
      ...(Array.isArray(lists.seasons_list) ? lists.seasons_list : []).map(
        (item) => toPlaylistItemFromUpCollection(item, "season", artistByMid),
      ),
      ...(Array.isArray(lists.series_list) ? lists.series_list : []).map(
        (item) => toPlaylistItemFromUpCollection(item, "series", artistByMid),
      ),
    ].filter(Boolean);
    return setTimedCache(
      upCollectionsCache,
      String(numericMid),
      collections,
      PLAYLIST_SEARCH_TTL,
    );
  } catch (_) {
    return [];
  }
}

async function searchRealCollections(keyword, tracks, users) {
  const artistByMid = new Map();
  users.forEach((user) => {
    artistByMid.set(positiveInteger(user?.mid), user?.name);
  });
  tracks.forEach((track) => {
    const mid = positiveInteger(track?.ownerMid);
    if (mid && !artistByMid.has(mid)) {
      artistByMid.set(mid, track?.artist);
    }
  });

  const mids = [...artistByMid.keys()]
    .filter((mid) => mid > 0)
    .slice(0, MAX_COLLECTION_UPS);
  const collections = [];
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < mids.length) {
      const index = nextIndex;
      nextIndex += 1;
      const items = await fetchUpCollections(mids[index], artistByMid);
      collections.push(...items);
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(2, Math.max(1, mids.length)) },
      () => worker(),
    ),
  );

  const query = normalizeMatchText(keyword);
  const matched = [];
  const related = [];
  collections.forEach((collection) => {
    const searchable = normalizeMatchText(
      `${collection.title} ${collection.description} ${collection.artist}`,
    );
    if (query && searchable.includes(query)) {
      matched.push(collection);
    } else {
      related.push(collection);
    }
  });
  matched.sort(
    (left, right) => (right.worksNum || 0) - (left.worksNum || 0),
  );
  related.sort(
    (left, right) => (right.worksNum || 0) - (left.worksNum || 0),
  );
  return [...matched, ...related].slice(0, MAX_REAL_COLLECTION_RESULTS);
}

async function searchPlaylists(keyword, page, order = "") {
  const pageNumber = normalizePage(page);
  const derived = await fetchDerivedTracks(keyword, pageNumber, order);
  let realCollections = [];
  if (pageNumber === 1) {
    let users = [];
    try {
      const userData = await fetchSearchData(keyword, 1, "bili_user");
      users = (Array.isArray(userData.result) ? userData.result : [])
        .map(toArtistItem)
        .filter(Boolean);
    } catch (_) {
      users = [];
    }
    realCollections = await searchRealCollections(
      keyword,
      derived.tracks,
      users,
    );
  }

  return {
    isEnd: !derived.hasMore,
    data: [
      ...realCollections,
      ...buildDerivedPlaylistItems(keyword, derived.tracks, order),
    ],
  };
}

async function getRecommendPlaylistTags() {
  const pinned = RECOMMEND_TAG_DEFINITIONS.filter((tag) => tag.pinned).map(
    (tag) => ({
      id: tag.id,
      title: tag.title,
    }),
  );
  const groups = new Map();
  RECOMMEND_TAG_DEFINITIONS.filter((tag) => !tag.pinned).forEach((tag) => {
    const title = tag.group || "推荐";
    if (!groups.has(title)) {
      groups.set(title, []);
    }
    groups.get(title).push({
      id: tag.id,
      title: tag.title,
    });
  });
  return {
    pinned,
    data: [...groups.entries()].map(([title, data]) => ({
      title,
      data,
    })),
  };
}

async function getRecommendPlaylistsByTag(tag, page) {
  const tagId = String(tag?.id || "").trim();
  const definition =
    RECOMMEND_TAG_DEFINITIONS.find((item) => item.id === tagId) ||
    RECOMMEND_TAG_DEFINITIONS.find(
      (item) => item.title === cleanText(tag?.title),
    );
  const resolved = definition || {
    id: tagId || `custom:${normalizeMatchText(tag?.title)}`,
    title: cleanText(tag?.title) || "推荐歌单",
    query: cleanText(tag?.title) || "音乐",
    order: "",
  };
  const pageNumber = normalizePage(page);
  const cacheKey = `${resolved.id}:${pageNumber}`;
  const cached = getTimedCache(recommendPlaylistCache, cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const result = await searchPlaylists(
    resolved.query,
    pageNumber,
    resolved.order,
  );
  return setTimedCache(
    recommendPlaylistCache,
    cacheKey,
    result,
    RECOMMEND_CACHE_TTL,
  );
}

async function getArtistWorks(artistItem, page, type) {
  if (type !== "music" && type !== "album") {
    return { isEnd: true, data: [] };
  }
  const mid = positiveInteger(artistItem?.mid, artistItem?.id);
  if (!mid) {
    return { isEnd: true, data: [] };
  }

  const pageNumber = normalizePage(page);
  const pageSize = 30;
  try {
    const json = await requestJson("/x/space/wbi/arc/search", {
      requiresWbi: true,
      params: {
        mid,
        ps: pageSize,
        pn: pageNumber,
        tid: 0,
        order: "pubdate",
        keyword: "",
        platform: "web",
        web_location: 1550101,
        order_avoided: true,
        dm_img_list: "[]",
        dm_img_str: "V2ViR0wgMS4wIChPcGVuR0wgRVMgMi4wIENocm9taXVtKQ",
        dm_cover_img_str:
          "QU5HTEUgKE5WSURJQSwgTlZJRElBIEdlRm9yY2UgR1RYIDE2NTAgKDB4MDAwMDFGOTEpIERpcmVjdDNEMTEgdnNfNV8wIHBzXzVfMCwgRDNEMTEpR29vZ2xlIEluYy4gKE5WSURJQS",
        dm_img_inter: '{"ds":[],"wh":[0,0,0],"of":[0,0,0]}',
      },
    });
    const data = json?.data || {};
    const list = data.list?.vlist;
    const items = (Array.isArray(list) ? list : [])
      .map((item) =>
        toMusicItem({
          ...item,
          mid: positiveInteger(item.mid) || mid,
          duration: item.duration || item.length,
        }),
      )
      .filter(Boolean);
    const total = positiveInteger(data.page?.count);
    return {
      isEnd:
        items.length === 0 ||
        (total > 0 ? pageNumber * pageSize >= total : items.length < pageSize),
      data: items,
    };
  } catch (error) {
    return {
      isEnd: true,
      data: [],
      error: error?.message || "UP主投稿加载失败",
    };
  }
}

async function fetchVideoView(item) {
  const aid = positiveInteger(item?.aid);
  const bvid = String(item?.bvid || "").trim();
  if (!aid && !bvid) {
    throw pluginError("Missing Bilibili aid or bvid.");
  }

  const json = await requestJson("/x/web-interface/view", {
    params: bvid ? { bvid } : { aid },
  });
  const data = json?.data || {};
  const pages =
    Array.isArray(data.pages) && data.pages.length > 0
      ? data.pages
      : data.cid
        ? [
            {
              cid: data.cid,
              page: 1,
              part: data.title,
              duration: data.duration,
            },
          ]
        : [];

  if (pages.length === 0) {
    throw pluginError("Bilibili returned no playable video parts.");
  }

  return { data, pages };
}

async function enrichAlbumWorksCounts(items) {
  if (!Array.isArray(items) || items.length === 0) {
    return [];
  }

  const result = new Array(items.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      const item = items[index];
      const key = String(item?.bvid || item?.aid || item?.id || "");
      const cached = getTimedCache(albumWorksCountCache, key);
      if (cached !== undefined) {
        result[index] = { ...item, worksNum: cached || item.worksNum || 1 };
        continue;
      }
      try {
        const view = await fetchVideoView(item);
        const count = Math.max(1, view.pages.length);
        setTimedCache(albumWorksCountCache, key, count);
        result[index] = { ...item, worksNum: count };
      } catch (_) {
        result[index] = item;
      }
    }
  };

  const concurrency = Math.min(4, items.length);
  await Promise.all(
    Array.from({ length: concurrency }, () => worker()),
  );
  return result;
}

function selectVideoPage(view, item) {
  const cid = positiveInteger(item?.cid);
  if (cid) {
    const byCid = view.pages.find((page) => positiveInteger(page?.cid) === cid);
    if (byCid) {
      return byCid;
    }
  }

  const pageNumber = normalizePage(item?.page);
  return view.pages[pageNumber - 1] || view.pages[0];
}

function toMusicItemFromView(item, view, pageInfo) {
  const data = view.data;
  const aid = positiveInteger(data?.aid, item?.aid);
  const bvid = String(data?.bvid || item?.bvid || "").trim();
  const cid = positiveInteger(pageInfo?.cid);
  const multiPart = view.pages.length > 1;
  const title = multiPart
    ? cleanText(pageInfo?.part)
    : cleanText(data?.title) || cleanText(item?.title);
  const duration =
    durationToSeconds(pageInfo?.duration) ||
    durationToSeconds(data?.duration) ||
    durationToSeconds(item?.duration);

  return {
    id:
      multiPart && cid
        ? `${bvid || `av${aid}`}:${cid}`
        : bvid || item?.id || String(aid),
    aid,
    bvid,
    cid,
    page: positiveInteger(pageInfo?.page) || 1,
    artist:
      cleanText(data?.owner?.name) || cleanText(item?.artist) || "未知UP主",
    title: title || cleanText(item?.title) || "未命名视频",
    album: cleanText(data?.title) || cleanText(item?.album),
    artwork:
      normalizeHttpUrl(data?.pic) || normalizeHttpUrl(item?.artwork),
    duration,
    description: cleanText(data?.desc || data?.description),
    isSpoken: isSpokenContent(title, duration),
  };
}

async function getMusicInfo(musicItem) {
  const view = await fetchVideoView(musicItem);
  const pageInfo = selectVideoPage(view, musicItem);
  const baseItem = toMusicItemFromView(musicItem, view, pageInfo);
  if (baseItem.isSpoken) {
    return baseItem;
  }

  try {
    const match = await resolveMetadataMatch(baseItem);
    if (!match) {
      return baseItem;
    }
    const detail = await resolveNeteaseDetail(match);
    const candidate = match.candidate;
    return {
      ...baseItem,
      title: detail?.title || candidate.title || baseItem.title,
      artist:
        detail?.artist || candidate.artist || baseItem.artist,
      album: detail?.album || candidate.album || baseItem.album,
      artwork: detail?.artwork || baseItem.artwork,
      alias:
        (detail?.aliases || candidate.aliases || []).join(" / ") ||
        baseItem.alias,
      metadataProvider: "netease",
      metadataId: candidate.id,
      metadataScore: match.score,
    };
  } catch (_) {
    return baseItem;
  }
}

async function getLyric(musicItem) {
  const empty = {
    rawLrc: "",
    translation: "",
    romanization: "",
  };
  if (!metadataEnabled()) {
    return empty;
  }
  if (
    musicItem?.isSpoken ||
    isSpokenContent(musicItem?.title, musicItem?.duration)
  ) {
    return empty;
  }

  try {
    if (musicItem?.metadataProvider === "netease" && musicItem?.metadataId) {
      return await resolveNeteaseLyric({
        candidate: { id: String(musicItem.metadataId) },
      });
    }
    const match = await resolveMetadataMatch(musicItem);
    if (!match) {
      return empty;
    }
    return await resolveNeteaseLyric(match);
  } catch (_) {
    return empty;
  }
}

async function getAlbumInfo(albumItem, page) {
  if (normalizePage(page) > 1) {
    return { isEnd: true, musicList: [] };
  }

  const view = await fetchVideoView(albumItem);
  const data = view.data;
  const musicList = view.pages
    .map((pageInfo) => toMusicItemFromView(albumItem, view, pageInfo))
    .filter(Boolean);

  return {
    isEnd: true,
    musicList,
    albumItem: {
      id: albumItem?.id,
      aid: positiveInteger(data?.aid, albumItem?.aid),
      bvid: String(data?.bvid || albumItem?.bvid || ""),
      artist:
        cleanText(data?.owner?.name) ||
        cleanText(albumItem?.artist) ||
        "未知UP主",
      title: cleanText(data?.title) || cleanText(albumItem?.title),
      artwork:
        normalizeHttpUrl(data?.pic) ||
        normalizeHttpUrl(albumItem?.artwork),
      description: cleanText(data?.desc),
      worksNum: view.pages.length,
    },
  };
}

function audioCandidates(data) {
  const dash = data?.dash || {};
  const candidates = [];

  const pushCandidate = (audio) => {
    if (!audio || typeof audio !== "object") {
      return;
    }
    const url = normalizeHttpUrl(audio.baseUrl || audio.base_url);
    if (!url) {
      return;
    }
    candidates.push({
      id: positiveInteger(audio.id),
      bandwidth: positiveInteger(audio.bandwidth),
      url,
      backupUrls: [
        ...(Array.isArray(audio.backupUrl) ? audio.backupUrl : []),
        ...(Array.isArray(audio.backup_url) ? audio.backup_url : []),
      ]
        .map(normalizeHttpUrl)
        .filter(Boolean),
    });
  };

  if (Array.isArray(dash.audio)) {
    dash.audio.forEach(pushCandidate);
  }
  pushCandidate(dash.flac?.audio);
  pushCandidate(dash.dolby?.audio);

  const seen = new Set();
  return candidates
    .filter((candidate) => {
      if (seen.has(candidate.url)) {
        return false;
      }
      seen.add(candidate.url);
      return true;
    })
    .sort((left, right) => left.bandwidth - right.bandwidth);
}

function pickAudioCandidate(candidates, quality) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return null;
  }

  if (quality === "low") {
    return candidates[0];
  }
  if (quality === "standard") {
    return candidates[Math.min(1, candidates.length - 1)];
  }
  if (quality === "high") {
    return candidates[Math.min(2, candidates.length - 1)];
  }
  return candidates[candidates.length - 1];
}

function audioQualityLabel(candidate) {
  const ids = {
    30216: "64K",
    30232: "132K",
    30280: "192K",
    30250: "Dolby",
    30251: "Hi-Res",
  };
  if (ids[candidate.id]) {
    return ids[candidate.id];
  }
  if (candidate.bandwidth > 0) {
    return `${Math.round(candidate.bandwidth / 1000)} kbps`;
  }
  return "Bilibili Audio";
}

function playbackHeaders(session, item) {
  const identity = String(item?.bvid || "").trim()
    ? String(item.bvid)
    : `av${positiveInteger(item?.aid)}`;
  return {
    "user-agent": USER_AGENT,
    referer: `https://www.bilibili.com/video/${identity}`,
    origin: "https://www.bilibili.com",
    accept: "*/*",
    ...(session?.cookie ? { cookie: session.cookie } : {}),
  };
}

async function getMediaSource(musicItem, quality) {
  const view = await fetchVideoView(musicItem);
  const pageInfo = selectVideoPage(view, musicItem);
  const cid = positiveInteger(pageInfo?.cid);
  if (!cid) {
    throw pluginError("Bilibili returned a video part without cid.");
  }

  const aid = positiveInteger(view.data?.aid, musicItem?.aid);
  const bvid = String(view.data?.bvid || musicItem?.bvid || "").trim();
  const identityParams = bvid ? { bvid } : { avid: aid };
  const json = await requestJson("/x/player/wbi/playurl", {
    requiresWbi: true,
    params: {
      ...identityParams,
      cid,
      fnval: 4048,
      fnver: 0,
      qn: 80,
      fourk: 1,
    },
  });

  const data = json?.data || {};
  const selected = pickAudioCandidate(audioCandidates(data), quality);
  if (selected) {
    const session = await ensureSession();
    return {
      url: selected.url,
      backupUrls: selected.backupUrls,
      headers: playbackHeaders(session, { aid, bvid }),
      maxAge: 0,
      quality: audioQualityLabel(selected),
    };
  }

  const fallbackUrl = normalizeHttpUrl(data?.durl?.[0]?.url);
  if (fallbackUrl) {
    const session = await ensureSession();
    return {
      url: fallbackUrl,
      headers: playbackHeaders(session, { aid, bvid }),
      maxAge: 0,
      quality: "Bilibili Audio",
    };
  }

  throw pluginError("Bilibili returned no playable audio stream.");
}

function parsePlaylistId(urlLike) {
  const value = String(urlLike || "").trim();
  const patterns = [
    /^\s*(\d+)\s*$/,
    /(?:^|[?&])fid=(\d+)/i,
    /(?:^|[?&])media_id=(\d+)/i,
    /\/playlist\/pl(\d+)/i,
    /\/list\/ml(\d+)/i,
  ];

  for (const pattern of patterns) {
    const match = value.match(pattern);
    if (match?.[1]) {
      return match[1];
    }
  }
  return "";
}

function firstUrlInText(value) {
  const match = String(value || "").match(/https?:\/\/[^\s]+/i);
  return match ? match[0].replace(/[),，。！？!?]+$/, "") : "";
}

async function expandShortVideoUrl(urlLike) {
  const directUrl = firstUrlInText(urlLike);
  if (!directUrl || !/(^|\.)b23\.tv$/i.test(new URL(directUrl).hostname)) {
    return directUrl;
  }

  const response = await axios.get(directUrl, {
    timeout: METADATA_TIMEOUT,
    maxRedirects: 0,
    validateStatus: (status) => status >= 200 && status < 400,
    headers: COMMON_HEADERS,
  });
  const location =
    response.headers?.location ||
    response.headers?.get?.("location") ||
    response.request?.res?.responseUrl;
  return location ? new URL(location, directUrl).href : directUrl;
}

function parseVideoReference(value) {
  const text = String(value || "");
  const bvid =
    text.match(/\b(BV[0-9A-Za-z]{10})\b/)?.[1] ||
    text.match(/[?&]bvid=(BV[0-9A-Za-z]{10})/i)?.[1] ||
    "";
  const aid = positiveInteger(
    text.match(/[?&]aid=(\d+)/i)?.[1] ||
      text.match(/\bav(\d+)\b/i)?.[1] ||
      text.match(/\/av(\d+)/i)?.[1],
  );
  const page = normalizePage(
    text.match(/[?&]p=(\d+)/i)?.[1] ||
      text.match(/[?&]page=(\d+)/i)?.[1],
  );
  return { bvid, aid, page };
}

function parsePlaylistSource(value) {
  const text = String(value || "").trim();
  if (!text) {
    return null;
  }

  const composed = text.match(/^(season|series):(\d+):(\d+)$/);
  if (composed) {
    return {
      type: composed[1],
      mid: positiveInteger(composed[2]),
      seasonId: positiveInteger(composed[3]),
    };
  }

  const listMatch = text.match(
    /space\.bilibili\.com\/(\d+)\/lists\/(\d+)/i,
  );
  if (listMatch) {
    const typeMatch = text.match(/[?&]type=(season|series)/i);
    return {
      type: typeMatch?.[1]?.toLowerCase() === "series" ? "series" : "season",
      mid: positiveInteger(listMatch[1]),
      seasonId: positiveInteger(listMatch[2]),
    };
  }

  const collectionMatch = text.match(
    /space\.bilibili\.com\/(\d+)\/channel\/collectiondetail\?[^#]*\bsid=(\d+)/i,
  );
  if (collectionMatch) {
    return {
      type: "season",
      mid: positiveInteger(collectionMatch[1]),
      seasonId: positiveInteger(collectionMatch[2]),
    };
  }

  const seriesMatch = text.match(
    /space\.bilibili\.com\/(\d+)\/channel\/seriesdetail\?[^#]*\bsid=(\d+)/i,
  );
  if (seriesMatch) {
    return {
      type: "series",
      mid: positiveInteger(seriesMatch[1]),
      seasonId: positiveInteger(seriesMatch[2]),
    };
  }

  const mediaId = parsePlaylistId(text);
  return mediaId ? { type: "favorite", mediaId } : null;
}

function toMusicItemFromSeasonArchive(archive, info = {}) {
  const aid = positiveInteger(archive?.aid);
  const bvid = String(archive?.bvid || "").trim();
  if (!aid && !bvid) {
    return null;
  }

  const title = cleanText(archive?.title) || "未命名视频";
  const duration = durationToSeconds(archive?.duration);
  return {
    id: bvid || String(aid),
    aid,
    bvid,
    artist:
      cleanText(info?.upper?.name || info?.name) || "Bilibili 合集",
    title,
    album: cleanText(info?.name) || "Bilibili 合集",
    artwork: normalizeHttpUrl(archive?.pic || info?.cover),
    duration,
    description: cleanText(archive?.desc),
    isSpoken: isSpokenContent(title, duration),
  };
}

async function fetchSeasonPage(mid, seasonId, page) {
  const pageNumber = normalizePage(page);
  const json = await requestJson("/x/polymer/web-space/seasons_archives_list", {
    requiresWbi: true,
    params: {
      mid,
      season_id: seasonId,
      page_num: pageNumber,
      page_size: FAVORITE_PAGE_SIZE,
      sort_reverse: false,
    },
  });
  const data = json?.data || {};
  const info = data.meta || {};
  const pageInfo = data.page || {};
  const musicList = (Array.isArray(data.archives) ? data.archives : [])
    .map((archive) => toMusicItemFromSeasonArchive(archive, info))
    .filter(Boolean);
  const total = positiveInteger(pageInfo.total, info.total);
  const pageSize = positiveInteger(pageInfo.page_size) || FAVORITE_PAGE_SIZE;
  return {
    musicList,
    hasMore: total > pageNumber * pageSize,
    pageNumber,
    info,
  };
}

async function importMusicItem(urlLike) {
  const expanded = await expandShortVideoUrl(urlLike);
  const reference = parseVideoReference(expanded || urlLike);
  if (!reference.bvid && !reference.aid) {
    throw pluginError("无法识别 B 站视频链接或 BV/av 号。");
  }

  const placeholder = {
    id: reference.bvid || String(reference.aid),
    aid: reference.aid,
    bvid: reference.bvid,
    page: reference.page,
    title: "",
    artist: "",
  };
  const view = await fetchVideoView(placeholder);
  const pageInfo = selectVideoPage(view, placeholder);
  return toMusicItemFromView(placeholder, view, pageInfo);
}

function toMusicItemFromFavorite(media) {
  if (positiveInteger(media?.type) !== 2) {
    return null;
  }

  const aid = positiveInteger(media?.aid, media?.id);
  const bvid = String(media?.bvid || media?.bv_id || "").trim();
  if (!aid && !bvid) {
    return null;
  }

  const title = cleanText(media?.title) || "未命名视频";
  const duration = durationToSeconds(media?.duration);
  return {
    id: bvid || String(aid),
    aid,
    bvid,
    artist: cleanText(media?.upper?.name) || "未知UP主",
    title,
    album: "Bilibili 收藏夹",
    artwork: normalizeHttpUrl(media?.cover),
    duration,
    isSpoken: isSpokenContent(title, duration),
  };
}

async function fetchFavoritePage(mediaId, page) {
  const pageNumber = normalizePage(page);
  let json;
  try {
    json = await requestJson("/x/v3/fav/resource/list", {
      params: {
        media_id: mediaId,
        platform: "web",
        pn: pageNumber,
        ps: FAVORITE_PAGE_SIZE,
      },
    });
  } catch (error) {
    if (error?.code === 11010 || error?.code === -403 || error?.code === -404) {
      throw pluginError(
        "该收藏夹不可访问，可能不是公开收藏夹。",
        { code: error.code, cause: error },
      );
    }
    throw error;
  }

  const data = json?.data || {};
  const musicList = (Array.isArray(data.medias) ? data.medias : [])
    .map(toMusicItemFromFavorite)
    .filter(Boolean);
  return {
    musicList,
    hasMore: Boolean(data.has_more),
    pageNumber,
    info: data.info || {},
  };
}

function playlistSourceFromItem(playlistItem) {
  if (playlistItem?.type === "season" || playlistItem?.type === "series") {
    const mid = positiveInteger(playlistItem?.mid);
    const seasonId = positiveInteger(playlistItem?.seasonId);
    if (mid && seasonId) {
      return { type: playlistItem.type, mid, seasonId };
    }
  }
  if (playlistItem?.mediaId || playlistItem?.remoteId) {
    return {
      type: "favorite",
      mediaId: String(playlistItem.mediaId || playlistItem.remoteId),
    };
  }

  const composed = String(playlistItem?.id || "").match(
    /^(season|series):(\d+):(\d+)$/,
  );
  if (composed) {
    return {
      type: composed[1],
      mid: positiveInteger(composed[2]),
      seasonId: positiveInteger(composed[3]),
    };
  }

  return parsePlaylistSource(
    playlistItem?.urlLike || playlistItem?.sourceUrl || playlistItem?.id,
  );
}

async function fetchPlaylistSourcePage(source, page) {
  if (source.type === "favorite") {
    return fetchFavoritePage(source.mediaId, page);
  }
  return fetchSeasonPage(source.mid, source.seasonId, page);
}

async function getDerivedPlaylistInfo(playlistItem, derived, page) {
  const data = await fetchDerivedTracks(derived.keyword, page, derived.order);
  const ownerMid =
    derived.ownerKey === "all"
      ? 0
      : positiveInteger(derived.ownerKey.replace(/^up-/, ""));
  const musicList = ownerMid
    ? data.tracks.filter(
        (item) => positiveInteger(item?.ownerMid) === ownerMid,
      )
    : data.tracks;
  return {
    isEnd: !data.hasMore,
    musicList,
    playlistItem: {
      ...playlistItem,
      id: playlistItem?.id || derivedPlaylistId(derived.keyword, derived.ownerKey),
      type: "derived",
      sourceType: "derived",
      title:
        cleanText(playlistItem?.title) ||
        `${derived.keyword} · 搜索结果歌单`,
      artist: cleanText(playlistItem?.artist) || "Bilibili",
      artwork:
        normalizeHttpUrl(playlistItem?.artwork) ||
        normalizeHttpUrl(musicList[0]?.artwork),
      worksNum: musicList.length,
      keyword: derived.keyword,
      derivedOwnerKey: derived.ownerKey,
      searchOrder: derived.order || undefined,
    },
  };
}

async function getPlaylistInfo(playlistItem, page) {
  const derived = parseDerivedPlaylistId(playlistItem?.id);
  if (derived) {
    return getDerivedPlaylistInfo(playlistItem, derived, page);
  }

  const source = playlistSourceFromItem(playlistItem);
  if (!source) {
    throw pluginError("无法识别 Bilibili 歌单、合集或收藏夹。");
  }

  const result = await fetchPlaylistSourcePage(source, page);
  const isFavorite = source.type === "favorite";
  return {
    isEnd: !result.hasMore,
    musicList: result.musicList,
    playlistItem:
      normalizePage(page) === 1
        ? {
            id:
              playlistItem?.id ||
              (isFavorite
                ? `fav:${source.mediaId}`
                : `${source.type}:${source.mid}:${source.seasonId}`),
            type: source.type,
            sourceType: "real",
            ...(isFavorite
              ? {
                  mediaId: source.mediaId,
                  remoteId: source.mediaId,
                }
              : {
                  mid: source.mid,
                  seasonId: source.seasonId,
                }),
            title:
              cleanText(result.info.title || result.info.name) ||
              (isFavorite ? "Bilibili 收藏夹" : "Bilibili 合集"),
            artist: cleanText(result.info.upper?.name || result.info.name),
            artwork: normalizeHttpUrl(result.info.cover),
            worksNum: positiveInteger(
              result.info.media_count,
              result.info.total,
            ),
            description: cleanText(result.info.intro || result.info.description),
          }
        : undefined,
  };
}

async function importPlaylist(urlLike) {
  const source = parsePlaylistSource(urlLike);
  if (!source) {
    throw pluginError(
      "无法识别歌单。请输入公开收藏夹 ID 或 B 站合集/系列链接。",
    );
  }

  const tracks = [];
  let page = 1;
  while (true) {
    const result = await fetchPlaylistSourcePage(source, page);
    tracks.push(...result.musicList);
    if (!result.hasMore || result.musicList.length === 0) {
      break;
    }
    if (tracks.length >= MAX_FAVORITE_ITEMS) {
      throw pluginError(
        `歌单超过 ${MAX_FAVORITE_ITEMS} 首，已停止导入。`,
      );
    }
    page += 1;
  }
  return tracks;
}

function toMusicItemFromRanking(result) {
  const aid = positiveInteger(result?.aid);
  const bvid = String(result?.bvid || "").trim();
  if (!aid && !bvid) {
    return null;
  }

  const title = cleanText(result?.title) || "未命名视频";
  const duration = durationToSeconds(result?.duration);
  return {
    id: bvid || String(aid),
    aid,
    bvid,
    artist: cleanText(result?.owner?.name) || "未知UP主",
    title,
    album: cleanText(result?.tname) || "Bilibili 排行榜",
    artwork: normalizeHttpUrl(result?.pic),
    duration,
    description: cleanText(result?.desc),
    isSpoken: isSpokenContent(title, duration),
  };
}

async function getTopLists() {
  return [
    {
      title: "Bilibili",
      data: [
        {
          id: "ranking:1003",
          rid: 1003,
          title: "音乐排行榜",
          artwork:
            "https://s1.hdslb.com/bfs/static/jinkela/popular/assets/icon_rank.png",
        },
        {
          id: "ranking:0",
          rid: 0,
          title: "全站排行榜",
          artwork:
            "https://s1.hdslb.com/bfs/static/jinkela/popular/assets/icon_rank.png",
        },
      ],
    },
  ];
}

async function getTopListDetail(topListItem, page) {
  if (normalizePage(page) > 1) {
    return { isEnd: true, musicList: [], topListItem };
  }

  const rid =
    positiveInteger(topListItem?.rid) ||
    positiveInteger(String(topListItem?.id || "").replace(/^\D+/, ""));
  const json = await requestJson("/x/web-interface/ranking/v2", {
    params: {
      rid: rid || 1003,
      type: "all",
    },
  });
  const musicList = (Array.isArray(json?.data?.list) ? json.data.list : [])
    .map(toMusicItemFromRanking)
    .filter(Boolean);

  return {
    isEnd: true,
    topListItem,
    musicList,
  };
}

function mapBilibiliComment(item) {
  if (!item || typeof item !== "object") {
    return null;
  }
  const rpid = positiveInteger(item.rpid);
  const member = item.member || {};
  const content = item.content || {};
  const location = cleanText(item.reply_control?.location);
  const replies = (Array.isArray(item.replies) ? item.replies : [])
    .map(mapBilibiliComment)
    .filter(Boolean);

  return {
    id: rpid ? String(rpid) : undefined,
    nickName: cleanText(member.uname) || "未知用户",
    avatar: normalizeHttpUrl(member.avatar),
    comment: cleanText(content.message),
    like: positiveInteger(item.like),
    createAt: positiveInteger(item.ctime) * 1000,
    location: location.startsWith("IP属地：") ? location.slice(5) : location,
    replies,
  };
}

async function getMusicComments(musicItem, page) {
  const pageNumber = normalizePage(page);
  let aid = positiveInteger(musicItem?.aid);
  if (!aid && (musicItem?.bvid || musicItem?.aid)) {
    const view = await fetchVideoView(musicItem);
    aid = positiveInteger(view?.data?.aid);
  }
  if (!aid) {
    return { isEnd: true, data: [] };
  }

  const cacheKey = `${aid}:${pageNumber}`;
  const cached = getTimedCache(commentPageCache, cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const offsetKey = `${aid}:${pageNumber}`;
  const nextOffset = pageNumber > 1 ? commentOffsets.get(offsetKey) : null;
  if (pageNumber > 1 && !nextOffset) {
    return { isEnd: true, data: [] };
  }

  try {
    const json = await requestJson("/x/v2/reply/wbi/main", {
      requiresWbi: true,
      params: {
        type: 1,
        oid: aid,
        mode: 2,
        plat: 1,
        web_location: 1315875,
        ...(nextOffset
          ? { pagination_str: JSON.stringify({ offset: nextOffset }) }
          : {}),
      },
    });
    const data = json?.data || {};
    const cursor = data.cursor || {};
    const raw = [
      ...(pageNumber === 1 && data.top?.upper ? [data.top.upper] : []),
      ...(pageNumber === 1 && data.top?.admin ? [data.top.admin] : []),
      ...(pageNumber === 1 && data.top?.vote ? [data.top.vote] : []),
      ...(pageNumber === 1 && Array.isArray(data.hots) ? data.hots : []),
      ...(Array.isArray(data.replies) ? data.replies : []),
    ];
    const unique = new Map();
    raw.forEach((item) => {
      const mapped = mapBilibiliComment(item);
      if (mapped) {
        unique.set(mapped.id || `${mapped.nickName}:${mapped.createAt}`, mapped);
      }
    });

    const resolvedNextOffset =
      cursor?.pagination_reply?.next_offset || cursor?.next_offset || "";
    if (resolvedNextOffset) {
      commentOffsets.set(`${aid}:${pageNumber + 1}`, resolvedNextOffset);
    }
    const result = {
      isEnd:
        cursor.is_end === true ||
        cursor.is_end === 1 ||
        String(cursor.is_end).toLowerCase() === "true" ||
        !resolvedNextOffset,
      data: [...unique.values()],
    };
    return setTimedCache(
      commentPageCache,
      cacheKey,
      result,
      COMMENT_CACHE_TTL,
    );
  } catch (_) {
    return { isEnd: true, data: [] };
  }
}

module.exports = {
  platform: PLATFORM,
  version: VERSION,
  author: "Generated from public Bilibili APIs",
  description:
    "Bilibili 音乐源：歌曲、专辑、UP主、混合歌单、评论、歌词与元数据。",
  supportedSearchType: ["music", "album", "artist", "playlist"],
  userVariables: [
    {
      key: "enableMetadata",
      name: "启用网易云歌词与元数据",
      hint: "默认启用；输入 false、0、off 或 no 可关闭外部匹配。",
    },
    {
      key: "searchOrder",
      name: "搜索排序",
      hint: "totalrank、click、pubdate、dm 或 stow，默认 totalrank。",
    },
    {
      key: "searchMusicOnly",
      name: "仅搜索音乐分区",
      hint: "默认 false；输入 true 可限制到 B 站音乐分区。",
    },
    {
      key: "searchMinDuration",
      name: "最短视频秒数",
      hint: "默认 15 秒；输入 0 关闭时长过滤。",
    },
  ],
  hints: {
    importMusicItem: [
      "可输入 BV 号、av 号、B 站视频链接或 b23.tv 分享链接。",
      "分 P 视频可在链接后添加 ?p=2。",
    ],
    importPlaylist: [
      "支持公开收藏夹 ID、合集链接和系列链接。",
      "私人收藏夹需要 B 站登录态，当前版本不会读取或保存账号 Cookie。",
    ],
  },
  importMusicItem,
  search,
  getMediaSource,
  getMusicInfo,
  getLyric,
  getAlbumInfo,
  getArtistWorks,
  getPlaylistInfo,
  importPlaylist,
  // Compatibility with older MusicFree clients.
  importMusicSheet: importPlaylist,
  getTopLists,
  getTopListDetail,
  getMusicComments,
  getRecommendPlaylistTags,
  getRecommendPlaylistsByTag,
  __test: {
    buildDerivedPlaylistItems,
    cleanText,
    cleanLyricText,
    derivedPlaylistId,
    durationToSeconds,
    dedupeMediaItems,
    filterRawSearchResults,
    firstUrlInText,
    getMixinKey,
    keyFromUrl,
    metadataCacheKey,
    metadataEnabled,
    metadataSearchQueries,
    normalizeHttpUrl,
    normalizeMatchText,
    parseDerivedPlaylistId,
    parsePlaylistId,
    parsePlaylistSource,
    parseVideoReference,
    pickAudioCandidate,
    requestJson,
    scoreMetadataCandidate,
    signWbiParams,
    isSpokenContent,
    toArtistItem,
    toMusicItem,
    toMusicItemFromFavorite,
    toMusicItemFromRanking,
  },
};
