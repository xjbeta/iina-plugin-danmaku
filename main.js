// ---------------------------------------------------------------------------
// Danmaku — IINA plugin, outer script
//
// One payload per file is produced and consumed on two sides:
//
//   on_load hook (mpv controller queue)
//     resolves the iina-plus endpoint, fetches iinaPlusArgs from GET /init,
//     applies per-file options, redirects stream-open-filename, then hands the
//     parsed payload to the main thread.
//
//   main thread (start-file, overlay, menu, observers)
//     consumes that payload exactly once and drives the danmaku overlay.
//
// /init is async, so mpv.start-file may win the race. Both sides go through
// consumeHandoff(); `handoff.applied` keeps a payload from landing twice.
// Design doc: Ytdl-Option-Loading-and-IINA-Open-Flow-zh-en.md
// ---------------------------------------------------------------------------
/// <reference path="node_modules/iina-plugin-definition/iina/index.d.ts" />

const { core, console, event, mpv, http, menu, overlay, preferences, utils, file } = iina;

const instanceID = (Math.random() + 1).toString(36).substring(3);

print('plugin loaded  instance=' + instanceID + '  mpv=' + core.getVersion().mpv);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

// Payload applied to the current file: menu, overlay init, quality switching.
var iinaPlusOpts;

// One payload per load: the hook writes `args`, the main thread takes it.
var handoff = {
    args: undefined,        // parsed iinaPlusArgs waiting to be applied
    applied: false,         // this file already consumed a payload
    generation: 0           // /init results from a superseded load are dropped
};

// Overlay / danmaku session state.
var danmakuWebLoaded = false;
var danmakuWebInited = false;
var overlayShowing = false;
var mpvPaused = false;

// No file is active. Cleared at start-file (the hook's late handoff uses it to
// know start-file already ran) and set again in deinit().
var stopped = true;

// In-flight plugin reload; swallow the mpv.end-file that follows it.
var mpvReloading = false;

// Observers.
var windowScaleListenerID, timePosListenerID;
var windowMainListenerID;
var visibilityPollTimer;
const VISIBILITY_POLL_MS = 500;

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------
function print(str) {
    console.log('[' + instanceID + '] ' + str);
};

function stringToHex(str) {
    return Array.from(str).map(c =>
        c.charCodeAt(0) < 128 ? c.charCodeAt(0).toString(16).padStart(2, '0') :
        encodeURIComponent(c).replace(/\%/g,'').toLowerCase()
      ).join('');
};

function hexToString(hex) {
    return decodeURIComponent('%' + hex.match(/.{1,2}/g).join('%'));
};

// End of file only: no request is in flight for this file any more, so the
// site Referer can be dropped.
function removeOpts() {
    mpv.set('referrer', '');
};

// ---------------------------------------------------------------------------
// iina-plus endpoint protocol — GET /init?id=<uuid>
// ---------------------------------------------------------------------------
// Player URL: http://127.0.0.1:<port>/video.mp4?id=<uuid>. The same local
// server answers /init with the hex payload; no payload ever travels in the
// URL, mpv options or the media request.
const ENDPOINT_PATTERN = /^https?:\/\/127\.0\.0\.1:(\d+)\/video\.mp4(?:\?|$)/;

function isEndpointUrl(url) {
    return ENDPOINT_PATTERN.test(url || '');
};

function endpointArgsInfo(url) {
    let m = ENDPOINT_PATTERN.exec(url || '');
    if (!m) {
        return undefined;
    }
    let idm = /[?&]id=([^&]+)/.exec(url);
    if (!idm) {
        return undefined;
    }
    return { 'port': m[1], 'id': decodeURIComponent(idm[1]) };
}

function withTimeout(promise, ms) {
    return Promise.race([
        promise,
        new Promise(function (resolve) {
            setTimeout(function () { resolve(undefined); }, ms);
        })
    ]);
}

// payload = stringToHex() output; validate before hexToString
function isIinaPlusHexPayload(payload) {
    return !!payload && payload.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(payload);
}

