// ==UserScript==
// @name         B站关注动态聚合器 - 视频补课与增量归档
// @name:en      Bilibili Follow Feed Aggregator - Video Backfill & Incremental Archive
// @namespace    https://github.com/dnasdw
// @version      2.8.10
// @description  聚合全部关注UP主的视频动态（正式投稿+动态视频），按发布时间重建完整时间线。绕过B站关注动态页只能回看约75天历史的限制：支持从任意日期回溯补课（可扫到每个UP的第一条动态）、增量归档、断点续扫、新关注UP自动补全；追番追剧与订阅合集同步入库；联合投稿自动识别主UP主；观看历史本地存档（全类型收录，不受官方自动删除影响）；多设备迁移
// @description:en  Aggregate video dynamics (uploads + dynamic videos) from all followed creators into one timeline. Bypasses bilibili's ~75-day follow-feed history limit: backfill from any date (down to each creator's very first post), incremental updates, resumable scans, auto-backfill for newly followed creators; bangumi/drama and subscribed seasons synced in; joint uploads attributed to the primary uploader; watch history archived locally (all item types, immune to server-side auto-deletion); JSON export/import for migration.
// @author       dnasdw
// @match        https://t.bilibili.com/*
// @match        https://www.bilibili.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @connect      api.bilibili.com
// @run-at       document-idle
// @noframes
// @homepageURL  https://github.com/dnasdw/bilibili-followup-aggregator
// @supportURL   https://github.com/dnasdw/bilibili-followup-aggregator/issues
// @license      MIT
// ==/UserScript==

/*
 * Data source: user space dynamics feed (per-UP), which covers BOTH regular
 * video uploads AND "dynamic videos" (videos published via the dynamic box,
 * which never appear in the upload list). Both share type DYNAMIC_TYPE_AV /
 * major.archive with a normal bvid playable at www.bilibili.com/video/{bvid}.
 *
 * Endpoints used (cookie-based login; wbi-signed, except nav):
 *   GET /x/web-interface/nav                                        -> my mid / login state / wbi keys
 *   GET /x/relation/followings?vmid=&pn=&ps=50&order=desc           -> followings list
 *   GET /x/polymer/web-dynamic/v1/feed/space?host_mid=&offset=      -> per-UP dynamics (no history limit)
 *   GET /x/v3/fav/folder/collected/list?up_mid=                     -> "subscribed" list (seasons + folders mixed)
 *   GET /x/polymer/web-space/seasons_archives_list?mid=&season_id=  -> season episode list (probe + paging)
 *   GET /x/space/bangumi/follow/list?vmid=&type=                    -> followed bangumi/drama list
 *   GET /pgc/view/web/season?season_id=                             -> full episode list per followed season
 *   GET /x/web-interface/view?bvid=                                 -> joint-upload owner settlement
 *                                                                     (only for videos seen in 2+ UPs'
 *                                                                     feeds; owner.mid = the true
 *                                                                     uploader, staff[] = roster)
 *   GET /x/web-interface/history/cursor?max=&business=&view_at=     -> own watch history (all types,
 *                                                                     cursor paging, local archive)
 *   POST /x/v2/history/delete  (kid={business}_{id}&csrf=bili_jct)  -> cloud history delete
 *                                                                     ("sync delete" buttons on the
 *                                                                     official history page)
 */