async function fetchInitPayload(url) {
    let info = endpointArgsInfo(url);
    if (!info) {
        return undefined;
    }
    let u = 'http://127.0.0.1:' + info.port + '/init';
    try {
        let response = await withTimeout(http.get(u, { params: { 'id': info.id } }), 1000);
        if (!response || response.statusCode !== 200) {
            print('init request failed: ' + (response ? response.statusCode : 'timeout'));
            return undefined;
        }
        let payload = (response.text || '').trim();
        if (!isIinaPlusHexPayload(payload)) {
            print('init payload invalid');
            return undefined;
        }
        return payload;
    } catch (e) {
        // IINA rejects with the response dict ({statusCode, reason, text}), not an Error
        print('init request error: ' + (e && e.statusCode !== undefined ? e.statusCode : e));
        return undefined;
    }
}

function decodeIinaPlusPayload(payload) {
    return JSON.parse(hexToString(payload));
}

// Read-only: the hook only resolves the payload; applying it belongs to the
// main thread (consumeHandoff).
async function resolveIinaPlusArgs(url) {
    let payload = await fetchInitPayload(url);
    if (!payload) {
        return undefined;
    }
    try {
        return decodeIinaPlusPayload(payload);
    } catch (e) {
        print('resolveIinaPlusArgs error: ' + e);
        return undefined;
    }
}

// ---------------------------------------------------------------------------
// Payload handoff — applied once per file
// ---------------------------------------------------------------------------
// The hook parks the parsed payload in handoff.args. start-file consumes it on
// the normal path; when start-file already ran before /init returned, the hook
// calls consumeHandoff(true) after leaving the controller queue. handoff.applied
// makes the two paths mutually exclusive.
function applyIinaPlusArgs(opts) {
    iinaPlusOpts = opts;
    iinaPlusOpts.mpvScript = undefined;
    switch (opts.type) {
        case 0: // 0 ws
        case 1: // 1 xmlFile
            loadDanmaku();
            break;
        default: // 2 none
            break;
    };
};

function consumeHandoff(late) {
    if (handoff.applied) {
        print('consumeHandoff ignored: already applied (' + mpv.getString('path') + ')');
        return;
    }
    let opts = handoff.args;
    handoff.args = undefined;
    if (!opts) {
        print('consumeHandoff: no iinaPlusArgs found');
        return;
    }
    handoff.applied = true;
    print('iina plus opts (from hook' + (late ? ', late' : '') + '): ' + JSON.stringify(opts));

    // Hook missed the redirect (e.g. direct URL): fall back to one loadfile,
    // never with undefined. A late payload must not load the file again.
    if (!late && opts.urls && !loadHookDidRedirect()) {
        let realUrl = opts.urls[opts.currentLine];
        if (realUrl) {
            mpvLoadfile(realUrl, opts.mpvScript);
        } else {
            print('consumeHandoff: no url for currentLine=' + opts.currentLine + ', skip fallback loadfile');
        }
    }

    applyIinaPlusArgs(opts);

    // start-file built the menu without opts; rebuild it with quality/line items
    if (late) {
        initMenuItems();
    }
};

// bare loadfile; per-file options are applied by the load hook in on_load
function mpvLoadfile(url, opts) {
    mpvReloading = true;
    loadHookLoad(url, opts);
};

// ---------------------------------------------------------------------------
// Overlay — show/hide, load/unload, XML file
// ---------------------------------------------------------------------------
function showOverlay(osc=true) {
    overlay.show();
    if (osc) {
        core.osd("Show Danmaku.");
    };
    overlayShowing = true;
    setObserver(true);
    startWindowMainListener();
};

function hideOverlay(osc=true) {
    overlay.hide();
    if (osc) {
        core.osd("Hide Danmaku.");
    };
    overlayShowing = false;
    setObserver(false);
    stopWindowMainListener();
};

function loadDanmaku() {
    if (!danmakuWebLoaded) {
        overlay.loadFile("DanmakuWeb/index.htm");
        danmakuWebLoaded = true;
    };
};

function unloadDanmaku() {
    if (danmakuWebLoaded) {
        overlay.simpleMode();
        danmakuWebLoaded = false;
    };
};

function loadXMLFile(path) {
    print('loadXMLFile.path: ' + path);
    loadDanmaku();
    const content = file.read(path);
    return stringToHex(content);
};

// ---------------------------------------------------------------------------
// Danmaku Web — init webview with payload & preferences
// ---------------------------------------------------------------------------
function initDanmakuWeb() {
    if (iinaPlusOpts === undefined) {
        return;
    };

    switch (iinaPlusOpts.type) {
        case 0:
            break;
        case 1:
            iinaPlusOpts.xmlContent = loadXMLFile(iinaPlusOpts.xmlPath);
            break;
        default:
            return;
    };

    iinaPlusOpts.dmOpacity = preferences.get('dmOpacity');
    iinaPlusOpts.dmSpeed = preferences.get('dmSpeed');
    iinaPlusOpts.dmFont = preferences.get('dmFont');

    var blockList = [];
    if (preferences.get('blockTypeScroll') == 1) {
        blockList.push('Scroll');
    };
    if (preferences.get('blockTypeTop') == 1) {
        blockList.push('Top');
    };
    if (preferences.get('blockTypeBottom') == 1) {
        blockList.push('Bottom');
    };
    if (preferences.get('blockTypeColor') == 1) {
        blockList.push('Color');
    };
    if (preferences.get('blockTypeAdvanced') == 1) {
        blockList.push('Advanced');
    };
    iinaPlusOpts.blockType = blockList.join(',');

    showOverlay(false);
    overlay.postMessage("initDM", iinaPlusOpts);
    danmakuWebInited = true;
    print('initDM....');

    // re-sync: the early setHidden was dropped and pauseChanged may not fire for a fresh file
    overlay.postMessage("setHidden", { 'hidden': !core.window.visible });
    overlay.postMessage("pauseChanged", { 'isPaused': mpvPaused });

    setObserver(true);
};

// ---------------------------------------------------------------------------
// Menu — danmaku file, show/hide, quality & line switching
// ---------------------------------------------------------------------------
function initMenuItems() {
    menu.removeAllItems();
    const danmakuMenuItem = menu.item("Danmaku");
    danmakuMenuItem.addSubMenuItem(menu.item("Select Danmaku File...", async () => {
        let path = await utils.chooseFile('Select Danmaku File...', {
            'chooseDir': false,
            'allowedFileTypes': ['xml']
        });
        iinaPlusOpts = {
            'xmlPath': path,
            'type': 1
        };
        loadDanmaku();
    }));

    danmakuMenuItem.addSubMenuItem(menu.separator());

    danmakuMenuItem.addSubMenuItem(menu.item("Show / Hide Danmaku", () => {
        overlayShowing ? hideOverlay() : showOverlay();
    }));

    menu.addItem(danmakuMenuItem);

    if (iinaPlusOpts === undefined) {
        return;
    };

    if (iinaPlusOpts.qualitys === undefined) {
        return;
    };

    const qualityItem = menu.item("Qualitys");
    iinaPlusOpts.qualitys.forEach((element, index) => {
        qualityItem.addSubMenuItem(menu.item(element, () => {
            requestNewUrl(element, iinaPlusOpts.currentLine);
        }, {
            selected: index == iinaPlusOpts.currentQuality
        }));
    });
    menu.addItem(qualityItem);

    if (iinaPlusOpts.lines === undefined) {
        return;
    };

    const lineItem = menu.item("Lines");
    iinaPlusOpts.lines.forEach((element, index) => {
        lineItem.addSubMenuItem(menu.item(element, () => {
            requestNewUrl(iinaPlusOpts.qualitys[iinaPlusOpts.currentQuality], index);
        }, {
            selected: index == iinaPlusOpts.currentLine
        }));
    });
    menu.addItem(lineItem);
};