(function () {
    'use strict';

    // ============================ Config ============================

    const CONFIG = {
        storageKey: 'bfua_state_v1',
        reqDelayMinMs: 1200,         // random throttle between requests
        reqDelayMaxMs: 2400,
        retryBaseMs: 4000,           // transient-error backoff base
        riskBackoffBaseMs: 20000,    // -352/-403/-412 need a much longer window
        maxRetries: 4,
        requestTimeoutMs: 20000,
        maxPagesPerUp: 500,          // hard safety cap
        workerCount: 3,             // concurrent scan workers (global throttle still applies)
        listPageSize: 20,            // UI list page size (card layout)
    };

    const API = {
        nav: 'https://api.bilibili.com/x/web-interface/nav',
        followings: (mid, pn) => `https://api.bilibili.com/x/relation/followings?vmid=${mid}&pn=${pn}&ps=50&order=desc`,
        feedSpace: (mid, offset) => `https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space?host_mid=${mid}&offset=${encodeURIComponent(offset)}&platform=web&features=itemOpusStyle`,
        videoView: (bvid) => `https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`,
        collectedList: (mid, pn) => `https://api.bilibili.com/x/v3/fav/folder/collected/list?up_mid=${mid}&pn=${pn}&ps=20&platform=web`,
        seasonArchives: (mid, seasonId, pn) => `https://api.bilibili.com/x/polymer/web-space/seasons_archives_list?mid=${mid}&season_id=${seasonId}&page_num=${pn}&page_size=30&sort_reverse=false`,
        bangumiFollow: (mid, type, pn) => `https://api.bilibili.com/x/space/bangumi/follow/list?vmid=${mid}&type=${type}&pn=${pn}&ps=30`,
        pgcSeason: (seasonId) => `https://api.bilibili.com/pgc/view/web/season?season_id=${seasonId}`,
        historyCursor: (max, business, viewAt) => `https://api.bilibili.com/x/web-interface/history/cursor?max=${max}&business=${business}&view_at=${viewAt}&type=all&ps=30`,
        historyDelete: 'https://api.bilibili.com/x/v2/history/delete',
    };

    // ============================ Pure core (testable, no DOM / no GM) ============================

    const Core = {
        /** 'YYYY-MM-DD' -> unix seconds at 00:00 UTC+8 (user timezone is Asia/Shanghai). */
        dateStrToTs(str) {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(String(str || ''))) return 0;
            return Math.floor(new Date(str + 'T00:00:00+08:00').getTime() / 1000);
        },

        fmtDate(ts) {
            const d = new Date(ts * 1000);
            const p = (n) => String(n).padStart(2, '0');
            return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
        },

        fmtDateTime(ts) {
            const d = new Date(ts * 1000);
            const p = (n) => String(n).padStart(2, '0');
            return `${Core.fmtDate(ts)} ${p(d.getHours())}:${p(d.getMinutes())}`;
        },

        /**
         * Parse one feed/space page. Collects only video dynamics (DYNAMIC_TYPE_AV
         * with a valid archive/bvid) published at or after `sinceTs`.
         * UP name/avatar go into a per-UP table (deduped), videos reference by upMid.
         * Pinned dynamics (module_tag.text === '置顶') are excluded from the
         * oldestTs calculation so an old pin cannot stop paging early.
         * Returns { videos, ups, oldestTs, hasMore, offset }.
         */
        parseFeedPage(json, sinceTs) {
            const data = (json && json.data) || {};
            const items = data.items || [];
            const videos = [];
            const ups = {};
            let oldestTs = Infinity;

            for (const item of items) {
                const mods = item.modules || {};
                const author = mods.module_author || {};
                const major = (mods.module_dynamic || {}).major;
                const ts = Number(author.pub_ts) || 0;
                const isPinned = (mods.module_tag && mods.module_tag.text === '置顶') || false;

                if (ts && !isPinned && ts < oldestTs) oldestTs = ts;

                if (item.type !== 'DYNAMIC_TYPE_AV') continue;
                const arc = major && major.archive;
                if (!arc || !arc.bvid || !ts) continue;
                if (ts < sinceTs) continue;

                const upMid = String(author.mid || '');
                if (upMid && !ups[upMid]) {
                    ups[upMid] = {
                        name: author.name || '',
                        face: String(author.face || '').replace(/^http:\/\//, 'https://'),
                    };
                }

                videos.push({
                    bvid: String(arc.bvid),
                    title: arc.title || '(无标题)',
                    pubTs: ts,
                    upMid,
                    duration: arc.duration_text || '',
                    badge: (arc.badge && arc.badge.text) || '',
                    cover: String(arc.cover || '').replace(/^http:\/\//, 'https://'),
                    url: 'https://www.bilibili.com/video/' + arc.bvid,
                    sources: ['follow'],
                });
            }

            return {
                videos,
                ups,
                oldestTs: oldestTs === Infinity ? 0 : oldestTs,
                hasMore: Boolean(data.has_more),
                offset: typeof data.offset === 'string' ? data.offset : '',
            };
        },

        /** Stop paging when: no more pages, no cursor, or page content went older than sinceTs. */
        shouldStopPaging(page, sinceTs) {
            if (!page.hasMore || !page.offset) return true;
            if (page.oldestTs > 0 && page.oldestTs < sinceTs) return true;
            return false;
        },

        /** Merge videos into an id-keyed map. New ids are added; existing entries
         *  get missing fields backfilled and sources unioned (a video can be both
         *  an upload dynamic from a followed UP and an episode of a subscribed season).
         *  Joint uploads: the same video legitimately appears in EVERY staff
         *  member's space feed, so a second sighting with a DIFFERENT upMid means
         *  attribution is ambiguous (whoever was scanned first won). Such entries
         *  are reported in `conflicts` so the scanner can settle them via the
         *  video-detail API; entries already marked ownerVerified are settled
         *  and never re-reported.
         *  Returns { added, conflicts: [{ bvid, mids }] }. */
        mergeVideos(map, videos) {
            let added = 0;
            const conflicts = [];
            for (const v of videos) {
                const ex = map[v.bvid];
                if (!ex) { map[v.bvid] = v; added++; }
                else {
                    if (!ex.cover && v.cover) ex.cover = v.cover;
                    if (!ex.badge && v.badge) ex.badge = v.badge;
                    // cross-source entries often arrive via the UP-dynamic lane first
                    // (no seasonId); backfill it from the season lane so the
                    // unsubscribe cleanup can judge them accurately
                    if (!ex.seasonId && v.seasonId) ex.seasonId = v.seasonId;
                    if (!ex.seasonName && v.seasonName) ex.seasonName = v.seasonName;
                    // a record first archived by the history lane carries the
                    // WATCH time as pubTs (history lane may be scanned first -
                    // queue interleaving + parallel workers). The first arrival
                    // of an authoritative publish-time source (follow / season /
                    // pgc) corrects it. Suspect = the record has a history
                    // source and its pubTs has not been locked to an
                    // authoritative value yet; value fingerprints (pubTs===
                    // viewAt) proved too fragile because the history lane
                    // refreshes viewAt on every full pull. Once corrected, the
                    // pubTsExact lock prevents publish-time sources from
                    // churning each other's (near-equal) values.
                    const incomingAuthoritative = (v.sources || []).some((s) => s !== 'history');
                    if (incomingAuthoritative && v.pubTs && v.pubTs !== ex.pubTs && !ex.pubTsExact
                        && (ex.pubTsView || (ex.sources || []).indexOf('history') !== -1)) {
                        ex.pubTs = v.pubTs;
                        ex.pubTsExact = true;
                        delete ex.pubTsView;
                    }
                    if (!ex.ownerVerified && v.upMid && ex.upMid && v.upMid !== ex.upMid) {
                        conflicts.push({ bvid: ex.bvid, mids: [ex.upMid, v.upMid] });
                    }
                    for (const s of v.sources || []) {
                        if (ex.sources.indexOf(s) === -1) ex.sources.push(s);
                    }
                    // history lane: refresh watch metadata, the latest view wins;
                    // an older re-sighting (already superseded locally) changes nothing
                    if ((v.sources || []).indexOf('history') !== -1) {
                        if (v.viewAt && (!ex.viewAt || v.viewAt >= ex.viewAt)) {
                            ex.viewAt = v.viewAt;
                            if (typeof v.progress === 'number') ex.progress = v.progress;
                        }
                        if (!ex.hisKid && v.hisKid) ex.hisKid = v.hisKid;
                    }
                }
            }
            return { added, conflicts };
        },

        /** Parse a web-interface/view response: the authoritative owner (the
         *  publishing account) of a video plus its joint-upload staff roster.
         *  For joint uploads owner.mid is the primary uploader, and staff[]
         *  lists every member with the owner titled 'UP主' and collaborators
         *  titled by their role ('曲绘', '出演', ...). Non-cooperation videos
         *  have no staff array. */
        parseVideoView(json) {
            const d = (json && json.data) || {};
            const owner = d.owner || {};
            const staff = (Array.isArray(d.staff) ? d.staff : [])
                .map((s) => ({ mid: String(s.mid || ''), name: s.name || '', title: s.title || '' }))
                .filter((s) => s.mid);
            return {
                bvid: String(d.bvid || ''),
                aid: Number(d.aid) || 0, // cloud-history delete needs archive_{avid}
                ownerMid: String(owner.mid || ''),
                ownerName: owner.name || '',
                ownerFace: String(owner.face || '').replace(/^http:\/\//, 'https://'),
                staff,
            };
        },

        /** Settle a conflicted joint-upload entry: re-attribute it to the true
         *  owner, store the staff roster, and mark it ownerVerified so later
         *  merges from other collaborators' feeds never re-trigger the lookup.
         *  The owner is added to the ups table when missing (card display).
         *  Returns true when the record was updated. */
        applyCoopOwner(state, info) {
            const v = state.videos[info.bvid];
            if (!v || !info.ownerMid) return false;
            v.upMid = info.ownerMid;
            if (info.staff.length > 1) v.staff = info.staff;
            v.ownerVerified = true;
            if (!state.ups[info.ownerMid]) {
                state.ups[info.ownerMid] = { mid: info.ownerMid, name: info.ownerName || '', face: info.ownerFace || '' };
            }
            return true;
        },

        /** True when any staff member other than the attributed owner is still
         *  in the live follow list - the entry must survive the unfollow cleanup. */
        hasLiveCooperator(v, liveFollows) {
            const staff = v.staff || [];
            for (const s of staff) {
                if (s.mid && s.mid !== v.upMid && liveFollows.has(s.mid)) return true;
            }
            return false;
        },

        /** Merge per-UP info table; refreshes name/avatar on re-scan (UPs can rename). */
        mergeUps(ups, incoming) {
            for (const mid of Object.keys(incoming || {})) {
                const info = incoming[mid];
                const ex = ups[mid];
                if (!ex) ups[mid] = { mid, name: info.name || '', face: info.face || '' };
                else {
                    if (info.name) ex.name = info.name;
                    if (info.face) ex.face = info.face;
                }
            }
        },

        /** Migrate v1 state (face/upName duplicated per video) to v2 (per-UP table). */
        migrateV1ToV2(state) {
            const ups = {};
            for (const v of Object.values(state.videos || {})) {
                const ex = ups[v.upMid];
                if (!ex) ups[v.upMid] = { mid: v.upMid, name: v.upName || '', face: v.face || '' };
                else {
                    if (!ex.name && v.upName) ex.name = v.upName;
                    if (!ex.face && v.face) ex.face = v.face;
                }
                delete v.face;
                delete v.upName;
            }
            state.ups = ups;
            state.version = 2;
            return state;
        },

        /**
         * Per-UP lower bound for incremental scans:
         *  - UP with per-UP record (v1.5+) -> its own last-scan time
         *  - UP entry exists but no lastTs (legacy scans from older versions)
         *    -> global lastScanTs (it was scanned, just without per-UP record)
         *  - UP not in the ups table at all -> newly followed UP: backfill to
         *    globalFloorTs; 0 means "backfill to the UP's very first dynamic"
         */
        incSinceTs(upEntry, globalFloorTs, lastScanTs) {
            if (upEntry && upEntry.lastTs) return upEntry.lastTs;
            if (!upEntry) return globalFloorTs;
            return lastScanTs || globalFloorTs;
        },

                /**
         * Parse a pgc/view/web/season response into full episode records.
         * This is the unlimited-history source for the bangumi tab: every
         * followed season is fetched once per scan and ALL its episodes are
         * merged (id-deduped), so new follows are backfilled automatically.
         * Entries keep the "ep{epid}" pseudo id used by the legacy feed source.
         */
        parsePgcSeason(json) {
            const r = (json && json.result) || {};
            const episodes = r.episodes || [];
            const TYPE_NAMES = { 1: '番剧', 2: '电影', 3: '纪录片', 4: '国创', 5: '电视剧', 7: '综艺' };
            const typeName = TYPE_NAMES[Number(r.type)] || '剧集';
            const videos = [];

            for (const ep of episodes) {
                const epid = Number(ep.id) || 0;
                const ts = Number(ep.pub_time) || 0;
                if (!epid || !ts) continue;
                // build "show episode-title long-title", dropping consecutive duplicate parts
                const parts = [r.title, ep.title, ep.long_title].filter(Boolean);
                const title = parts.filter((p, i) => p !== parts[i - 1]).join(' ');
                videos.push({
                    bvid: 'ep' + epid,
                    title: title || '(剧集)',
                    pubTs: ts,
                    upMid: '',
                    duration: '',
                    badge: typeName,
                    cover: String(ep.cover || '').replace(/^http:\/\//, 'https://'),
                    url: String(ep.link || ep.share_url || '').replace(/^\/\//, 'https://')
                        || ('https://www.bilibili.com/bangumi/play/ep' + epid),
                    seasonId: String(r.season_id || ''),
                    seasonName: r.title || '',
                    sources: ['pgc'],
                });
            }

            return { videos, seasonId: String(r.season_id || ''), title: r.title || '' };
        },
/**
         * Parse one seasons_archives_list page (episodes of a subscribed collection).
         * Returns { videos, ups, meta, hasMore, pageNum } - meta carries season info.
         */
        parseSeasonPage(json, sinceTs) {
            const data = (json && json.data) || {};
            const archives = data.archives || [];
            const meta = data.meta || {};
            const seasonMid = String(meta.mid || '');
            const videos = [];

            for (const arc of archives) {
                const ts = Number(arc.pubdate) || Number(arc.ctime) || 0;
                if (!arc.bvid || !ts || ts < sinceTs) continue;
                videos.push({
                    bvid: String(arc.bvid),
                    title: arc.title || '(无标题)',
                    pubTs: ts,
                    upMid: seasonMid,
                    duration: Core.fmtDuration(Number(arc.duration) || 0),
                    badge: '合集',
                    cover: String(arc.pic || '').replace(/^http:\/\//, 'https://'),
                    url: 'https://www.bilibili.com/video/' + arc.bvid,
                    seasonId: String(meta.season_id || ''),
                    sources: ['season'],
                });
            }

            const page = data.page || {};
            const pageNum = Number(page.page_num) || 1;
            const total = Number(page.total) || 0;
            return {
                videos,
                meta: {
                    seasonId: String(meta.season_id || ''),
                    mid: seasonMid,
                    name: meta.name || '',
                    cover: String(meta.cover || '').replace(/^http:\/\//, 'https://'),
                    total,
                },
                hasMore: pageNum * 30 < total,
                pageNum,
            };
        },

        /** Parse collected/list page ("我追的合集/收藏夹").
         *  Entries mixing folders and seasons - both are returned as candidates;
         *  the scanner probes each with seasons_archives_list and skips non-seasons. */
        parseCollectedList(json) {
            const data = (json && json.data) || {};
            const list = data.list || [];
            return {
                total: Number(data.count) || list.length,
                list: list.map((it) => ({
                    id: String(it.season_id || it.id || ''),
                    title: it.title || '',
                    mid: String(it.mid || ''),
                    mediaCount: Number(it.media_count) || 0,
                })).filter((it) => it.id),
            };
        },

        /** Parse one history/cursor page (the user's own watch history).
         *  Every business type is archived, each mapped onto the shared record
         *  schema with a stable pseudo id:
         *    archive -> bvid (cross-merges with the follow lane)
         *    pgc     -> 'ep{epid}' (cross-merges with the bangumi lane)
         *    live    -> 'live{room id}'
         *    article -> 'cv{cvid}'
         *    article-list -> 'rl{rlid}'
         *  Fields the business type lacks (live/article duration, progress)
         *  stay empty - the UI tolerates missing values. hisKid carries the
         *  cloud-delete target ('{business}_{id}'; pgc uses the season id from
         *  the kid field, NOT history.oid which is an avid there).
         *  Returns { videos, ups, oldestViewAt, newestViewAt, cursor }. */
        parseHistoryCursorPage(json, sinceViewAt) {
            const data = (json && json.data) || {};
            const list = data.list || [];
            const videos = [];
            const ups = {};
            let oldestViewAt = Infinity;
            let newestViewAt = 0;

            for (const it of list) {
                const h = it.history || {};
                const viewAt = Number(it.view_at) || 0;
                if (!viewAt) continue;
                if (viewAt < oldestViewAt) oldestViewAt = viewAt;
                if (viewAt > newestViewAt) newestViewAt = viewAt;
                if (viewAt < sinceViewAt) continue;

                const biz = String(h.business || '');
                let id = '', url = '';
                if (biz === 'archive' && h.bvid) {
                    id = String(h.bvid);
                    url = 'https://www.bilibili.com/video/' + h.bvid;
                } else if (biz === 'pgc' && h.epid) {
                    id = 'ep' + h.epid;
                    url = 'https://www.bilibili.com/bangumi/play/ep' + h.epid;
                } else if (biz === 'live' && h.oid) {
                    id = 'live' + h.oid;
                    url = 'https://live.bilibili.com/' + h.oid;
                } else if (biz === 'article' && h.oid) {
                    id = 'cv' + h.oid;
                    url = 'https://www.bilibili.com/read/cv' + h.oid;
                } else if (biz === 'article-list' && h.oid) {
                    id = 'rl' + h.oid;
                    url = h.cid ? 'https://www.bilibili.com/read/cv' + h.cid : '';
                } else {
                    continue; // unknown business type: skip defensively
                }

                const cover = String((Array.isArray(it.covers) && it.covers[0]) || it.cover || '')
                    .replace(/^http:\/\//, 'https://');
                const upMid = String(it.author_mid || '');
                if (upMid && !ups[upMid]) {
                    ups[upMid] = {
                        name: it.author_name || '',
                        face: String(it.author_face || '').replace(/^http:\/\//, 'https://'),
                    };
                }

                let title = it.title || '';
                if (biz === 'pgc') {
                    const ep = it.show_title || it.long_title || '';
                    if (ep && ep !== title) title = (title ? title + ' ' : '') + ep;
                }
                const durSec = Number(it.duration) || 0;
                const kidId = (biz === 'pgc') ? (it.kid || '') : (h.oid || '');

                videos.push({
                    bvid: id,
                    title: title || '(无标题)',
                    pubTs: viewAt, // history-only entries live on the watch timeline
                    pubTsView: true, // this pubTs is a watch-time placeholder:
                    // the first authoritative publish-time source (follow/
                    // season/pgc) to merge in replaces it (see mergeVideos)
                    upMid,
                    duration: durSec ? Core.fmtDuration(durSec) : '',
                    badge: it.badge || '',
                    cover,
                    url,
                    sources: ['history'],
                    viewAt,
                    progress: Number(it.progress) || 0,
                    hisKid: kidId ? (biz + '_' + kidId) : '',
                });
            }

            const cur = data.cursor || {};
            return {
                videos,
                ups,
                oldestViewAt: oldestViewAt === Infinity ? 0 : oldestViewAt,
                newestViewAt,
                cursor: (Number(cur.max) || 0) ? {
                    max: Number(cur.max) || 0,
                    business: String(cur.business || ''),
                    viewAt: Number(cur.view_at) || 0,
                } : null,
            };
        },

        /** Parse one page of the bangumi follow list (type=1 anime / type=2 drama). */
        parseBangumiFollowList(json) {
            const data = (json && json.data) || {};
            const list = (data.list || [])
                .map((it) => ({ seasonId: String(it.season_id || ''), title: it.title || '' }))
                .filter((it) => it.seasonId);
            return {
                list,
                total: Number(data.total) || list.length,
                hasNext: Boolean(data.has_next),
            };
        },

        fmtDuration(seconds) {
            const s = Math.max(0, Math.floor(Number(seconds) || 0));
            const m = Math.floor(s / 60);
            const h = Math.floor(m / 60);
            const p = (n) => String(n).padStart(2, '0');
            return h > 0 ? `${h}:${p(m % 60)}:${p(s % 60)}` : `${m}:${p(s % 60)}`;
        },

        /** Tab filter: tabs are driven by the sources array of each entry.
         *  'all' excludes history-only entries (watch history is an archive
         *  lane, not part of the aggregated timeline). */
        filterByTab(list, tab) {
            if (tab === 'all') {
                return list.filter((v) => (v.sources || []).some((s) => s !== 'history'));
            }
            return list.filter((v) => (v.sources || []).indexOf(tab) !== -1);
        },

        /** The history tab orders by watch time (viewAt, pubTs fallback);
         *  every other tab keeps the publish-time ordering. */
        sortForTab(list, tab) {
            if (tab !== 'history') return list;
            return list.slice().sort((a, b) => ((b.viewAt || b.pubTs) || 0) - ((a.viewAt || a.pubTs) || 0));
        },

        /** Human text for the watch progress of a history entry, mirroring
         *  the official history page's "cur / total" format.
         *  progress < 0 -> finished; > 0 -> "m:ss / M:SS"; 0/missing -> ''. */
        fmtWatchProgress(v) {
            const prog = Number(v.progress) || 0;
            if (prog < 0) return '已看完';
            if (prog > 0) {
                const cur = Core.fmtDuration(prog);
                return v.duration ? (cur + ' / ' + v.duration) : cur;
            }
            return '';
        },

        /** Sorted + filtered list for one tab (single entry point for the UI). */
        tabList(map, tab) {
            return Core.sortForTab(Core.filterByTab(Core.sortedList(map), tab), tab);
        },

        /** Drop the 'history' tag from an entry (user-triggered local delete).
         *  Watch metadata is stripped; the record itself is deleted only when
         *  no source tag remains - same contract as every other cleanup. */
        removeHistorySource(state, bvid) {
            const v = state.videos[bvid];
            if (!v) return false;
            const i = (v.sources || []).indexOf('history');
            if (i === -1) return false;
            v.sources.splice(i, 1);
            delete v.viewAt;
            delete v.progress;
            delete v.hisKid;
            delete v.pubTsView; // watch-time placeholder marker goes with it
            if (!v.sources.length) delete state.videos[bvid];
            return true;
        },

        /**
         * Handle unfollowed UPs / unsubscribed seasons / unfollowed bangumi:
         * remove the matching source tag (the entry disappears from that tab);
         * delete the record entirely only when no source tag remains. The three
         * settings gate their respective tags. liveBangumi === null means the
         * list could not be fetched -> skip pgc pruning (never prune blindly).
         * PGC entries without seasonId (pre-2.1.0 data) are also kept.
         * Returns { removedVideos, untagged } for logging.
         */
        pruneSources(state, liveFollows, liveSeasons, liveBangumi, settings) {
            let removedVideos = 0;
            let untagged = 0;
            const unfollow = settings.delOnUnfollow !== false;
            const unsub = settings.delOnUnsubscribe !== false;
            const unbangumi = settings.delOnUnfollowBangumi !== false;

            if (unfollow) {
                for (const v of Object.values(state.videos)) {
                    const i = (v.sources || []).indexOf('follow');
                    if (i !== -1 && !liveFollows.has(v.upMid) && !Core.hasLiveCooperator(v, liveFollows)) {
                        v.sources.splice(i, 1);
                        untagged++;
                        if (!v.sources.length) { delete state.videos[v.bvid]; removedVideos++; }
                    }
                }
                for (const mid of Object.keys(state.ups)) {
                    if (!liveFollows.has(mid)) state.ups[mid].lastTs = 0; // re-follow -> full backfill
                }
            }
            if (unsub && liveSeasons) {
                for (const v of Object.values(state.videos)) {
                    if (!state.videos[v.bvid]) continue; // may have been deleted above
                    const i = (v.sources || []).indexOf('season');
                    if (i !== -1 && !liveSeasons.has(String(v.seasonId || ''))) {
                        v.sources.splice(i, 1);
                        untagged++;
                        if (!v.sources.length) { delete state.videos[v.bvid]; removedVideos++; }
                    }
                }
                for (const sid of Object.keys(state.seasons || {})) {
                    if (!liveSeasons.has(sid)) delete state.seasons[sid];
                }
            }
            if (unbangumi && liveBangumi) {
                for (const v of Object.values(state.videos)) {
                    if (!state.videos[v.bvid]) continue;
                    const i = (v.sources || []).indexOf('pgc');
                    if (i !== -1 && v.seasonId && !liveBangumi.has(v.seasonId)) {
                        v.sources.splice(i, 1);
                        untagged++;
                        if (!v.sources.length) { delete state.videos[v.bvid]; removedVideos++; }
                    }
                }
            }
            return { removedVideos, untagged };
        },

        /** Migrate v2 state (no sources/seasons/settings) to v3. */
        migrateV2ToV3(state) {
            for (const v of Object.values(state.videos || {})) {
                if (!Array.isArray(v.sources)) v.sources = ['follow'];
            }
            if (!state.seasons || typeof state.seasons !== 'object') state.seasons = {};
            if (!state.settings || typeof state.settings !== 'object') {
                state.settings = { defaultTab: 'all', delOnUnsubscribe: true, delOnUnfollow: true, delOnUnfollowBangumi: true };
            }
            state.version = 3;
            return state;
        },

        /**
         * Rebuild videos-map + ups-table from an exported video array
         * (strips the redundant upName/face rows back into the per-UP table).
         */
        buildFromVideoList(list) {
            const videos = {};
            const ups = {};
            for (const v of list || []) {
                if (!v || !v.bvid || !v.pubTs) continue;
                const { upName, face, ...rest } = v;
                if (!Array.isArray(rest.sources) || !rest.sources.length) rest.sources = ['follow']; // legacy export
                videos[v.bvid] = rest;
                if (v.upMid) {
                    const ex = ups[v.upMid];
                    if (!ex) ups[v.upMid] = { mid: v.upMid, name: upName || '', face: face || '' };
                    else {
                        if (!ex.name && upName) ex.name = upName;
                        if (!ex.face && face) ex.face = face;
                    }
                }
            }
            return { videos, ups };
        },

        /**
         * Merge an imported snapshot into local state (additive, never destructive):
         * videos by bvid, ups with lastTs=max (union of coverage), floors=min, lastScanTs=max.
         */
        mergeStateForImport(state, imported) {
            let added = 0;
            for (const v of Object.values(imported.videos || {})) {
                if (!state.videos[v.bvid]) { state.videos[v.bvid] = v; added++; }
                else {
                    const ex = state.videos[v.bvid];
                    if (!ex.cover && v.cover) ex.cover = v.cover;
                    if (!ex.badge && v.badge) ex.badge = v.badge;
                }
            }
            for (const mid of Object.keys(imported.ups || {})) {
                const info = imported.ups[mid];
                const ex = state.ups[mid];
                if (!ex) state.ups[mid] = { mid, name: info.name || '', face: info.face || '', lastTs: info.lastTs || 0 };
                else {
                    if (info.name) ex.name = info.name;
                    if (info.face) ex.face = info.face;
                    if (info.lastTs && (!ex.lastTs || info.lastTs > ex.lastTs)) ex.lastTs = info.lastTs;
                }
            }
            if (imported.globalFloorTs && (!state.globalFloorTs || imported.globalFloorTs < state.globalFloorTs)) {
                state.globalFloorTs = imported.globalFloorTs;
            }
            if (imported.lastScanTs && (!state.lastScanTs || imported.lastScanTs > state.lastScanTs)) {
                state.lastScanTs = imported.lastScanTs;
            }
            return added;
        },

        sortedList(map) {
            return Object.values(map).sort((a, b) => b.pubTs - a.pubTs);
        },

        /**
         * After new items are prepended by a scan, jump to the page that still
         * contains the anchor video (the first visible item before the scan),
         * so the user continues exactly where they left off.
         * Returns 1 when there is no/unknown anchor (fresh library, deleted video).
         */
        pageForAnchor(sortedList, anchorBvid, pageSize) {
            if (!anchorBvid) return 1;
            const idx = sortedList.findIndex((v) => v.bvid === anchorBvid);
            if (idx < 0) return 1;
            return Math.floor(idx / pageSize) + 1;
        },

        /** Parse followings page -> { list: [{mid, uname}], total } */
        parseFollowings(json) {
            const data = (json && json.data) || {};
            const list = (data.list || []).map((u) => ({ mid: String(u.mid), uname: u.uname || String(u.mid) }));
            return { list, total: Number(data.total) || list.length };
        },

        // ---- md5 (RFC 1321), self-contained for userscript + offline tests ----

        _utf8Bytes(str) {
            const bytes = [];
            for (let i = 0; i < str.length; i++) {
                const c = str.codePointAt(i);
                if (c > 0xffff) i++;
                if (c < 0x80) bytes.push(c);
                else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 63));
                else if (c < 0x10000) bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
                else bytes.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
            }
            return bytes;
        },

        md5(str) {
            const bytes = Core._utf8Bytes(str);
            const bitLenLo = (bytes.length * 8) >>> 0; // messages here are far below 2^32 bits
            bytes.push(0x80);
            while (bytes.length % 64 !== 56) bytes.push(0);
            bytes.push(bitLenLo & 0xff, (bitLenLo >>> 8) & 0xff, (bitLenLo >>> 16) & 0xff, (bitLenLo >>> 24) & 0xff, 0, 0, 0, 0);

            const S = [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,
                       5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,
                       4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,
                       6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
            const K = [];
            for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;

            let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;

            for (let off = 0; off < bytes.length; off += 64) {
                const M = [];
                for (let i = 0; i < 16; i++) {
                    M[i] = (bytes[off + i * 4] | (bytes[off + i * 4 + 1] << 8) | (bytes[off + i * 4 + 2] << 16) | (bytes[off + i * 4 + 3] << 24)) >>> 0;
                }
                let A = a0, B = b0, C = c0, D = d0;
                for (let i = 0; i < 64; i++) {
                    let F, g;
                    if (i < 16)      { F = (B & C) | (~B & D); g = i; }
                    else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
                    else if (i < 48) { F = B ^ C ^ D;          g = (3 * i + 5) % 16; }
                    else             { F = C ^ (B | ~D);       g = (7 * i) % 16; }
                    F = (F + A + K[i] + M[g]) | 0;
                    A = D; D = C; C = B;
                    B = (B + ((F << S[i]) | (F >>> (32 - S[i])))) | 0;
                }
                a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
            }

            const hex = (n) => {
                let s = '';
                for (let i = 0; i < 4; i++) s += ((n >>> (8 * i)) & 0xff).toString(16).padStart(2, '0');
                return s;
            };
            return hex(a0) + hex(b0) + hex(c0) + hex(d0);
        },

        // ---- wbi signing (see bilibili-API-collect docs/misc/sign/wbi.md) ----

        wbiMixinKey(imgKey, subKey) {
            // official MIXIN_KEY_ENC_TAB, verified against the doc's test vector
            const TAB = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,
                         33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,
                         61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,
                         36,20,34,44,52];
            const raw = imgKey + subKey;
            let out = '';
            for (let i = 0; i < TAB.length; i++) out += raw.charAt(TAB[i]);
            return out.slice(0, 32);
        },

        _wbiEncode(v) {
            // encodeURIComponent-compatible: unreserved chars stay, others -> %XX uppercase
            const SAFE = /[A-Za-z0-9\-_.!~*'()]/;
            let out = '';
            const bytes = Core._utf8Bytes(String(v));
            for (let i = 0; i < bytes.length; i++) {
                const ch = String.fromCharCode(bytes[i]);
                out += SAFE.test(ch) ? ch : '%' + bytes[i].toString(16).toUpperCase().padStart(2, '0');
            }
            return out;
        },

        /** params {k:v} -> sorted signed query with w_rid/wts appended. */
        wbiSignedQuery(params, mixinKey, wts) {
            const entries = Object.keys(params).map((k) => [k, String(params[k]).replace(/[!'()*]/g, '')]);
            entries.push(['wts', String(wts)]);
            entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
            const qs = entries.map(([k, v]) => Core._wbiEncode(k) + '=' + Core._wbiEncode(v)).join('&');
            return qs + '&w_rid=' + Core.md5(qs + mixinKey);
        },
    };

    // Expose for offline tests (node harness). Harmless in the browser.
    if (typeof window !== 'undefined') {
        window.__bfuaCore = Core;
    }

    // ============================ Storage ============================

    const Store = {
        SETTINGS_KEY: 'bfua_settings_v1', // tiny, read/written instantly
        DATA_KEY: 'bfua_data_v3',         // the big record store, written during scans

        defaultSettings() {
            return {
                version: 1,
                defaultTab: 'all',
                delOnUnsubscribe: true,
                delOnUnfollow: true,
                delOnUnfollowBangumi: true,
                pages: {}, // per-tab remembered page numbers (tiny, travels with exports)
            };
        },

        loadSettings() {
            let raw = null;
            try { raw = GM_getValue(this.SETTINGS_KEY, null); } catch (e) { /* ignore */ }
            let s = null;
            if (raw) {
                try { s = JSON.parse(raw); } catch (e) { /* fall through */ }
            }
            const d = this.defaultSettings();
            if (s && typeof s === 'object') {
                if (typeof s.defaultTab === 'string') d.defaultTab = s.defaultTab;
                d.delOnUnsubscribe = s.delOnUnsubscribe !== false;
                d.delOnUnfollow = s.delOnUnfollow !== false;
                d.delOnUnfollowBangumi = s.delOnUnfollowBangumi !== false;
                if (s.pages && typeof s.pages === 'object') d.pages = s.pages;
            }
            // one-time migration of legacy per-tab page numbers from localStorage
            if (!Object.keys(d.pages).length) {
                let moved = false;
                for (const tab of ['all', 'follow', 'pgc', 'season']) {
                    try {
                        const v = parseInt(localStorage.getItem('bfua_page_' + tab) || '', 10);
                        if (Number.isFinite(v) && v >= 1) { d.pages[tab] = v; moved = true; }
                    } catch (e) { /* ignore */ }
                }
                if (moved) this.saveSettings(d);
            }
            return d;
        },

        saveSettings(settings) {
            try { GM_setValue(this.SETTINGS_KEY, JSON.stringify(settings)); } catch (e) { /* ignore */ }
        },

        freshData() {
            return { version: 3, videos: {}, ups: {}, seasons: {}, lastScanTs: 0, globalFloorTs: 0, scan: null };
        },

        loadData() {
            let raw = null;
            try { raw = GM_getValue(this.DATA_KEY, null); } catch (e) { /* ignore */ }
            if (!raw) {
                // one-time migration from the legacy single-key state
                let legacy = null;
                try { legacy = GM_getValue(CONFIG.storageKey, null); } catch (e) { /* ignore */ }
                if (!legacy) return this.freshData();
                let st = null;
                try { st = JSON.parse(legacy); } catch (e) { return this.freshData(); }
                if (!st || typeof st.videos !== 'object') return this.freshData();
                if (st.version === 1) st = Core.migrateV1ToV2(st);
                if (st.version === 2) st = Core.migrateV2ToV3(st);
                if (st.version !== 3) return this.freshData();
                const settings = st.settings || this.defaultSettings();
                delete st.settings;
                try {
                    GM_setValue(this.DATA_KEY, JSON.stringify(st));
                    this.saveSettings(settings);
                    GM_deleteValue(CONFIG.storageKey);
                } catch (e) { /* persist next save */ }
                return st;
            }
            let state = null;
            try { state = JSON.parse(raw); } catch (e) { return this.freshData(); }
            if (!state || state.version !== 3 || typeof state.videos !== 'object') return this.freshData();
            if (!state.ups || typeof state.ups !== 'object') state.ups = {};
            if (!state.seasons || typeof state.seasons !== 'object') state.seasons = {};
            if (typeof state.globalFloorTs !== 'number' || !state.globalFloorTs) state.globalFloorTs = 0;
            if (typeof state.lastScanTs !== 'number') state.lastScanTs = 0;
            if (!state.scan || !Array.isArray(state.scan.queue)) state.scan = null;
            return state;
        },

        saveData(state) {
            const { settings, ...dataOnly } = state;
            try { GM_setValue(this.DATA_KEY, JSON.stringify(dataOnly)); } catch (e) { /* ignore */ }
        },

        /** combined view for callers that need everything (scans, renders, exports) */
        load() {
            const data = this.loadData();
            data.settings = this.loadSettings();
            return data;
        },

        /** writes both keys; keeps them consistent */
        save(state) {
            if (state.settings) this.saveSettings(state.settings);
            this.saveData(state);
        },

        clear() {
            try { GM_deleteValue(this.DATA_KEY); } catch (e) { /* ignore */ }
            try { GM_deleteValue(this.SETTINGS_KEY); } catch (e) { /* ignore */ }
            try { GM_deleteValue(CONFIG.storageKey); } catch (e) { /* ignore */ }
        },
    };

    // ============================ Network layer ============================

    class ApiError extends Error {
        constructor(code, message) { super(`[${code}] ${message}`); this.code = code; }
    }
    class RetryableError extends ApiError {
        constructor(code, message) { super(code, message); this.retryable = true; }
    }

    let lastRequestAt = 0;

    // wbi key state: cached for the session, refreshed on -352 or when older than 1h
    const WbiState = { navJson: null, navAt: 0, keys: null };

    function endpointName(url) {
        return url.replace(/^https?:\/\/[^/]+/, '').split('?')[0] || url;
    }

    function parseQuery(url) {
        const idx = url.indexOf('?');
        const base = idx === -1 ? url : url.slice(0, idx);
        const params = {};
        if (idx !== -1) {
            for (const pair of url.slice(idx + 1).split('&')) {
                if (!pair) continue;
                const eq = pair.indexOf('=');
                if (eq === -1) params[pair] = '';
                else params[decodeURIComponent(pair.slice(0, eq))] = decodeURIComponent(pair.slice(eq + 1));
            }
        }
        return { base, params };
    }

    /** Fetch nav (unsigned endpoint), cache 1h; also refreshes wbi keys. */
    async function getNav(force) {
        if (!force && WbiState.navJson && Date.now() - WbiState.navAt < 3600e3) return WbiState.navJson;
        const json = await apiGet(API.nav, 'https://www.bilibili.com/', { sign: false });
        WbiState.navJson = json;
        WbiState.navAt = Date.now();
        const wbiImg = (json.data && json.data.wbi_img) || {};
        const imgKey = String(wbiImg.img_url || '').split('/').pop().split('.')[0];
        const subKey = String(wbiImg.sub_url || '').split('/').pop().split('.')[0];
        if (imgKey.length === 32 && subKey.length === 32) {
            WbiState.keys = { imgKey, subKey, mixinKey: Core.wbiMixinKey(imgKey, subKey) };
        }
        return json;
    }

    function signedUrl(url) {
        if (!WbiState.keys) return null;
        const { base, params } = parseQuery(url);
        return base + '?' + Core.wbiSignedQuery(params, WbiState.keys.mixinKey, Math.floor(Date.now() / 1000));
    }

    function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

    /**
     * Background-tab timer throttling fix: browsers throttle setTimeout in
     * background tabs down to ~once per minute, which paused scans when the
     * user switched tabs. A dedicated Web Worker's timers are NOT throttled,
     * so we race worker timing against a (throttled) setTimeout fallback.
     * Falls back silently to plain setTimeout when workers are blocked by CSP.
     */
    const Sleeper = {
        worker: null,
        token: 0,
        init() {
            try {
                const src = 'onmessage=function(e){setTimeout(function(){postMessage(e.data)},e.data.ms)}';
                this.worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
            } catch (e) { this.worker = null; }
        },
        sleep(ms) {
            return new Promise((resolve) => {
                const token = ++this.token;
                let done = false;
                const fin = () => {
                    if (done) return;
                    done = true;
                    if (this.worker) this.worker.onmessage = null;
                    clearTimeout(timer);
                    resolve();
                };
                // fallback timer fires a bit late on purpose (worker should win)
                const timer = setTimeout(fin, ms + 3000);
                if (this.worker) {
                    this.worker.onmessage = (e) => { if (e.data === token) fin(); };
                    this.worker.postMessage({ ms, data: token });
                }
            });
        },
    };

    /**
     * Slot-claiming throttle: safe under concurrency. Each caller atomically
     * claims the next free time slot, THEN sleeps until it. No matter how many
     * workers run in parallel, the global request pace stays one request per
     * reqDelayMin..Max ms - parallelism only overlaps network round-trips.
     */
    async function throttle() {
        const now = Date.now();
        const delay = CONFIG.reqDelayMinMs + Math.random() * (CONFIG.reqDelayMaxMs - CONFIG.reqDelayMinMs);
        const slotAt = Math.max(now, lastRequestAt + delay);
        lastRequestAt = slotAt; // claim the slot immediately (atomic on the JS thread)
        const wait = slotAt - now;
        if (wait > 0) await Sleeper.sleep(wait);
    }

    /**
     * Page-level fetch first: carries the real browser fingerprint (Origin,
     * sec-* headers, cookies) and looks exactly like the page's own requests.
     * GM_xmlhttpRequest is only a fallback (it is issued by the extension
     * process and lacks those headers, which trips bilibili's gaia risk
     * control with -352).
     */
    async function rawRequest(url, referer) {
        try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), CONFIG.requestTimeoutMs);
            try {
                const res = await fetch(url, { method: 'GET', credentials: 'include', signal: ctrl.signal });
                return { status: res.status, responseText: await res.text() };
            } finally {
                clearTimeout(timer);
            }
        } catch (e) {
            // network error, CORS rejection or abort -> fall through to GM
        }
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET',
                url,
                timeout: CONFIG.requestTimeoutMs,
                headers: referer ? { Referer: referer } : {},
                onload: (res) => resolve(res),
                onerror: () => reject(new RetryableError(-1, 'network error')),
                ontimeout: () => reject(new RetryableError(-2, 'timeout')),
            });
        });
    }

    /** GET a bilibili api endpoint (wbi-signed unless opts.sign===false). Retries on risk-control / transient errors with backoff. */
    async function apiGet(url, referer, opts) {
        opts = opts || {};
        const name = endpointName(url);
        let lastErr = null;
        for (let attempt = 0; attempt <= CONFIG.maxRetries; attempt++) {
            if (ScanEngine.stopFlag) throw new ApiError(-100, '已停止');

            let target = url;
            if (opts.sign !== false) {
                if (!WbiState.keys) {
                    try { await getNav(false); } catch (e) {
                        if (e.code === -101 || e.code === -100) throw e;
                        lastErr = e; target = null;
                    }
                }
                if (WbiState.keys) target = signedUrl(url);
            }

            if (target) {
                await throttle();
                let res;
                try {
                    res = await rawRequest(target, referer);
                } catch (e) {
                    lastErr = e;
                }
                if (res) {
                    if (res.status !== 200) {
                        lastErr = new RetryableError(res.status, `HTTP ${res.status}`);
                    } else {
                        try {
                            const json = JSON.parse(res.responseText);
                            if (json.code === 0) return json;
                            if (json.code === -101) throw new ApiError(-101, '未登录或登录态失效，请刷新B站页面后重试');
                            if (json.code === -352 && opts.sign !== false) {
                                WbiState.keys = null; // force key refresh + re-sign on next attempt
                            }
                            lastErr = new RetryableError(json.code, json.message || '接口返回错误');
                        } catch (e) {
                            if (e instanceof ApiError && !e.retryable) throw e;
                            lastErr = e && e.retryable ? e : new RetryableError(-3, '响应解析失败');
                        }
                    }
                }
            }

            // risk-control codes need a much longer backoff window before retrying
            const isRisk = lastErr && (lastErr.code === -352 || lastErr.code === -403 || lastErr.code === -412);
            const backoff = isRisk
                ? CONFIG.riskBackoffBaseMs * Math.pow(2, attempt) + Math.random() * 2000
                : CONFIG.retryBaseMs * Math.pow(2, attempt) + Math.random() * 1000;
            UI.log(`${name} 请求失败(${lastErr ? lastErr.message : 'unknown'})，${isRisk ? '疑似风控，' : ''}${Math.round(backoff / 1000)}s 后重试 (${attempt + 1}/${CONFIG.maxRetries})`, 'warn');
            await Sleeper.sleep(backoff);
        }
        throw lastErr || new ApiError(-4, '请求失败');
    }

    /** bili_jct cookie = the csrf token bilibili's own frontend posts along. */
    function getCsrf() {
        const m = document.cookie.match(/(?:^|;\s*)bili_jct=([^;]+)/);
        return m ? decodeURIComponent(m[1]) : '';
    }

    /**
     * Fire-and-report form POST (history deletion etc). Throttled like apiGet
     * but NOT auto-retried: user-triggered mutations should surface failures
     * immediately instead of silently repeating.
     * Returns the parsed json body (code may be non-zero).
     */
    async function apiPostForm(url, params, referer) {
        await throttle();
        const body = Object.keys(params)
            .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(params[k]))
            .join('&');
        try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), CONFIG.requestTimeoutMs);
            try {
                const res = await fetch(url, {
                    method: 'POST',
                    credentials: 'include',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body,
                    signal: ctrl.signal,
                });
                if (res.status !== 200) throw new ApiError(res.status, `HTTP ${res.status}`);
                return JSON.parse(await res.text());
            } finally {
                clearTimeout(timer);
            }
        } catch (e) {
            if (e instanceof ApiError) throw e;
            throw new RetryableError(-3, 'POST 请求失败');
        }
    }

    // ============================ Scan engine ============================

    const ScanEngine = {
        stopFlag: false,
        running: false,

        async getFollowings(myMid) {
            const all = [];
            let pn = 1;
            for (;;) {
                const json = await apiGet(API.followings(myMid, pn), 'https://space.bilibili.com/');
                const page = Core.parseFollowings(json);
                all.push(...page.list);
                if (all.length >= page.total || page.list.length === 0 || pn >= 40) break;
                pn++;
            }
            return all;
        },

        /** Enumerate "我追的" entries, probing each to keep only ugc seasons (folders are skipped).
         *  A transient probe failure aborts the whole enumeration (returns null)
         *  rather than risking a false "unsubscribed" verdict in the cleanup. */
        async getCollectedSeasons(myMid) {
            const seasons = [];
            let pn = 1;
            try {
                for (;;) {
                    const json = await apiGet(API.collectedList(myMid, pn), 'https://space.bilibili.com/');
                    const page = Core.parseCollectedList(json);
                    for (const it of page.list) {
                        const probe = await apiGet(API.seasonArchives(it.mid || myMid, it.id, 1), `https://space.bilibili.com/`);
                        const meta = (probe.data && probe.data.meta) || {};
                        if (String(meta.season_id) === it.id) {
                            seasons.push({ seasonId: it.id, title: meta.name || it.title, mid: String(meta.mid || it.mid || '') });
                        }
                        // meta mismatch -> a fav folder, legitimately skipped
                    }
                    if (seasons.length >= page.total || !page.list.length || pn >= 20) break;
                    pn++;
                }
                return seasons;
            } catch (e) {
                UI.log(`订阅合集列表获取失败(${e.message})，本次跳过合集内容与对应清理`, 'warn');
                return null;
            }
        },

        /** Mark a UP as scanned just now (its incremental floor for next time). */
        setLastScanTs(state, mid, ts) {
            if (!state.ups[mid]) state.ups[mid] = { mid, name: '', face: '' };
            state.ups[mid].lastTs = ts;
        },

        /** Settle a joint-upload attribution conflict via the video-detail API:
         *  the entry is re-attributed to its true owner (the publishing
         *  account) and the staff roster is recorded. Failure is non-fatal -
         *  the current attribution stays and the conflict re-surfaces (and is
         *  retried) on a future scan, since ownerVerified is only set on
         *  success. */
        async resolveCoopOwner(state, bvid) {
            const v = state.videos[bvid];
            if (!v || v.ownerVerified) return;
            try {
                const json = await apiGet(API.videoView(bvid), 'https://www.bilibili.com/video/' + bvid);
                Core.applyCoopOwner(state, Core.parseVideoView(json));
                UI.log(`合作视频 ${bvid} 归属已修正为主UP（${state.ups[v.upMid] && state.ups[v.upMid].name || v.upMid}）`);
            } catch (e) {
                if (e.code === -100 || e.code === -101) throw e; // stopped / not logged in
                UI.log(`合作视频 ${bvid} 主UP识别失败(${e.message})，暂保留现有归属，下次扫描自动重试`, 'warn');
            }
        },

        /** Scan a single UP until dynamics older than sinceTs. Throws on persistent failure. */
        async scanUp(up, sinceTs, state) {
            const t0 = Math.floor(Date.now() / 1000);
            let offset = '';
            let found = 0;
            for (let i = 0; i < CONFIG.maxPagesPerUp; i++) {
                const json = await apiGet(API.feedSpace(up.mid, offset), `https://space.bilibili.com/${up.mid}/dynamic`);
                const page = Core.parseFeedPage(json, sinceTs);
                const merged = Core.mergeVideos(state.videos, page.videos);
                found += merged.added;
                Core.mergeUps(state.ups, page.ups);
                for (const c of merged.conflicts) await this.resolveCoopOwner(state, c.bvid);
                // inner progress: show which time point we have paged back to,
                // so a long scan through a prolific UP never looks stuck
                if (page.oldestTs > 0) {
                    UI.progressSub(`${up.name} · 第${i + 1}页 · 已扫到 ${Core.fmtDateTime(page.oldestTs)} · 累计+${found}`);
                }
                if (Core.shouldStopPaging(page, sinceTs)) {
                    this.setLastScanTs(state, up.mid, t0);
                    return found;
                }
                offset = page.offset;
            }
            this.setLastScanTs(state, up.mid, t0); // safety cap reached, coverage is still contiguous
            return found;
        },

        /** Scan one subscribed season: page through all episodes, filter by sinceTs. */
        async scanSeason(entry, sinceTs, state) {
            const t0 = Math.floor(Date.now() / 1000);
            let found = 0;
            let title = entry.name;
            for (let pn = 1; pn <= 100; pn++) {
                const json = await apiGet(API.seasonArchives(entry.mid, entry.seasonId, pn), 'https://space.bilibili.com/');
                const page = Core.parseSeasonPage(json, sinceTs);
                const merged = Core.mergeVideos(state.videos, page.videos);
                found += merged.added;
                // seasons may include the owner's joint uploads; the season owner
                // is then a collaborator, not the true owner -> settle conflicts too
                for (const c of merged.conflicts) await this.resolveCoopOwner(state, c.bvid);
                if (page.meta.seasonId) {
                    const s = state.seasons[page.meta.seasonId] = state.seasons[page.meta.seasonId]
                        || { seasonId: page.meta.seasonId, mid: page.meta.mid, title: page.meta.name, lastTs: 0 };
                    if (page.meta.name) { s.title = page.meta.name; if (!title) title = page.meta.name; }
                    if (page.meta.mid) Core.mergeUps(state.ups, { [page.meta.mid]: { name: '', face: page.meta.cover } });
                }
                UI.progressSub(`${title || entry.seasonId} · 第${pn}页 · 累计+${found}`);
                if (!page.hasMore) break;
            }
            if (state.seasons[entry.seasonId]) state.seasons[entry.seasonId].lastTs = t0;
            else state.seasons[entry.seasonId] = { seasonId: entry.seasonId, mid: entry.mid, title, lastTs: t0 };
            return found;
        },

        /** Enumerate the user's bangumi/drama follow list (type 1 + 2 merged).
         *  Returns { follows: [{seasonId, title}], liveSet } for queueing + cleanup,
         *  or null when the list could not be fetched (cleanup is then skipped). */
        async getBangumiFollows(myMid) {
            const follows = [];
            const liveSet = new Set();
            try {
                for (const type of [1, 2]) {
                    let pn = 1;
                    for (;;) {
                        const json = await apiGet(API.bangumiFollow(myMid, type, pn), `https://space.bilibili.com/${myMid}/bangumi`);
                        const page = Core.parseBangumiFollowList(json);
                        for (const it of page.list) {
                            if (!liveSet.has(it.seasonId)) { liveSet.add(it.seasonId); follows.push({ seasonId: it.seasonId, title: it.title }); }
                        }
                        if (!page.hasNext || !page.list.length || pn >= 30) break;
                        pn++;
                    }
                }
                return { follows, liveSet };
            } catch (e) {
                UI.log(`追番追剧列表获取失败(${e.message})，本次跳过对应内容`, 'warn');
                return null;
            }
        },

        /** Fetch one followed season's full episode list (single request, no window limit). */
        async scanBangumi(entry, state) {
            const json = await apiGet(API.pgcSeason(entry.seasonId), 'https://space.bilibili.com/');
            const page = Core.parsePgcSeason(json);
            const merged = Core.mergeVideos(state.videos, page.videos);
            for (const c of merged.conflicts) await this.resolveCoopOwner(state, c.bvid); // defensive: pgc lane has no upMid
            UI.progressSub(`${page.title || entry.seasonId} · ${page.videos.length} 集 · +${merged.added}`);
            return merged.added;
        },

        /** Archive the user's own watch history (all business types), paging
         *  the cursor API to the very end of the cloud list on EVERY run
         *  (same self-healing philosophy as the season lane): an entry
         *  deleted locally but still alive in the cloud simply comes back on
         *  the next scan, while a cloud-side deletion never resurfaces. */
        async scanHistory(state) {
            let max = 0, business = '', viewAt = 0;
            let found = 0;
            for (let i = 0; i < 2000; i++) { // safety cap: 2000 pages x 30 items
                const json = await apiGet(API.historyCursor(max, business, viewAt), 'https://www.bilibili.com/history');
                const page = Core.parseHistoryCursorPage(json, 0);
                const merged = Core.mergeVideos(state.videos, page.videos);
                found += merged.added;
                Core.mergeUps(state.ups, page.ups);
                for (const c of merged.conflicts) await this.resolveCoopOwner(state, c.bvid);
                UI.progressSub(`历史记录 · 第${i + 1}页 · +${found}`);
                // stop only at the cloud's end
                if (!page.cursor || !page.videos.length) break;
                max = page.cursor.max; business = page.cursor.business; viewAt = page.cursor.viewAt;
            }
            return found;
        },

        /**
         * mode: 'full' (fresh sinceTs from UI date) | 'increment' (since lastScanTs)
         *       | 'resume' (continue stored scan)
         */
        async run(mode, dateStr) {
            if (this.running) { UI.log('已有扫描在进行中', 'warn'); return; }
            this.running = true;
            this.stopFlag = false;
            UI.setScanning(true);
            UI.captureAnchor(); // remember where the user was before data changes

            const state = Store.load();
            try {
                if (mode === 'resume' && !state.scan) {
                    UI.log('没有未完成的扫描', 'warn');
                    return;
                }

                let sinceTs;
                if (mode === 'resume') {
                    sinceTs = state.scan.sinceTs;
                } else if (mode === 'full') {
                    sinceTs = Core.dateStrToTs(dateStr);
                    if (!sinceTs) { UI.log('请先选择有效的起始日期', 'warn'); return; }
                } else {
                    // incremental: per-UP bound computed inside the loop (see Core.incSinceTs);
                    // store the fallback only, for reference/progress display
                    sinceTs = state.lastScanTs || 0;
                }

                if (mode !== 'resume') {
                    UI.log('正在获取账号信息与关注列表...');
                    const nav = await getNav(false);
                    if (!(nav.data && nav.data.isLogin)) throw new ApiError(-101, 'B站账号未登录');
                    const myMid = nav.data.mid;
                    const followings = await this.getFollowings(myMid);
                    UI.log('正在枚举"我追的"订阅合集...');
                    const collected = await this.getCollectedSeasons(myMid);
                    const collectedSeasons = collected || [];
                    UI.log('正在枚举追番追剧列表...');
                    const bangumi = await this.getBangumiFollows(myMid);
                    const bangumiFollows = bangumi ? bangumi.follows : [];
                    const liveBangumi = bangumi ? bangumi.liveSet : null;

                    if (mode === 'increment') {
                        // apply unfollow/unsubscribe/un-bangumi cleanup according to settings
                        const liveFollows = new Set(followings.map((u) => u.mid));
                        const liveSeasons = collected ? new Set(collectedSeasons.map((s) => s.seasonId)) : null;
                        const pr = Core.pruneSources(state, liveFollows, liveSeasons, liveBangumi, state.settings);
                        if (pr.removedVideos || pr.untagged) {
                            UI.log(`取关/退订清理：删除 ${pr.removedVideos} 条记录，${pr.untagged} 条移出对应分类`);
                        }
                    }

                    // interleave the four kinds round-robin (up / season /
                    // bangumi / history) so parallel workers pick up every
                    // source type from the start
                    const lanes = [
                        followings.map((u) => ({ kind: 'up', mid: u.mid, name: u.uname })),
                        collectedSeasons.map((s) => ({ kind: 'season', seasonId: s.seasonId, mid: s.mid, name: s.title })),
                        bangumiFollows.map((b) => ({ kind: 'bangumi', seasonId: b.seasonId, name: b.title || `追番 ${b.seasonId}` })),
                        [{ kind: 'history', name: '历史记录' }],
                    ];
                    const queue = [];
                    let remaining = lanes.reduce((n, l) => n + l.length, 0);
                    for (let i = 0; remaining > 0; i = (i + 1) % lanes.length) {
                        if (lanes[i].length) { queue.push(lanes[i].shift()); remaining--; }
                    }

                    state.scan = {
                        sinceTs,
                        startedAt: Math.floor(Date.now() / 1000),
                        queue,
                        done: 0,
                        errors: [],
                        mode,
                    };
                    Store.save(state);
                    if (mode === 'full') {
                        UI.log(`共 ${followings.length} 个关注 + ${collectedSeasons.length} 个订阅合集 + ${bangumiFollows.length} 部追番追剧，起始日期 ${Core.fmtDate(sinceTs)}`);
                    } else {
                        UI.log(`共 ${followings.length} 个关注 + ${collectedSeasons.length} 个订阅合集 + ${bangumiFollows.length} 部追番追剧，增量更新（新关注/新订阅将自动补全历史）`);
                    }
                }

                const scan = state.scan;
                const total = scan.queue.length;
                const workerBody = async () => {
                    for (;;) {
                        if (this.stopFlag) return;
                        const entry = scan.queue.shift();
                        if (!entry) return;
                        UI.progress(scan.done, total, entry.name || entry.mid);
                        try {
                            let found = 0;
                        if (entry.kind === 'season') {
                            // always pull the WHOLE season (id-deduped): seasons are
                            // short (a few pages), and trusting per-season lastTs let
                            // a past increment advance the timestamp while entries
                            // were lost to a parser bug - tags never healed. Full
                            // pulls make source tags and entries self-healing.
                            found = await this.scanSeason(entry, 0, state);
                        } else if (entry.kind === 'bangumi') {
                                found = await this.scanBangumi(entry, state);
                            } else if (entry.kind === 'history') {
                                // always pull the WHOLE cloud history: local-only
                                // deletions self-heal on the next scan (season-lane
                                // philosophy); cloud deletions never come back
                                found = await this.scanHistory(state);
                            } else {
                                const upSince = (scan.mode === 'increment')
                                    ? Core.incSinceTs(state.ups[entry.mid], state.globalFloorTs, state.lastScanTs)
                                    : sinceTs;
                                found = await this.scanUp(entry, upSince, state);
                            }
                            UI.log(`${entry.name || entry.mid}: +${found} 条`);
                        } catch (e) {
                            if (e.code === -100) { scan.queue.unshift(entry); return; } // stopped mid-entry: put it back
                            if (e.code === -101) throw e; // fatal: not logged in
                            scan.errors.push({ mid: entry.mid || entry.seasonId, uname: entry.name || '', msg: e.message });
                            UI.log(`${entry.name || entry.mid}: 失败 ${e.message}`, 'error');
                        }
                        scan.done++;
                        Store.save(state); // persist after every entry for resumability
                    }
                };
                const workers = [];
                for (let w = 0; w < CONFIG.workerCount; w++) workers.push(workerBody());
                await Promise.all(workers);
                if (this.stopFlag) { UI.log('扫描已暂停，可稍后"继续未完成的扫描"', 'warn'); Store.save(state); return; }

                // bangumi entries are scanned inside the queue above (kind='bangumi');
                // each followed season is fetched whole on every run, so nothing
                // extra to do here.

                state.lastScanTs = scan.startedAt;
                if (scan.mode === 'full') {
                    // deepest full-scan date becomes the backfill floor for newly followed UPs
                    state.globalFloorTs = state.globalFloorTs ? Math.min(state.globalFloorTs, sinceTs) : sinceTs;
                }
                const totalVids = Object.keys(state.videos).length;
                state.scan = null;
                Store.save(state);
                UI.log(`扫描完成：库中共 ${totalVids} 条视频，错误 ${scan.errors.length} 个`);
                UI.renderStats();
                UI.renderListAnchored();
            } catch (e) {
                UI.log(`扫描中断：${e.message}`, 'error');
                Store.save(state);
            } finally {
                this.running = false;
                this.stopFlag = false;
                UI.setScanning(false);
                UI.progress(null);
                UI.updateButtons();
            }
        },

        stop() {
            if (this.running) this.stopFlag = true;
        },
    };

    // ============================ Official history page injector ============================

    const HistoryPage = {
        observer: null,

        /** Runs only on www.bilibili.com/history: injects a "sync delete"
         *  button (cloud + local) into every watch-history card. The official
         *  page's own delete button only touches the cloud - local archives
         *  survive it, same as bilibili's server-side auto-deletion. */
        init() {
            if (location.host !== 'www.bilibili.com' || location.pathname !== '/history') return;
            try {
                this.observer = new MutationObserver(() => this.inject());
                this.observer.observe(document.body, { childList: true, subtree: true });
                this.inject();
            } catch (e) { /* never break the host page */ }
        },

        /** Map a card link to { biz, id, oid } in local-record terms.
         *  id: local record key (bvid / ep{n} / live{n} / cv{n}); oid: the raw
         *  cloud id when derivable from the url alone. */
        parseTarget(href) {
            let m;
            if ((m = href.match(/\/video\/(BV[a-zA-Z0-9]+)/))) return { biz: 'archive', id: m[1], oid: '' };
            if ((m = href.match(/live\.bilibili\.com\/(\d+)/))) return { biz: 'live', id: 'live' + m[1], oid: m[1] };
            if ((m = href.match(/\/read\/cv(\d+)/))) return { biz: 'article', id: 'cv' + m[1], oid: m[1] };
            if ((m = href.match(/\/bangumi\/play\/ep(\d+)/))) return { biz: 'pgc', id: 'ep' + m[1], oid: '' };
            return null;
        },

        /** Local state for the has-local-record check, cached briefly so the
         *  observer's frequent inject() runs don't re-parse the big store. */
        loadState() {
            const now = Date.now();
            if (!this._state || now - this._stateAt > 1000) {
                this._state = Store.load();
                this._stateAt = now;
            }
            return this._state;
        },

        inject() {
            const state = this.loadState();
            const links = document.querySelectorAll(
                'a[href*="/video/BV"], a[href*="live.bilibili.com/"], a[href*="/read/cv"], a[href*="/bangumi/play/ep"]'
            );
            for (const a of links) {
                // STRICTLY official history cards. The extension panel renders
                // its own /video/BV links and must never enter this path: the
                // old heuristic fallback (findCard) resolved to different
                // ancestors depending on layout timing, so re-evaluation kept
                // "not finding" the injected button, re-injecting it forever -
                // each insert fired the MutationObserver again and froze the
                // page. closest() only; if bilibili renames the card class the
                // buttons just disappear (safe degradation).
                const card = typeof a.closest === 'function' && a.closest('.history-card');
                if (!card) continue;

                const t = this.parseTarget(a.getAttribute('href') || '');
                if (!t) continue;

                // the button only makes sense when BOTH sides have the record;
                // cloud-only entries would need a slow detail lookup first
                const rec = state.videos[t.id];
                const hasLocal = !!rec && (rec.sources || []).indexOf('history') !== -1;

                const existing = card.querySelector('.bfua-sync-del');
                if (existing) {
                    // local record gone (deleted elsewhere) -> button goes too;
                    // in-flight deletions keep their button until settled
                    if (!hasLocal && existing.dataset.bfuaBusy !== '1') existing.remove();
                    continue;
                }
                if (!hasLocal) continue;

                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'bfua-sync-del';
                btn.textContent = '同步删除';
                btn.title = '同时删除B站云端与本插件本地的这条历史记录';
                btn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    this.deleteBoth(t, btn);
                });
                this.placeButton(card, btn);
            }
        },

        /** Insert the button as a SIBLING of right-actions (both children of
         *  .info__top), floating exactly like the official actions do:
         *  bilibili's CSS has .info__top{position:relative} and
         *  .right-actions{position:absolute;top:0;right:0;height:24px}, with
         *  the title carrying margin-right:80px to reserve that corner. The
         *  button uses the same mechanism at top:26px - zero document-flow
         *  height, so info__bottom never shifts down. Long titles keep their
         *  80px reserved corner; short-title cards float it over the empty
         *  right side of info__bottom (its metas are left fit-content). */
        placeButton(card, btn) {
            if (card.querySelector('.bfua-sync-del')) return; // already injected
            const top = card.querySelector('.info__top');
            if (top) {
                top.appendChild(btn); // absolute like right-actions, anchored by info__top{position:relative}
            } else {
                btn.style.position = 'static'; // layout changed: in-flow, never overlays
                card.appendChild(btn);
            }
        },

        /** Delete one history entry both cloud-side and locally. */
        async deleteBoth(t, btn) {
            if (!confirm('同时删除B站云端与本插件本地的这条历史记录？')) return;
            btn.disabled = true;
            btn.dataset.bfuaBusy = '1';
            try {
                const state = Store.load();
                const rec = state.videos[t.id];
                let kid = (rec && rec.hisKid) || '';
                if (!kid && t.biz === 'archive') {
                    // not archived locally yet: resolve the avid via the detail api
                    const json = await apiGet(API.videoView(t.id), 'https://www.bilibili.com/video/' + t.id);
                    const info = Core.parseVideoView(json);
                    if (info.aid) kid = 'archive_' + info.aid;
                }
                if (!kid && t.oid) kid = t.biz + '_' + t.oid; // live/article: url carries the id
                if (!kid) {
                    UI.log('无法确定该条目的云端标识（本地尚未入库，且类型无法从链接推断），请先执行一次增量更新', 'warn');
                    btn.disabled = false;
                    delete btn.dataset.bfuaBusy;
                    return;
                }
                const csrf = getCsrf();
                if (!csrf) { UI.log('未读取到 bili_jct（登录态失效？），无法删除云端记录', 'warn'); btn.disabled = false; delete btn.dataset.bfuaBusy; return; }
                const res = await apiPostForm(API.historyDelete, { kid, csrf }, 'https://www.bilibili.com/history');
                if (res.code !== 0) { UI.log(`云端历史删除失败：${res.message || res.code}`, 'error'); btn.disabled = false; delete btn.dataset.bfuaBusy; return; }
                Core.removeHistorySource(state, t.id);
                Store.save(state);
                UI.log(`已同时删除云端与本地历史（${kid}）`);
                this._state = null; // drop the cache: the local record is gone
                btn.remove();       // dynamic display: no local record -> no button
            } catch (e) {
                UI.log(`同步删除失败：${e.message}`, 'error');
                btn.disabled = false;
                delete btn.dataset.bfuaBusy;
            }
        },
    };

    // ============================ UI ============================

    const UI = {
        els: {},

        injectStyles() {
            const style = document.createElement('style');
            style.textContent = `
#bfua-fab{position:fixed;right:20px;bottom:20px;z-index:999990;width:44px;height:44px;border-radius:50%;background:#fb7299;color:#fff;border:none;cursor:pointer;font-size:20px;box-shadow:0 2px 8px rgba(0,0,0,.3);line-height:1}
#bfua-panel{position:fixed;right:20px;bottom:74px;z-index:999991;width:680px;max-width:calc(100vw - 32px);max-height:85vh;overflow:auto;background:#fff;color:#18191c;border-radius:12px;box-shadow:0 4px 24px rgba(0,0,0,.2);font-size:13px;display:none;padding:14px}
#bfua-panel.open{display:block}
#bfua-panel *{box-sizing:border-box}
.bfua-row{margin-bottom:10px}
.bfua-btn{border:1px solid #e3e5e7;background:#fff;color:#18191c;border-radius:6px;padding:5px 12px;cursor:pointer;font-size:13px;margin-right:6px}
.bfua-btn:hover{background:#f1f2f3}
.bfua-btn.primary{background:#fb7299;border-color:#fb7299;color:#fff}
.bfua-btn.danger{color:#e0533d;border-color:#ffb4a8}
.bfua-btn:disabled{opacity:.5;cursor:not-allowed}
#bfua-progress-bar{height:6px;background:#f1f2f3;border-radius:3px;overflow:hidden;margin:6px 0}
#bfua-progress-fill{height:100%;width:0;background:#fb7299;transition:width .3s}
#bfua-log{background:#f6f7f8;border-radius:6px;padding:8px;height:110px;overflow-y:auto;font-size:12px;line-height:1.7;font-family:Consolas,monospace;white-space:pre-wrap;word-break:break-all}
.bfua-log-warn{color:#b88100}
.bfua-log-error{color:#e0533d}
#bfua-list{border-top:1px solid #e3e5e7;margin-top:6px;height:46vh;overflow-y:auto}
#bfua-tabs{display:flex;gap:4px;margin-top:10px;flex-wrap:nowrap;overflow-x:auto}
.bfua-tab{border:1px solid #e3e5e7;background:#fff;color:#61666d;border-radius:6px;padding:4px 12px;cursor:pointer;font-size:12.5px;flex:0 0 auto}
.bfua-tab:hover{background:#f6f7f8}
.bfua-tab.active{background:#fb7299;border-color:#fb7299;color:#fff}
#bfua-settings-overlay{position:fixed;inset:0;z-index:999995;background:rgba(0,0,0,.4);display:none;align-items:center;justify-content:center}
#bfua-settings-overlay.open{display:flex}
#bfua-settings-card{background:#fff;color:#18191c;border-radius:12px;box-shadow:0 4px 24px rgba(0,0,0,.3);width:380px;max-width:calc(100vw - 32px);padding:16px;font-size:13px}
#bfua-settings-card label{display:flex;align-items:center;gap:8px;margin:12px 0;cursor:pointer}
#bfua-settings-card select{border:1px solid #e3e5e7;border-radius:6px;padding:4px 6px;font-size:13px;background:#fff;color:#18191c}
.bfua-item{display:flex;gap:10px;padding:8px 4px;border-bottom:1px solid #f1f2f3;color:inherit;text-decoration:none;line-height:1.45}
.bfua-item:hover{background:#f6f7f8}
.bfua-cover{flex:0 0 152px;width:152px;height:95px;border-radius:6px;object-fit:cover;background:#e3e5e7}
.bfua-cover-empty{flex:0 0 152px;width:152px;height:95px;border-radius:6px;background:#e3e5e7;display:flex;align-items:center;justify-content:center;color:#9499a0;font-size:22px}
.bfua-meta{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;justify-content:center}
.bfua-line1{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.bfua-face{width:22px;height:22px;border-radius:50%;object-fit:cover;background:#e3e5e7}
.bfua-face-empty{width:22px;height:22px;border-radius:50%;background:#e3e5e7;flex:0 0 22px}
.bfua-up{color:#00aeec;font-size:13px}
.bfua-coop{color:#9499a0;font-size:11px;cursor:help;flex:0 0 auto}
.bfua-badge-dyn{color:#ff7f24;border:1px solid #ffb27a;border-radius:4px;padding:0 4px;font-size:11px}
.bfua-dur{color:#9499a0;font-size:12px;margin-left:auto;flex:0 0 auto}
.bfua-del{border:1px solid #e3e5e7;background:#fff;color:#61666d;border-radius:6px;padding:3px 10px;font-size:12px;cursor:pointer;flex:0 0 auto;margin-left:6px}
.bfua-del:hover{color:#e0533d;border-color:#ffb4a8}
.bfua-sync-del{position:absolute;top:26px;right:0;border:1px solid #e3e5e7;background:rgba(255,255,255,.92);color:#61666d;border-radius:6px;padding:2px 8px;font-size:12px;cursor:pointer;z-index:1}
.bfua-sync-del:hover{color:#e0533d;border-color:#ffb4a8}
.bfua-sync-del:disabled{opacity:.5;cursor:default}
.bfua-title{font-size:13.5px;margin:3px 0;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.bfua-time{color:#9499a0;font-size:12px;font-family:Consolas,monospace}
#bfua-pager{display:flex;gap:5px;align-items:center;justify-content:center;padding:8px 0;flex-wrap:nowrap;overflow-x:auto}
#bfua-pager .bfua-btn{padding:4px 9px;font-size:12px;flex:0 0 auto}
#bfua-pager input{width:52px;border:1px solid #e3e5e7;border-radius:6px;padding:4px 4px;font-size:12px;text-align:center;background:#fff;color:#18191c;flex:0 0 auto}
#bfua-pager .bfua-page-info{color:#61666d;font-size:12px;white-space:nowrap;flex:0 0 auto}
.bfua-stats{color:#61666d;margin:6px 0}
@media (prefers-color-scheme:dark){
#bfua-panel{background:#1e2022;color:#e3e5e7}
.bfua-btn{background:#2f3134;border-color:#3f4145;color:#e3e5e7}
.bfua-btn:hover{background:#3a3c40}
#bfua-progress-bar{background:#2f3134}
#bfua-log{background:#17181a;color:#c9ccd0}
.bfua-item:hover{background:#26272a}
.bfua-item{border-bottom-color:#2f3134}
.bfua-item .up{color:#00aeec}
 #bfua-pager input{background:#2f3134;border-color:#3f4145;color:#e3e5e7}
 .bfua-del{background:#2f3134;border-color:#3f4145;color:#e3e5e7}
 .bfua-del:hover{color:#ff8071;border-color:#ffb4a8}
 .bfua-sync-del{background:rgba(30,32,34,.92);border-color:#3f4145;color:#e3e5e7}
 .bfua-sync-del:hover{color:#ff8071;border-color:#ffb4a8}
.bfua-cover,.bfua-cover-empty,.bfua-face,.bfua-face-empty{background:#3a3c40}
}
`;
            document.head.appendChild(style);
        },

        build() {
            this.injectStyles();

            const fab = document.createElement('button');
            fab.id = 'bfua-fab';
            fab.title = 'B站关注UP视频聚合器';
            fab.textContent = '📺';

            const panel = document.createElement('div');
            panel.id = 'bfua-panel';
            panel.innerHTML = `
<div class="bfua-row"><b>📺 关注UP视频聚合器</b>
  <button class="bfua-btn" id="bfua-close" style="float:right;padding:2px 8px">×</button>
</div>
<div class="bfua-row">
  <label>起始日期 <input type="date" id="bfua-since"></label>
  <button class="bfua-btn primary" id="bfua-full">全量补课</button>
  <button class="bfua-btn" id="bfua-inc">增量更新</button>
  <button class="bfua-btn" id="bfua-resume" hidden>继续未完成的扫描</button>
  <button class="bfua-btn danger" id="bfua-stop" hidden>停止</button>
</div>
<div class="bfua-row" id="bfua-progress-row" hidden>
  <div id="bfua-progress-text" style="color:#61666d"></div>
  <div id="bfua-progress-bar"><div id="bfua-progress-fill"></div></div>
</div>
<div class="bfua-row"><div id="bfua-log"></div></div>
<div class="bfua-stats" id="bfua-stats"></div>
<div class="bfua-row">
  <button class="bfua-btn" id="bfua-export">导出 JSON</button>
  <button class="bfua-btn" id="bfua-import">导入 JSON</button>
  <button class="bfua-btn" id="bfua-settings">⚙ 设置</button>
  <button class="bfua-btn danger" id="bfua-clear">清空数据</button>
  <input type="file" id="bfua-import-file" accept=".json,application/json" style="display:none">
</div>
<div id="bfua-tabs"></div>
<div id="bfua-list"></div>
<div id="bfua-pager"></div>
`;
            document.body.appendChild(fab);
            document.body.appendChild(panel);

            const overlay = document.createElement('div');
            overlay.id = 'bfua-settings-overlay';
            overlay.innerHTML = `
<div id="bfua-settings-card">
  <b>⚙ 设置</b>
  <button class="bfua-btn" id="bfua-settings-close" style="float:right;padding:2px 8px">×</button>
  <label>默认分类标签页
    <select id="bfua-set-default-tab">
      <option value="all">全部视频</option>
      <option value="follow">视频投稿</option>
      <option value="pgc">追番追剧</option>
      <option value="season">订阅合集</option>
      <option value="history">历史记录</option>
    </select>
  </label>
  <label><input type="checkbox" id="bfua-set-del-unsub"> 取消订阅合集时移除对应记录</label>
  <label><input type="checkbox" id="bfua-set-del-unfollow"> 取消关注UP主时移除对应记录</label>
  <label><input type="checkbox" id="bfua-set-del-bangumi"> 取消追番追剧时移除对应记录</label>
  <div style="color:#9499a0;font-size:12px;line-height:1.6;margin:8px 0">说明：更改即时生效。默认分类标签页在页面加载时读取，修改后下次刷新页面生效。交叉来源的视频只会移出对应分类页，所有来源都移除后才删除本地记录；联合投稿只要主UP或任一合作者仍被关注即保留。</div>
</div>
`;
            document.body.appendChild(overlay);

            this.els = {
                fab, panel,
                close: panel.querySelector('#bfua-close'),
                since: panel.querySelector('#bfua-since'),
                full: panel.querySelector('#bfua-full'),
                inc: panel.querySelector('#bfua-inc'),
                resume: panel.querySelector('#bfua-resume'),
                stop: panel.querySelector('#bfua-stop'),
                progressRow: panel.querySelector('#bfua-progress-row'),
                progressText: panel.querySelector('#bfua-progress-text'),
                progressFill: panel.querySelector('#bfua-progress-fill'),
                log: panel.querySelector('#bfua-log'),
                stats: panel.querySelector('#bfua-stats'),
                list: panel.querySelector('#bfua-list'),
                pager: panel.querySelector('#bfua-pager'),
                exportBtn: panel.querySelector('#bfua-export'),
                importBtn: panel.querySelector('#bfua-import'),
                importFile: panel.querySelector('#bfua-import-file'),
                clearBtn: panel.querySelector('#bfua-clear'),
                tabs: panel.querySelector('#bfua-tabs'),
                settingsBtn: panel.querySelector('#bfua-settings'),
                settingsOverlay: overlay,
                settingsClose: overlay.querySelector('#bfua-settings-close'),
                setDefaultTab: overlay.querySelector('#bfua-set-default-tab'),
                setDelUnsub: overlay.querySelector('#bfua-set-del-unsub'),
                setDelUnfollow: overlay.querySelector('#bfua-set-del-unfollow'),
                setDelBangumi: overlay.querySelector('#bfua-set-del-bangumi'),
            };

            fab.addEventListener('click', () => {
                const isOpen = panel.classList.toggle('open');
                if (isOpen) { this.renderTabs(); this.renderStats(); this.renderList(this.loadPage()); this.updateButtons(); }
            });
            // quick paging with arrow keys while the panel is open
            document.addEventListener('keydown', (e) => {
                if (!panel.classList.contains('open')) return;
                const tag = (document.activeElement && document.activeElement.tagName) || '';
                if (tag === 'INPUT' || tag === 'TEXTAREA') return;
                if (e.key === 'ArrowLeft') { e.preventDefault(); this.renderList(this.currentPage - 1); }
                else if (e.key === 'ArrowRight') { e.preventDefault(); this.renderList(this.currentPage + 1); }
            });
            this.els.close.addEventListener('click', () => panel.classList.remove('open'));
            this.els.full.addEventListener('click', () => ScanEngine.run('full', this.els.since.value));
            this.els.inc.addEventListener('click', () => {
                const state = Store.load();
                if (!Object.keys(state.videos).length && !confirm('当前没有基线数据，增量更新会把所有关注UP完整扫描一遍（等同全量）。仍要继续吗？')) return;
                ScanEngine.run('increment');
            });            this.els.resume.addEventListener('click', () => ScanEngine.run('resume'));
            this.els.stop.addEventListener('click', () => ScanEngine.stop());
            this.els.exportBtn.addEventListener('click', () => this.exportJson());
            this.els.settingsBtn.addEventListener('click', () => {
                const s = Store.load().settings;
                this.els.setDefaultTab.value = s.defaultTab || 'all';
                this.els.setDelUnsub.checked = s.delOnUnsubscribe !== false;
                this.els.setDelUnfollow.checked = s.delOnUnfollow !== false;
                this.els.setDelBangumi.checked = s.delOnUnfollowBangumi !== false;
                this.els.settingsOverlay.classList.add('open');
            });
            this.els.settingsClose.addEventListener('click', () => this.els.settingsOverlay.classList.remove('open'));
            this.els.settingsOverlay.addEventListener('click', (e) => {
                if (e.target === this.els.settingsOverlay) this.els.settingsOverlay.classList.remove('open');
            });
            // save on button only: writing the full state to GM storage is heavy,
            // per-change autosave caused visible lag. The default tab is read once
            // at page load - saving must NOT switch the in-memory current tab.
            // auto-save: settings live in their own tiny storage key, so writing
            // on every change is instant. The default tab is read once at page
            // load - changing it must NOT switch the in-memory current tab.
            const applySettings = () => {
                if (!this._settings) this._settings = Store.loadSettings();
                Store.saveSettings({
                    version: 1,
                    defaultTab: this.els.setDefaultTab.value,
                    delOnUnsubscribe: this.els.setDelUnsub.checked,
                    delOnUnfollow: this.els.setDelUnfollow.checked,
                    delOnUnfollowBangumi: this.els.setDelBangumi.checked,
                    pages: this._settings.pages,
                });
                this._settings = Store.loadSettings();
            };
            this.els.setDefaultTab.addEventListener('change', applySettings);
            this.els.setDelUnsub.addEventListener('change', applySettings);
            this.els.setDelUnfollow.addEventListener('change', applySettings);
            this.els.setDelBangumi.addEventListener('change', applySettings);
            this.els.importBtn.addEventListener('click', () => {
                if (ScanEngine.running) { this.log('扫描进行中，请先停止再导入', 'warn'); return; }                this.els.importFile.value = '';
                this.els.importFile.click();
            });
            this.els.importFile.addEventListener('change', () => {
                const file = this.els.importFile.files && this.els.importFile.files[0];
                if (file) this.importJson(file);
            });
            this.els.clearBtn.addEventListener('click', () => {
                if (ScanEngine.running) { this.log('扫描进行中，请先停止', 'warn'); return; }
                if (!confirm('确定清空全部已聚合的视频数据？')) return;
                Store.clear();
                this.anchorBvid = null;
                this._settings = Store.loadSettings();
                this._settings.pages = {};
                Store.saveSettings(this._settings);
                this.currentTab = null;
                this.renderStats();
                this.renderList(1);
                this.log('数据已清空');
                this.updateButtons();
            });

            this.updateButtons();
            this._settings = Store.loadSettings();
            this.currentTab = this.loadTab(); // read the default tab ONCE at page load
        },

        updateButtons() {
            const state = Store.load();
            const hasPending = Boolean(state.scan);
            const scanning = ScanEngine.running;
            this.els.resume.hidden = !hasPending || scanning;
            this.els.stop.hidden = !scanning;
            this.els.full.disabled = scanning;
            this.els.inc.disabled = scanning;
        },

        setScanning(on) {
            this.els.progressRow.hidden = !on;
            this.updateButtons();
        },

        progress(done, total, label) {
            if (done === null) { this.els.progressFill.style.width = '0%'; this._pDone = null; return; }
            this._pDone = done;
            this._pTotal = total;
            this._pLabel = label || '';
            const pct = total ? Math.round((done / total) * 100) : 0;
            this.els.progressFill.style.width = pct + '%';
            this._renderProgressText();
        },

        /** update only the label line (e.g. per-UP inner progress), keep the bar */
        progressSub(label) {
            this._pLabel = label || '';
            if (this._pDone != null) this._renderProgressText();
        },

        _renderProgressText() {
            const pct = this._pTotal ? Math.round((this._pDone / this._pTotal) * 100) : 0;
            this.els.progressText.textContent = `${this._pDone}/${this._pTotal} (${pct}%) ${this._pLabel}`;
        },

        log(msg, type) {
            const div = document.createElement('div');
            if (type) div.className = 'bfua-log-' + type;
            const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
            div.textContent = `[${time}] ${msg}`;
            this.els.log.appendChild(div);
            this.els.log.scrollTop = this.els.log.scrollHeight;
            while (this.els.log.children.length > 200) this.els.log.removeChild(this.els.log.firstChild);
        },

        renderStats() {
            const state = Store.load();
            const n = Object.keys(state.videos).length;
            const nSeasons = Object.keys(state.seasons || {}).length;
            const parts = [`库中 ${n} 条`];
            if (nSeasons) parts.push(`${nSeasons} 个订阅合集`);
            if (state.lastScanTs) parts.push(`上次扫描 ${Core.fmtDateTime(state.lastScanTs)}`);
            if (state.scan) parts.push(`未完成：剩余 ${state.scan.queue.length} 项`);
            if (state.scan && state.scan.errors && state.scan.errors.length) parts.push(`错误 ${state.scan.errors.length} 个`);
            this.els.stats.textContent = parts.join(' · ');
            this.updateButtons();
        },

        currentPage: 1,
        anchorBvid: null, // in-memory only (never persisted): first visible item when a scan starts

        TABS: [
            { id: 'all', label: '全部视频' },
            { id: 'follow', label: '视频投稿' },
            { id: 'pgc', label: '追番追剧' },
            { id: 'season', label: '订阅合集' },
            { id: 'history', label: '历史记录' },
        ],

        currentTab: null,

        /** The panel always opens on the configured default tab; in-session tab
         *  switches live in memory only. Per-tab page numbers persist in the
         *  tiny settings key - never in the big data store, so paging stays fast. */
        loadTab() {
            const s = Store.loadSettings();
            return this.TABS.some((t) => t.id === s.defaultTab) ? s.defaultTab : 'all';
        },

        renderTabs() {
            if (!this.currentTab) this.currentTab = this.loadTab();
            const tab = this.currentTab;
            this.els.tabs.innerHTML = '';
            for (const t of this.TABS) {
                const b = document.createElement('button');
                b.className = 'bfua-tab' + (t.id === tab ? ' active' : '');
                b.textContent = t.label;
                b.addEventListener('click', () => {
                    this.currentTab = t.id;
                    this.renderTabs();
                    this.renderList(this.loadPage()); // back to THIS tab's remembered page, not page 1
                });
                this.els.tabs.appendChild(b);
            }
        },

        /**
         * Capture the first visible item of the currently viewed page as the
         * resume anchor. Called at the start of EVERY scan run (full/increment/
         * resume), so the anchor always reflects where the user is right now.
         */
        captureAnchor() {
            this.anchorBvid = null;
            const state = Store.load();
            const list = Core.tabList(state.videos, this.currentTab || this.loadTab());
            if (!list.length) return;
            const pages = Math.ceil(list.length / CONFIG.listPageSize);
            const page = Math.min(this.loadPage() || 1, pages);
            const first = list[(page - 1) * CONFIG.listPageSize];
            if (first) this.anchorBvid = first.bvid;
        },

        /** Re-render the list positioned so the anchor video is still visible. */
        renderListAnchored() {
            const state = Store.load();
            const list = Core.tabList(state.videos, this.currentTab || this.loadTab());
            this.renderList(Core.pageForAnchor(list, this.anchorBvid, CONFIG.listPageSize));
        },

        /** persist current page (per-tab) in the tiny settings key */
        savePage(page) {
            if (!this._settings) this._settings = Store.loadSettings();
            this._settings.pages[this.currentTab || 'all'] = page;
            Store.saveSettings(this._settings);
        },
        loadPage() {
            if (!this._settings) this._settings = Store.loadSettings();
            const n = parseInt(this._settings.pages[this.currentTab || 'all'] || '1', 10);
            return Number.isFinite(n) && n >= 1 ? n : 1;
        },

        /** renderList(page, keepScroll): rebuild the page slice. keepScroll
         *  restores the previous scroll offset after in-place refreshes (e.g.
         *  deleting a history entry) so the viewport never jumps to the top;
         *  page switches keep the reset-to-top behavior. */
        renderList(page, keepScroll) {
            const state = Store.load();
            const tab = this.currentTab || this.loadTab();
            const list = Core.tabList(state.videos, tab);
            const pages = Math.max(1, Math.ceil(list.length / CONFIG.listPageSize));
            page = Math.min(Math.max(1, page), pages);
            this.currentPage = page;
            this.savePage(page);
            const slice = list.slice((page - 1) * CONFIG.listPageSize, page * CONFIG.listPageSize);
            const prevScroll = keepScroll ? this.els.list.scrollTop : 0;

            this.els.list.innerHTML = '';
            if (!slice.length) {
                this.els.list.innerHTML = '<div style="padding:24px;color:#9499a0;text-align:center">暂无数据，请先执行全量补课</div>';
            } else {
                for (const v of slice) {
                    const up = state.ups[v.upMid] || {};
                    const a = document.createElement('a');
                    a.className = 'bfua-item';
                    a.href = v.url;
                    a.target = '_blank';
                    a.rel = 'noopener';

                    // cover (16:10 thumbnail), placeholder when missing (pre-1.3.0 data)
                    if (v.cover) {
                        const img = document.createElement('img');
                        img.className = 'bfua-cover';
                        img.loading = 'lazy';
                        img.src = v.cover;
                        img.alt = '';
                        a.appendChild(img);
                    } else {
                        const ph = document.createElement('div');
                        ph.className = 'bfua-cover-empty';
                        ph.textContent = '🎬';
                        a.appendChild(ph);
                    }

                    const meta = document.createElement('div');
                    meta.className = 'bfua-meta';

                    const line1 = document.createElement('div');
                    line1.className = 'bfua-line1';
                    if (up.face) {
                        const face = document.createElement('img');
                        face.className = 'bfua-face';
                        face.loading = 'lazy';
                        face.src = up.face;
                        face.alt = '';
                        line1.appendChild(face);
                    } else {
                        const ph = document.createElement('div');
                        ph.className = 'bfua-face-empty';
                        line1.appendChild(ph);
                    }
                    const upNameEl = document.createElement('span'); upNameEl.className = 'bfua-up'; upNameEl.textContent = v.seasonName || up.name || v.upMid;
                    line1.appendChild(upNameEl);
                    // joint upload: "+N" marker next to the owner, hover lists the
                    // full staff roster with roles (owner titled UP主)
                    if (Array.isArray(v.staff) && v.staff.length > 1) {
                        const guests = v.staff.filter((s) => s.mid && s.mid !== v.upMid);
                        if (guests.length) {
                            const coop = document.createElement('span');
                            coop.className = 'bfua-coop';
                            coop.textContent = '合作 +' + guests.length;
                            coop.title = '联合投稿：' + v.staff.map((s) => `${s.name}（${s.title || '合作'}）`).join('、');
                            line1.appendChild(coop);
                        }
                    }
                    // highlight non-upload videos only (uploads are the common case -> keep quiet)
                    if (v.badge && v.badge !== '投稿视频') {
                        const badge = document.createElement('span');
                        badge.className = 'bfua-badge-dyn';
                        badge.textContent = v.badge;
                        line1.appendChild(badge);
                    }
                    const dur = document.createElement('span'); dur.className = 'bfua-dur';
                    // history tab: watch progress replaces the plain duration
                    dur.textContent = (tab === 'history' && Core.fmtWatchProgress(v)) || v.duration;
                    line1.appendChild(dur);
                    // local-only delete for history entries (cloud stays untouched)
                    if (tab === 'history' && (v.sources || []).indexOf('history') !== -1) {
                        const del = document.createElement('button');
                        del.type = 'button';
                        del.className = 'bfua-del';
                        del.textContent = '删除';
                        del.title = '删除本地历史记录（B站云端记录不受影响）';
                        del.addEventListener('click', (e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            this.deleteLocalHistory(v.bvid);
                        });
                        line1.appendChild(del);
                    }
                    meta.appendChild(line1);

                    const title = document.createElement('div');
                    title.className = 'bfua-title';
                    title.textContent = v.title;
                    meta.appendChild(title);

                    const time = document.createElement('div');
                    time.className = 'bfua-time';
                    // history tab lives on the watch timeline
                    time.textContent = Core.fmtDateTime((tab === 'history' && v.viewAt) ? v.viewAt : v.pubTs);
                    meta.appendChild(time);

                    a.appendChild(meta);
                    this.els.list.appendChild(a);
                }
            }

            this.els.pager.innerHTML = '';
            const mk = (text, target, disabled, title) => {
                const b = document.createElement('button');
                b.className = 'bfua-btn';
                b.textContent = text;
                b.disabled = disabled;
                if (title) b.title = title;
                b.addEventListener('click', () => this.renderList(target));
                return b;
            };
            const step = 10;
            const info = document.createElement('span');
            info.className = 'bfua-page-info';
            info.textContent = `${page} / ${pages}`;
            const jumpInput = document.createElement('input');
            jumpInput.type = 'number';
            jumpInput.min = '1';
            jumpInput.max = String(pages);
            jumpInput.value = String(page);
            jumpInput.title = '跳至指定页';
            const doJump = () => {
                const v = parseInt(jumpInput.value, 10);
                if (Number.isFinite(v)) this.renderList(v);
            };
            jumpInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doJump(); } });
            const jumpBtn = document.createElement('button');
            jumpBtn.className = 'bfua-btn';
            jumpBtn.textContent = '跳页';
            jumpBtn.addEventListener('click', doJump);
            this.els.pager.append(
                mk('首页', 1, page <= 1, '第一页'),
                mk('‹‹ 上10页', Math.max(1, page - step), page <= 1, `后退${step}页`),
                mk('‹ 上一页', page - 1, page <= 1, '上一页'),
                info,
                mk('下一页 ›', page + 1, page >= pages, '下一页'),
                mk('下10页 ››', Math.min(pages, page + step), page >= pages, `前进${step}页`),
                mk('尾页', pages, page >= pages, `最后一页 (共${pages}页)`),
                jumpInput,
                jumpBtn,
            );

            this.els.list.scrollTop = prevScroll; // top on page switch, restored on in-place refresh
        },

        /** Drop the local history tag of one entry (user clicked ✕ on a card).
         *  Cross-source entries survive via their remaining tags. */
        deleteLocalHistory(bvid) {
            const state = Store.load();
            if (!Core.removeHistorySource(state, bvid)) {
                this.log('该条目没有本地历史记录', 'warn');
                return;
            }
            Store.save(state);
            this.log(`已删除本地历史记录 ${bvid}（B站云端记录不受影响）`);
            this.renderStats();
            this.renderList(this.currentPage, true); // in-place refresh: keep scroll position
        },

        async importJson(file) {
            let data;
            try {
                data = JSON.parse(await file.text());
            } catch (e) {
                this.log(`导入失败：文件不是有效的 JSON (${e.message})`, 'error');
                return;
            }
            if (!data || !Array.isArray(data.videos)) {
                this.log('导入失败：不是本脚本导出的文件（缺少 videos 数组）', 'error');
                return;
            }
            try {
                const state = Store.load();
                const before = Object.keys(state.videos).length;
                const built = Core.buildFromVideoList(data.videos);
                // authoritative per-UP table (with lastTs) comes from the new export
                // format; legacy exports only carry per-video upName/face
                const importedUps = ((data.format === 'bfua-export-v1' || data.format === 'bfua-export-v2') && data.ups && typeof data.ups === 'object')
                    ? data.ups
                    : built.ups;
                const added = Core.mergeStateForImport(state, {
                    videos: built.videos,
                    ups: importedUps,
                    globalFloorTs: Number(data.globalFloorTs) || 0,
                    lastScanTs: Number(data.lastScanTs) || 0,
                });
                // v2 export: settings + seasons snapshot (migrating preferences & season progress)
                if (data.format === 'bfua-export-v2') {
                    if (data.settings && typeof data.settings === 'object' && !Object.keys(state.settings).length) {
                        state.settings = data.settings;
                    }
                    for (const [sid, info] of Object.entries(data.seasons || {})) {
                        const ex = state.seasons[sid];
                        if (!ex) state.seasons[sid] = info;
                        else if (info.lastTs && (!ex.lastTs || info.lastTs > ex.lastTs)) ex.lastTs = info.lastTs;
                    }
                }
                this._settings = Store.loadSettings(); // adopt imported settings (incl. pages)
                Store.save(state);
                this.log(`导入完成：新增 ${added} 条，合计 ${Object.keys(state.videos).length} 条（导入前 ${before} 条）`);
                this.renderTabs();
                this.renderStats();
                this.renderList(this.loadPage());
                this.updateButtons();
            } catch (e) {
                this.log(`导入失败：${e.message}`, 'error');
            }
        },

        exportJson() {
            const state = Store.load();
            const list = Core.sortedList(state.videos).map((v) => {
                const up = state.ups[v.upMid] || {};
                return { ...v, upName: up.name || '', face: up.face || '' }; // self-contained export
            });
            if (!list.length) { this.log('没有数据可导出', 'warn'); return; }
            const payload = {
                format: 'bfua-export-v2',
                exportedAt: new Date().toISOString(),
                count: list.length,
                globalFloorTs: state.globalFloorTs || 0,
                lastScanTs: state.lastScanTs || 0,
                settings: state.settings,
                ups: state.ups,
                seasons: state.seasons || {},
                videos: list,
            };
            const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = `bilibili-followup-${Core.fmtDate(Math.floor(Date.now() / 1000)).replace(/-/g, '')}.json`;
            a.click();
            URL.revokeObjectURL(a.href);
            this.log(`已导出 ${list.length} 条`);
        },
    };

    // ============================ Init ============================

    function init() {
        if (document.getElementById('bfua-fab')) return;
        if (typeof GM_xmlhttpRequest === 'undefined') {
            console.error('[bfua] 需要 GM_xmlhttpRequest 权限，请使用 Tampermonkey 安装');
            return;
        }
        UI.build();
        Sleeper.init(); // worker-based timer keeps scans running in background tabs
        HistoryPage.init(); // official history page: sync-delete buttons
        console.log('[bfua] 关注UP视频聚合器已加载');
    }

    if (typeof document === 'undefined') return; // offline/test environment

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