// ---------------------------------------------------------------------------
// Request — fetch new URL on quality/line change from the iina-plus server
// ---------------------------------------------------------------------------
function requestNewUrl(quality, line) {
    print(quality + line);

    let u = 'http://127.0.0.1:' + iinaPlusOpts.port + '/video';
    let pars = {'url': iinaPlusOpts.rawUrl, 'key': quality, 'pluginAPI': '1'};

    let timePos = mpv.getNumber('time-pos');

    http.get(u, {params: pars}).then((response) => {
        let re = JSON.parse(hexToString(response.text));
        let urls = re.urls;
        var url;
        if (line >= urls.length) {
            line = 0;
        };

        url = urls[line];

        iinaPlusOpts.qualitys = re.qualitys;
        iinaPlusOpts.currentQuality = re.qualitys.indexOf(quality);
        iinaPlusOpts.lines = re.lines;
        iinaPlusOpts.currentLine = line;

        if (iinaPlusOpts.type != 0 && re.mpvScript != undefined) {
            re.mpvScript += ',start=' + timePos;
        };

        mpvLoadfile(url, re.mpvScript);
        initMenuItems();
    }).catch((response) => {
        print('requestNewUrl error: ' + response);
    });
};

// ---------------------------------------------------------------------------
// Observers — time-pos / window-scale listeners, window visibility
// ---------------------------------------------------------------------------
function reportVisibility() {
    overlay.postMessage("setHidden", { 'hidden': !core.window.visible });
};

function startWindowMainListener() {
    stopWindowMainListener();
    windowMainListenerID = event.on("iina.window-main.changed", reportVisibility);
    // sync initial state: no event fires when the window is already hidden
    reportVisibility();
    stopVisibilityPoll();
    visibilityPollTimer = setInterval(reportVisibility, VISIBILITY_POLL_MS);
};

function stopWindowMainListener() {
    if (windowMainListenerID) {
        event.off("iina.window-main.changed", windowMainListenerID);
        windowMainListenerID = undefined;
    };
    stopVisibilityPoll();
};

function stopVisibilityPoll() {
    if (visibilityPollTimer) {
        clearInterval(visibilityPollTimer);
        visibilityPollTimer = undefined;
    };
};

function setObserver(start) {
    let timePosKey = "mpv.time-pos.changed";
    let windowScaleKey = "mpv.window-scale.changed";

    function stop() {
        if (timePosListenerID) {
            event.off(timePosKey, timePosListenerID);
            timePosListenerID = undefined;
        };
        if (windowScaleListenerID) {
            event.off(windowScaleKey, windowScaleListenerID);
            windowScaleListenerID = undefined;
        };
    };

    if (start && !mpvPaused && danmakuWebLoaded && danmakuWebInited && overlayShowing) {
        print('Start Observers.');
        stop();
        if (iinaPlusOpts.type == 1) {
            timePosListenerID = event.on(timePosKey, (t) => {
                overlay.postMessage("timeChanged", {'time': t});
            });
        };
        windowScaleListenerID = event.on(windowScaleKey, () => {
            overlay.postMessage("resizeWindow", {});
        });
        initObserverValues();
    } else if (!start && (mpvPaused || !danmakuWebLoaded || !overlayShowing)) {
        print('Stop Observers.');
        stop();
    };
};

function initObserverValues() {
    print('init Observers.');
    let t = mpv.getNumber('time-pos');
    overlay.postMessage("timeChanged", {'time': t});
    overlay.postMessage("resizeWindow", {});
};

// ---------------------------------------------------------------------------
// Lifecycle — teardown on end-file / stop
// ---------------------------------------------------------------------------
function deinit() {
    handoff.applied = false;
    if (stopped) {
        // before start-file, loadHookReset is skipped and the hook's handover may linger (guarded in handleOnLoad)
        print('deinit skipped: stopped=true (before start-file)');
        return;
    };
    stopped = true;
    setObserver(false);
    stopWindowMainListener();
    iinaPlusOpts = undefined;
    loadHookReset();
    removeOpts();
    unloadDanmaku();
    overlayShowing = false;
    mpvPaused = false;
    danmakuWebInited = false;
};

// ---------------------------------------------------------------------------
// Event wiring — IINA / mpv lifecycle & state
// ---------------------------------------------------------------------------
event.on("iina.plugin-overlay-loaded", () => {
    print('iina.plugin-overlay-loaded');
    initDanmakuWeb();
});

// audio-file can't be set via file-local-options (mpv 0.38 returned -3); attach pending external audio here
event.on("iina.file-loaded", () => {
    loadHookApplyPendingAudio();
});

// WKWebView visibilitychange → reads core.window.visible
overlay.onMessage("checkVisibility", () => {
    let visible = core.window.visible;
    print('checkVisibility: visible=' + visible);
    overlay.postMessage("setHidden", { 'hidden': !visible });
});

event.on("mpv.start-file", () => {
    print('============================mpv.start-file============================');
    stopped = false;
    consumeHandoff(false);
    initMenuItems();
});

event.on("mpv.end-file", () => {
    print('============================mpv.end-file============================');
    if (mpvReloading) {
        mpvReloading = false;
        return;
    }
    deinit();
});

event.on("mpv.pause.changed", (isPaused) => {
    overlay.postMessage("pauseChanged", {'isPaused': isPaused});
    mpvPaused = isPaused;
    setObserver(!isPaused);
});

event.on("iina.pip.changed", (pip) => {
    print("PIP: " + pip);
});

// ---------------------------------------------------------------------------
// Load Hook — on_load: redirect + per-file options
// ---------------------------------------------------------------------------
// Registered on module evaluation, before any load. The hook runs on the mpv
// controller queue and only reads/writes mpv state; everything that touches the
// overlay is handed to the main thread through consumeHandoff().
// ---------------------------------------------------------------------------
var loadHookLoad, loadHookDidRedirect, loadHookApplyPendingAudio, loadHookReset;
(function () {
    var pending = null;             // per-file opts registered by loadHookLoad, consumed in on_load
    var redirected = false;         // initial load already redirected → start-file skips fallback load
    var pendingAudio = [];          // audio files to attach via audio-add after file-loaded
    var pendingAudioReferrer = '';  // global referrer written before attaching tracks

    // write target: probe `file-local-options/<name>` first, else global — mpv.set failures are
    // silent on the IINA side (return code dropped), so probing is the only reliable distinction
    // (never route via `option-info/<name>/expects-file`: it takes a path, not a track)
    function applyPerFileOptions(optionString) {
        if (!optionString) {
            return;
        }
        parseOptionString(optionString).forEach(function (kv) {
            var name = kv[0];
            var value = kv[1];

            // path-based track options are `-append` aliases, unassignable at runtime (-3 on 0.38)
            // and renamed on 0.41 (audio-files / external-files) → always audio-add, match by family
            if (/^(audio|external)-file/.test(name)) {
                pendingAudio.push(value);
                return;
            }
            // same value is reused for external tracks (pendingAudioReferrer)
            if (name === 'referrer') {
                pendingAudioReferrer = value;
            }

            var target = 'file-local-options/' + name;
            var probe = mpv.getString(target);
            if (probe === undefined || probe === null) {
                print('per-file option unknown to this mpv, set globally: ' + name);
                mpv.set(name, value);
                return;
            }
            mpv.set(target, value);
        });
    };

    // split on commas, but respect quotes (mpvScript titles may contain commas)
    function parseOptionString(str) {
        if (!str) {
            return [];
        }
        var parts = [];
        var buf = '';
        var inQuote = false;
        for (var i = 0; i < str.length; i++) {
            var c = str.charAt(i);
            if (c === '"') {
                inQuote = !inQuote;
                buf += c;
                continue;
            }
            if (c === ',' && !inQuote) {
                parts.push(buf);
                buf = '';
                continue;
            }
            buf += c;
        }
        parts.push(buf);

        var result = [];
        parts.forEach(function (part) {
            var idx = part.indexOf('=');
            if (idx <= 0) {
                return;
            }
            var name = part.substring(0, idx).trim();
            var value = part.substring(idx + 1).trim();
            if (value.length >= 2 && value.charAt(0) === '"' && value.charAt(value.length - 1) === '"') {
                value = value.substring(1, value.length - 1);
            }
            result.push([name, value]);
        });
        return result;
    };

    async function handleOnLoad() {
        var generation = ++handoff.generation;
        pendingAudio = [];              // fresh option set per load
        pendingAudioReferrer = '';

        var url = mpv.getString('stream-open-filename');
        print('on_load: ' + url);

        // (1) plugin-initiated load → apply the registered per-file options
        if (pending && pending.url === url) {
            var current = pending;
            pending = null;
            print('on_load: apply per-file options (plugin load)');
            applyPerFileOptions(current.options);
            return;
        }
        if (pending) {
            print('on_load: url mismatch with pending load. pending=' + pending.url);
        }

        // (2) initial load: IINA opened the local endpoint (/huya/<uuid>.flv is
        // playable as-is, never redirect) → fetch the payload by id, then swap
        // in the real URL
        if (!handoff.applied && isEndpointUrl(url)) {
            var opts = await resolveIinaPlusArgs(url);
            if (generation !== handoff.generation) {
                print('on_load: stale /init result dropped');
                return;
            }
            if (!opts) {
                print('on_load: keep original load, no iinaPlusArgs for endpoint');
                return;
            }
            handoff.args = opts;        // hand over to consumeHandoff at start-file
            var realUrl = opts.urls ? opts.urls[opts.currentLine] : undefined;
            if (realUrl) {
                print('on_load: redirect to ' + realUrl);
                applyPerFileOptions(opts.mpvScript);   // options (incl. referrer) before swapping the URL
                mpv.set('stream-open-filename', realUrl);
                redirected = true;
            } else if (opts.urls) {
                print('on_load: no url for currentLine=' + opts.currentLine + ', keep original load');
            }
            // start-file can precede this async fetch; no second start-file follows
            // a redirect, so apply the payload here when start-file already ran
            if (!stopped) {
                // leave the load hook before touching the overlay; a start-file
                // arriving in between wins and consumes the payload first
                setTimeout(function () { consumeHandoff(true); }, 0);
            }
            return;
        }

        // unrelated load (local file / direct URL): clear lingering state — a load failing
        // before start-file can otherwise leave handoff args, pending and redirected set
        handoff.args = undefined;
        pending = null;
        redirected = false;
    };

    function register() {
        // async callback must call next() exactly once, or this load hangs
        mpv.addHook('on_load', 10, async function (next) {
            try {
                await handleOnLoad();
            } catch (e) {
                print('on_load error: ' + e);
            }
            next();
        });
        print('on_load hook registered.');
    };

    loadHookLoad = function (url, opts) {
        pending = { 'url': url, 'options': opts };
        print('loadfile: ' + url + '  (per-file options deferred to on_load)');
        mpv.command('loadfile', [url]);
    };

    loadHookDidRedirect = function () {
        return redirected;
    };

    // main thread (iina.file-loaded): attach collected audio files via audio-add.
    // Referer must go through the global `referrer` (http-header-fields sends a second
    // Referer header → bilibili CDN 403); flags use `select` (`auto` = "not selected")
    loadHookApplyPendingAudio = function () {
        if (pendingAudio.length === 0) {
            return 0;
        }
        mpv.set('referrer', pendingAudioReferrer || '');
        var urls = pendingAudio;
        pendingAudio = [];
        pendingAudioReferrer = '';
        urls.forEach(function (url) {
            print('audio-add: ' + url);
            mpv.command('audio-add', [url, 'select']);
        });
        return urls.length;
    };

    loadHookReset = function () {
        pending = null;
        redirected = false;
        handoff.args = undefined;
        pendingAudio = [];
        pendingAudioReferrer = '';
    };

    register();
})();
