window.localesData = null;
window.currentLanguage = localStorage.getItem('dh_lang') || 'en';

// --- Cross-navigation asset cache (stale-while-revalidate) ---
// locales.json and the shared component fragments are static between deploys.
// They are painted instantly from localStorage (zero round trips on repeat
// navigation) and revalidated in the background; a changed response updates
// the cache so the next navigation sees the new content. Pages that are
// already rendered re-apply translations/re-render via dh-language-changed.
const DH_LOCALES_KEY = 'dh_cache_locales';

function readTextCache(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
}
function writeTextCache(key, value) {
    try { localStorage.setItem(key, value); } catch (e) { /* storage full or blocked */ }
}

function initLocalization(callback) {
    let booted = false;
    const boot = () => { if (!booted) { booted = true; if (callback) callback(); } };

    // 1. Instant paint from the previous navigation's copy
    const cached = readTextCache(DH_LOCALES_KEY);
    if (cached) {
        try {
            window.localesData = JSON.parse(cached);
            window.applyLocalization();
            boot();
        } catch (e) {
            window.localesData = null; // corrupt cache: fall through to network
        }
    }

    // 2. Background revalidate so deploys propagate without extra latency
    fetch('/locales.json')
        .then(res => res.text())
        .then(text => {
            const data = JSON.parse(text);
            const serialized = JSON.stringify(data);
            if (serialized !== cached) {
                writeTextCache(DH_LOCALES_KEY, serialized);
                const hadData = !!window.localesData;
                window.localesData = data;
                window.applyLocalization();
                // Refresh already-rendered dynamic content once, the same way
                // a language switch does, so new/changed strings show up.
                if (hadData) {
                    document.dispatchEvent(new CustomEvent('dh-language-changed', { detail: window.currentLanguage }));
                }
            }
            boot();
        })
        .catch(err => {
            console.error("Failed to load locales.json", err);
            boot();
        });
}

document.addEventListener('DOMContentLoaded', () => {
    initLocalization(() => {
        loadComponent('sidebar-container', 'components/sidebar.html', () => {
            setActiveSidebarLink();
            fetchFeatures();
            window.applyLocalization();
        });
        loadComponent('header-container', 'components/header.html', () => {
            initWebSocket();
            updateTime();
            scheduleClockUpdates();
            
            // Root disk usage pill: fetch once and refresh every 30s
            loadRootUsageHeaderPill();
            setInterval(loadRootUsageHeaderPill, 30000);
            
            initNotificationSystem();
            updateNotifBadge();
            initGlobalTooltips();
            initGlobalConfirm();
            initModalEscape();
            initLayoutToggle();
            initPotatoToggle();
            
            const langSelect = document.getElementById('lang-select');
            if (langSelect) {
                langSelect.value = window.currentLanguage;
                langSelect.addEventListener('change', (e) => {
                    const newLang = e.target.value;
                    window.currentLanguage = newLang;
                    localStorage.setItem('dh_lang', newLang);
                    window.applyLocalization();
                    document.dispatchEvent(new CustomEvent('dh-language-changed', { detail: newLang }));
                });
            }
            window.applyLocalization();
        });
    });

    // Potato Mode initialization
    if (localStorage.getItem('potatoMode') === 'true') {
        document.body.classList.add('potato-mode');
    }

    // Initialize custom selects globally
    initCustomSelects();
    window.selectObserver = new MutationObserver((mutations) => {
        let shouldInit = false;
        mutations.forEach(m => {
            m.addedNodes.forEach(node => {
                if (node.nodeName === 'SELECT') shouldInit = true;
                else if (node.querySelectorAll && node.querySelectorAll('select').length > 0) shouldInit = true;
            });
        });
        if (shouldInit) {
            window.selectObserver.disconnect();
            initCustomSelects();
            window.selectObserver.observe(document.body, { childList: true, subtree: true });
        }
    });
    window.selectObserver.observe(document.body, { childList: true, subtree: true });

    // Performance Optimization: Dispatch cached data instantly for snappy page loads
    // This allows the UI to populate with disk data immediately upon navigation 
    // before the WebSocket even establishes a connection.
    const cached = sessionStorage.getItem('dh_ws_cache');
    if (cached) {
        try {
            processWebSocketData(JSON.parse(cached), true);
        } catch (e) {
            console.error("Error loading cached WS data:", e);
        }
    }

    // Initialize footer
    const mainWrapper = document.querySelector('.main-wrapper');
    if (mainWrapper) {
        const footerContainer = document.createElement('div');
        footerContainer.id = 'footer-container';
        footerContainer.className = 'footer';
        mainWrapper.appendChild(footerContainer);
        loadComponent('footer-container', 'components/footer.html', () => {
            initFooterTools();
        });
    }

    // Initialize global debug console (works on every page)
    initDebugConsole();

    // Initialize selection toolbars on any page with drive-checkbox items
    initSelectionToolbar();

    // Pause non-essential DOM updates while hidden; refresh once on return
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) return;
        updateTime();
        if (wsLatestSystemInfo) updateSystemInfoUI(wsLatestSystemInfo);
        flushWsDispatch();
    });
});

// --- Global Debug Console ---
function initDebugConsole() {
    const isDebug = localStorage.getItem('disk_hunter_debug') === 'true';

    // Remove any pre-existing inline debug-console so we have a single global instance
    const existing = document.getElementById('debug-console');
    if (existing) existing.remove();

    const panel = document.createElement('div');
    panel.id = 'debug-console';
    panel.className = 'debug-console-floating';
    panel.innerHTML = `
        <div class="debug-console-header">
            <span class="debug-header">API DEBUG TERMINAL</span>
            <div class="debug-console-controls">
                <button id="debug-clear-btn" title="Clear">Clear</button>
                <button id="debug-minimize-btn" title="Minimize">_</button>
            </div>
        </div>
        <div id="debug-output" class="debug-console-body">[System] Diagnostic terminal active. Awaiting execution...</div>
    `;
    document.body.appendChild(panel);

    const output = document.getElementById('debug-output');
    const clearBtn = document.getElementById('debug-clear-btn');
    const minBtn = document.getElementById('debug-minimize-btn');

    if (clearBtn) {
        clearBtn.addEventListener('click', () => { if (output) output.innerHTML = ''; });
    }
    if (minBtn) {
        minBtn.addEventListener('click', () => {
            panel.classList.toggle('minimized');
            minBtn.innerText = panel.classList.contains('minimized') ? '+' : '_';
        });
    }

    if (!isDebug) {
        panel.style.display = 'none';
        return;
    }

    panel.style.display = 'flex';

    // Global helper that any page JS can call
    window.debugLog = function(msg) {
        if (!output) return;
        const line = document.createElement('div');
        line.innerHTML = msg;
        output.appendChild(line);
        output.scrollTop = output.scrollHeight;
    };

    // Intercept all fetch calls to log API requests/responses
    const origFetch = window.fetch;
    window.fetch = async function(...args) {
        const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url ? args[0].url : String(args[0]));
        const method = (args[1] && args[1].method) || 'GET';
        const isApi = url.includes('/api/') || url.includes('/ws');
        if (isApi) {
            window.debugLog(`<span style="color:#3b82f6;">[Fetch]</span> ${method} ${url}`);
        }
        try {
            const res = await origFetch.apply(this, args);
            if (isApi) {
                window.debugLog(`<span style="color:var(--accent-green);">[Response]</span> ${url} → ${res.status} ${res.statusText}`);
            }
            return res;
        } catch (err) {
            if (isApi) {
                window.debugLog(`<span style="color:red;">[Error]</span> ${url} → ${err.message || err}`);
            }
            throw err;
        }
    };

    // Intercept WebSocket messages
    const origWS = window.WebSocket;
    window.WebSocket = function(...wsArgs) {
        const ws = new origWS(...wsArgs);
        const wsUrl = wsArgs[0];
        window.debugLog(`<span style="color:#a855f7;">[WebSocket]</span> Connecting to ${wsUrl}`);
        ws.addEventListener('open', () => window.debugLog(`<span style="color:var(--accent-green);">[WebSocket]</span> Connected`));
        ws.addEventListener('close', () => window.debugLog(`<span style="color:#f59e0b;">[WebSocket]</span> Disconnected`));
        ws.addEventListener('error', () => window.debugLog(`<span style="color:red;">[WebSocket]</span> Error`));
        return ws;
    };
    window.WebSocket.prototype = origWS.prototype;
    Object.setPrototypeOf(window.WebSocket, origWS);
}

function loadComponent(elementId, url, callback) {
    const container = document.getElementById(elementId);
    if (!container) {
        return;
    }
    const cacheKey = 'dh_cache_frag_' + url;
    let paintedFromCache = false;

    // Instant paint from the previous navigation's copy (zero round trips)
    const cached = readTextCache(cacheKey);
    if (cached) {
        container.innerHTML = cached;
        paintedFromCache = true;
        if (callback) callback();
    }

    fetch(url)
        .then(response => response.text())
        .then(data => {
            writeTextCache(cacheKey, data);
            if (!paintedFromCache) {
                container.innerHTML = data;
                if (callback) callback();
            }
            // Cache hit + changed content: the cache is updated above; the
            // live DOM keeps the current markup so per-component init
            // callbacks never run twice on one page. The next navigation
            // injects the new fragment.
        })
        .catch(error => {
            if (!paintedFromCache) {
                console.error(`Failed to load component ${url}:`, error);
            }
            // Cache hit + network failure: keep the painted copy (offline
            // resilience) and stay silent.
        });
}

function initFooterTools() {
    const currentPage = window.location.pathname.split('/').pop() || 'index.html';
    const cacheKey = 'dh_cache_frag_/tools.json';

    const renderTools = (text) => {
        const toolsContainer = document.getElementById('footer-tools-container');
        if (!toolsContainer) return;
        try {
            const data = JSON.parse(text);
            if (data[currentPage] && data[currentPage].length > 0) {
                const toolsList = data[currentPage].map(tool => `<a href="${tool.url}" target="_blank" rel="noopener noreferrer">${tool.name}</a>`).join(' / ');
                toolsContainer.innerHTML = `Thanks to: ${toolsList}`;
            } else {
                toolsContainer.innerHTML = '';
            }
        } catch (e) {
            console.error("Failed to parse tools.json", e);
        }
    };

    const cached = readTextCache(cacheKey);
    if (cached) renderTools(cached);

    fetch('/tools.json')
        .then(res => res.text())
        .then(text => {
            writeTextCache(cacheKey, text);
            if (text !== cached) renderTools(text);
        })
        .catch(err => console.error("Failed to load tools.json", err));
}

function setActiveSidebarLink() {
    const currentPage = window.location.pathname.split('/').pop() || 'index.html';
    const pageIdMap = {
        'index.html': 'nav-index',
        'shredding.html': 'nav-shredding',
        'history.html': 'nav-history',
        'smartctl.html': 'nav-smartctl',
        'smart_history.html': 'nav-smart-history',
        'network-share.html': 'nav-network-share',
        'partition.html': 'nav-partition',
        'partition_history.html': 'nav-partition-history',
        'speedtest.html': 'nav-speedtest',
        'speedtest_history.html': 'nav-speedtest-history',
        'iso.html': 'nav-iso',
        'iso_history.html': 'nav-iso-history',
        'data-management.html': 'nav-settings',
        'temperature.html': 'nav-settings',
        'notifications.html': 'nav-settings',
        'settings.html': 'nav-settings'
    };
    
    // Each collapsible sub-item and the parent module that reveals it
    const submenuParentMap = {
        'nav-history': 'nav-shredding',
        'nav-smart-history': 'nav-smartctl',
        'nav-partition-history': 'nav-partition',
        'nav-speedtest-history': 'nav-speedtest',
        'nav-iso-history': 'nav-iso'
    };
    
    // Default to index if not found
    // Temperature, Data Management and the Notifications page now live under
    // Settings (header bell for notifications): highlight Settings there.
    const activeId = pageIdMap[currentPage] || (currentPage === 'network.html' ? '' : 'nav-index');
    const activeLink = document.getElementById(activeId);
    if (activeLink) {
        activeLink.classList.add('active');
        // Sub-item page active: keep its parent module highlighted too
        if (activeLink.classList.contains('submenu-item')) {
            const parentLink = document.getElementById(submenuParentMap[activeId] || '');
            if (parentLink) {
                parentLink.classList.add('active');
            }
        }
    }

    // Show a sub-item only when its own page or its parent module page is active
    Object.keys(submenuParentMap).forEach(subId => {
        const subLink = document.getElementById(subId);
        if (subLink && (activeId === subId || activeId === submenuParentMap[subId])) {
            subLink.classList.add('visible');
        }
    });
}


async function loadRootUsageHeaderPill() {
    const el = document.getElementById('sys-root-usage');
    if (!el || document.hidden) return;
    try {
        const res = await fetch('/api/system/root-usage');
        const data = await res.json();
        if (data && data.status === 'success') {
            const usedGb = (data.used_bytes / 1073741824).toFixed(0);
            const totalGb = (data.total_bytes / 1073741824).toFixed(0);
            const text = `Disk ${data.percent_used}% (${usedGb}/${totalGb} GB)`;
            if (el.innerText !== text) el.innerText = text;
            el.title = `Root disk usage: ${data.percent_used}% (${usedGb} GB used of ${totalGb} GB)`;
        } else {
            if (el.innerText !== 'Disk --') el.innerText = 'Disk --';
        }
    } catch (e) {
        if (el.innerText !== 'Disk --') el.innerText = 'Disk --';
    }
}

function updateSystemInfoUI(data) {
    const hostnameEl = document.getElementById('sys-hostname');
    const tempEl = document.getElementById('sys-temp');
    const ipEl = document.getElementById('sys-ip');

    // Batched writes: each element is touched only when its text changed, so
    // an idle WS tick costs zero DOM mutations.
    if (hostnameEl && hostnameEl.innerText !== (data.hostname || 'Unknown')) hostnameEl.innerText = data.hostname || 'Unknown';
    if (ipEl && ipEl.innerText !== (data.ip || 'Unknown')) ipEl.innerText = data.ip || 'Unknown';

    // Temperature: render one pill per configured device. The legacy single
    // #sys-temp span is preserved for the first reading; extra devices are
    // injected as sibling pills inside the clickable temp container.
    const tempContainer = document.getElementById('temp-pill-container');
    const collectionEnabled = data.temperature_collection !== false;
    const temps = Array.isArray(data.temperatures) ? data.temperatures : [];

    if (tempEl) {
        let firstText;
        if (!collectionEnabled) {
            firstText = 'Disabled';
        } else if (temps.length === 0) {
            firstText = 'N/A';
        } else {
            const first = temps[0];
            firstText = (first.temp !== null && first.temp !== undefined) ? (first.temp + '\u00B0C') : 'N/A';
            // Keep the label showing the friendly device name when multiple sensors exist
            if (temps.length > 1) {
                firstText = `${first.name}: ${first.temp}\u00B0C`;
            }
        }
        if (tempEl.innerText !== firstText) tempEl.innerText = firstText;
    }

    // Extra temp pills: reuse existing elements in place (no remove/recreate
    // churn on every WS tick); add, update or remove only on real changes.
    if (tempContainer) {
        const parent = tempContainer.parentNode;
        if (!parent) return;
        const extras = (collectionEnabled && temps.length > 1) ? temps.slice(1) : [];
        const existing = Array.from(parent.querySelectorAll('.extra-temp-pill'));

        extras.forEach((t, i) => {
            const tempText = (t.temp !== null && t.temp !== undefined)
                ? `${t.name}: ${t.temp}\u00B0C`
                : `${t.name}: N/A`;
            let pill = existing[i];
            if (!pill) {
                pill = document.createElement('span');
                pill.className = 'info-pill extra-temp-pill';
                pill.style.marginLeft = '6px';
                pill.innerHTML = `<span class="temp-icon">\uD83C\uDF21\uFE0F</span> `;
                const textSpan = document.createElement('span');
                textSpan.className = 'temp-text';
                pill.appendChild(textSpan);
                parent.insertBefore(pill, tempContainer.nextSibling);
            }
            const textEl = pill.querySelector('.temp-text');
            if (textEl && textEl.textContent !== tempText) textEl.textContent = tempText;
        });

        for (let i = extras.length; i < existing.length; i++) {
            existing[i].remove();
        }
    }
}

// --- WebSocket payload dispatch ---
// Each section is diffed against the previous payload: the 'ws-<name>' event
// fires only when that section changed. Status sections carry live progress
// and always dispatch so running jobs keep updating.
const WS_SECTIONS = [
    'disks', 'smart_health', 'wipe_status', 'speedtest_status',
    'smart_status', 'iso_download_status', 'iso_write_status',
    'busy_disks', 'power_action'
];
// busy_disks dispatches only when the set changes; power_action appears only
// in one-off broadcasts from POST /api/system/power (never in the periodic
// payload), so it always dispatches when present.
const WS_PROGRESS_SECTIONS = ['wipe_status', 'speedtest_status', 'smart_status', 'iso_download_status', 'iso_write_status', 'power_action'];
const WS_CACHE_WRITE_INTERVAL = 5000; // min ms between 'dh_ws_cache' writes

const wsLastSectionJson = {}; // section -> last JSON string
const wsPending = {};         // section -> payload awaiting the next frame
let wsFlushScheduled = false;
let wsLastCacheWrite = 0;
let wsLatestSystemInfo = null;
let wsLatestSystemInfoJson = '';
window.latestBusyDisks = new Set();

function isDiskBusy(diskName) {
    return window.latestBusyDisks.has(diskName);
}

function updateBusyDisks(payload) {
    const busy = (payload && payload.busy_disks) || [];
    window.latestBusyDisks = new Set(busy);
}

function processWebSocketData(data, immediate = false) {
    let hasPending = false;
    WS_SECTIONS.forEach(name => {
        if (!data[name]) return;
        const payload = data[name];
        const json = JSON.stringify(payload);
        const changed = wsLastSectionJson[name] !== json;
        wsLastSectionJson[name] = json;
        if (changed || WS_PROGRESS_SECTIONS.indexOf(name) !== -1) {
            wsPending[name] = payload;
            hasPending = true;
        }
    });
    if (!hasPending) return;
    if (immediate) flushWsDispatch();
    else scheduleWsDispatch();
}

// Coalesce: several WS messages within one frame dispatch (render) only once
function scheduleWsDispatch() {
    if (wsFlushScheduled) return;
    wsFlushScheduled = true;
    requestAnimationFrame(flushWsDispatch);
}

function flushWsDispatch() {
    wsFlushScheduled = false;
    // Skip DOM updates while hidden; pending sections flush on visibilitychange
    if (document.hidden) return;
    WS_SECTIONS.forEach(name => {
        if (!(name in wsPending)) return;
        const payload = wsPending[name];
        delete wsPending[name];
        document.dispatchEvent(new CustomEvent('ws-' + name, { detail: payload }));
    });
}

let ws = null;
function initWebSocket() {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws`;
    
    ws = new WebSocket(wsUrl);
    
    ws.onopen = () => {
        console.log("WebSocket connected");
        document.dispatchEvent(new CustomEvent('ws-open'));
    };
    
    ws.onmessage = (event) => {
        try {
            const data = JSON.parse(event.data);
            
            if (data.system_info) {
                const json = JSON.stringify(data.system_info);
                if (json !== wsLatestSystemInfoJson) {
                    wsLatestSystemInfoJson = json;
                    wsLatestSystemInfo = data.system_info;
                    if (!document.hidden) updateSystemInfoUI(data.system_info);
                }
            }
            
            // Save to cache for instant navigation, excluding system_info (time/temp)
            const now = Date.now();
            if (now - wsLastCacheWrite >= WS_CACHE_WRITE_INTERVAL) {
                wsLastCacheWrite = now;
                const cacheData = { ...data };
                delete cacheData.system_info;
                sessionStorage.setItem('dh_ws_cache', JSON.stringify(cacheData));
            }

            updateBusyDisks(data);
            processWebSocketData(data);
        } catch (e) {
            console.error("WebSocket message parse error", e);
        }
    };
    
    ws.onclose = () => {
        console.log("WebSocket disconnected. Reconnecting in 3s...");
        setTimeout(initWebSocket, 3000);
    };
    
    ws.onerror = (err) => {
        console.error("WebSocket error", err);
        ws.close();
    };
}


let clockTooltipRefreshedAt = 0;

// Self-correcting 1 Hz scheduler aligned to the wall-clock second boundary:
// the label only ever changes on a second tick, so a drifting interval that
// fires between boundaries would either double-update or skip text changes.
function scheduleClockUpdates() {
    if (window.__dhClockTimer) clearTimeout(window.__dhClockTimer);
    window.__dhClockTimer = setTimeout(() => {
        updateTime();
        scheduleClockUpdates();
    }, 1000 - (Date.now() % 1000) + 2);
}

function updateTime() {
    if (document.hidden) return; // skip DOM writes while hidden; refreshed on visibilitychange
    const timeEl = document.getElementById('sys-time');
    if (!timeEl) return;

    const now = new Date();
    const timeString = now.toLocaleTimeString('en-US', { hour12: false });
    const dateString = now.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    const newText = `${dateString}, ${timeString}`;
    // Only touch the DOM when the displayed second actually changed
    if (timeEl.innerText !== newText) timeEl.innerText = newText;

    // Tooltip contents change only on DST transitions; refresh at most once
    // a minute instead of rewriting the attribute every second.
    const nowMs = performance.now();
    if (nowMs - clockTooltipRefreshedAt > 60000) {
        clockTooltipRefreshedAt = nowMs;
        const utcTime = now.toLocaleTimeString('en-US', { hour12: false, timeZone: 'UTC' });
        const estTime = now.toLocaleTimeString('en-US', { hour12: false, timeZone: 'America/New_York' });
        const currentTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        timeEl.parentElement.setAttribute('data-tooltip', `<strong>System Time</strong>UTC: ${utcTime}<br>EST: ${estTime}<br>Current: ${currentTz}`);
    }
}

// --- Global Tooltip Logic ---
let globalTooltip = null;

function initGlobalTooltips() {
    globalTooltip = document.getElementById('disk-hunter-tooltip');
    if (!globalTooltip) {
        globalTooltip = document.createElement('div');
        globalTooltip.id = 'disk-hunter-tooltip';
        globalTooltip.className = 'custom-tooltip';
        document.body.appendChild(globalTooltip);
    }

    document.body.addEventListener('mouseover', (e) => {
        const target = e.target.closest('[data-tooltip]');
        if (target) {
            const content = target.getAttribute('data-tooltip');
            if (content) {
                globalTooltip.innerHTML = content;
                globalTooltip.classList.add('visible');
            }
        }
    });

    document.body.addEventListener('mousemove', (e) => {
        if (!globalTooltip.classList.contains('visible')) return;
        
        const tooltipWidth = globalTooltip.offsetWidth;
        const tooltipHeight = globalTooltip.offsetHeight;
        const windowWidth = window.innerWidth;
        const windowHeight = window.innerHeight;

        let x = e.clientX + 15; // Offset from cursor by 15px
        let y = e.clientY + 15;

        // Collision detection logic to prevent the tooltip from rendering outside the viewport window
        if (x + tooltipWidth > windowWidth) {
            x = e.clientX - tooltipWidth - 15; // Flip to left of cursor
        }
        if (y + tooltipHeight > windowHeight) {
            y = e.clientY - tooltipHeight - 15; // Flip to above cursor
        }

        globalTooltip.style.left = x + 'px';
        globalTooltip.style.top = y + 'px';
    });

    document.body.addEventListener('mouseout', (e) => {
        const target = e.target.closest('[data-tooltip]');
        if (target) {
            // Check if relatedTarget is still within the target to avoid flickering
            if (!target.contains(e.relatedTarget)) {
                globalTooltip.classList.remove('visible');
            }
        }
    });
}

// --- Global Confirm Modal ---
function initGlobalConfirm() {
    let confirmModal = document.getElementById('custom-confirm-modal');
    if (!confirmModal) {
        confirmModal = document.createElement('div');
        confirmModal.id = 'custom-confirm-modal';
        confirmModal.className = 'modal-overlay';
        confirmModal.setAttribute('role', 'dialog');
        confirmModal.setAttribute('aria-modal', 'true');
        confirmModal.setAttribute('aria-labelledby', 'custom-confirm-title');
        confirmModal.innerHTML = `
            <div class="modal-box" style="max-width: 400px; margin: auto;">
                <div class="modal-header" id="custom-confirm-title" style="border-bottom:none; justify-content:center; padding-bottom: 10px; color: var(--accent-red);">Confirm Action</div>
                <div class="modal-content" id="custom-confirm-msg" style="text-align: center; color: var(--text-muted); font-size: 14px; padding-top: 0;">Are you sure?</div>
                <div class="modal-actions" style="border-top:none; justify-content:center; gap: 15px;">
                    <button class="btn-modal-cancel" id="btn-custom-confirm-no" style="display:none;">Cancel</button>
                    <button class="btn-action red" id="btn-custom-confirm-yes">Confirm</button>
                </div>
            </div>
        `;
        document.body.appendChild(confirmModal);
    }
}

// --- Global Escape dismissal for every modal/lightbox overlay ---
// One document-level listener instead of per-modal keydown handlers. The
// last open overlay in DOM order is the topmost; closing it emulates the
// Cancel button for the shared confirm dialog (its "active" class is the
// only open state). The dh-modal-escape event lets a page run its own
// close logic first (metadata reset, element removal).
function initModalEscape() {
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        const openOverlays = document.querySelectorAll(
            '.modal-overlay.active, .settings-modal-overlay.active, .lightbox-overlay.active'
        );
        if (!openOverlays.length) return;
        const top = openOverlays[openOverlays.length - 1];
        top.dispatchEvent(new CustomEvent('dh-modal-escape'));
        top.classList.remove('active');
    });
}

window.customConfirm = function(msg, onConfirm, title = "Confirm Action") {
    const modal = document.getElementById('custom-confirm-modal');
    if (!modal) {
        if (confirm(msg)) onConfirm();
        return;
    }
    
    document.getElementById('custom-confirm-title').innerText = title;
    document.getElementById('custom-confirm-msg').innerText = msg;
    
    const btnYes = document.getElementById('btn-custom-confirm-yes');
    const btnNo = document.getElementById('btn-custom-confirm-no');
    
    btnNo.style.display = 'block';
    
    const newBtnYes = btnYes.cloneNode(true);
    const newBtnNo = btnNo.cloneNode(true);
    btnYes.parentNode.replaceChild(newBtnYes, btnYes);
    btnNo.parentNode.replaceChild(newBtnNo, btnNo);
    
    newBtnNo.addEventListener('click', () => modal.classList.remove('active'));
    newBtnYes.addEventListener('click', () => {
        modal.classList.remove('active');
        if(onConfirm) onConfirm();
    });
    
    modal.classList.add('active');
};

window.customAlert = function(msg, title = "Alert") {
    const modal = document.getElementById('custom-confirm-modal');
    if (!modal) {
        alert(msg);
        return;
    }
    
    document.getElementById('custom-confirm-title').innerText = title;
    document.getElementById('custom-confirm-msg').innerText = msg;
    
    const btnYes = document.getElementById('btn-custom-confirm-yes');
    const btnNo = document.getElementById('btn-custom-confirm-no');
    
    btnNo.style.display = 'none';
    
    const newBtnYes = btnYes.cloneNode(true);
    btnYes.parentNode.replaceChild(newBtnYes, btnYes);
    
    newBtnYes.addEventListener('click', () => modal.classList.remove('active'));
    
    modal.classList.add('active');
};

// --- Custom JS Dropdown Component ---
// This class replaces native browser <select> elements with a custom-styled DOM structure
// to achieve a cohesive, glassmorphism aesthetic across the entire application.
// The trigger is keyboard-operable (Enter/Space open, ArrowUp/ArrowDown move,
// Escape closes) and carries combobox ARIA state for assistive technology.
let customSelectCounter = 0;

class CustomSelect {
    constructor(originalSelect) {
        this.originalSelect = originalSelect;
        this.wrapper = document.createElement('div');
        this.wrapper.className = 'custom-select-wrapper';

        this.trigger = document.createElement('div');
        this.trigger.className = 'custom-select-trigger';
        this.trigger.tabIndex = 0;
        this.trigger.setAttribute('role', 'combobox');
        this.trigger.setAttribute('aria-haspopup', 'listbox');
        this.trigger.setAttribute('aria-expanded', 'false');

        this.optionsContainer = document.createElement('div');
        this.optionsContainer.className = 'custom-select-options';
        this.optionsContainer.id = 'custom-select-options-' + (++customSelectCounter);
        this.optionsContainer.setAttribute('role', 'listbox');
        this.trigger.setAttribute('aria-controls', this.optionsContainer.id);

        // Insert wrapper before original select, then move original select inside
        this.originalSelect.parentNode.insertBefore(this.wrapper, this.originalSelect);
        this.wrapper.appendChild(this.originalSelect);
        this.wrapper.appendChild(this.trigger);
        this.wrapper.appendChild(this.optionsContainer);

        this.renderOptions();
        this.updateAriaSelected();

        this.trigger.addEventListener('click', (e) => {
            e.stopPropagation();
            this.toggle();
        });

        this.trigger.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                if (this.wrapper.classList.contains('open')) {
                    // Commit and close: the value is already selected live
                    // (moveSelection / option click), so Enter/Space just
                    // dismiss the open list.
                    this.close();
                } else {
                    this.open();
                }
            } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                if (!this.wrapper.classList.contains('open')) {
                    this.open();
                } else {
                    this.moveSelection(1);
                }
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                if (this.wrapper.classList.contains('open')) this.moveSelection(-1);
            } else if (e.key === 'Escape') {
                if (this.wrapper.classList.contains('open')) {
                    e.stopPropagation();
                    this.close();
                    this.trigger.focus();
                }
            }
        });

        // Close on outside click
        document.addEventListener('click', (e) => {
            if (!this.wrapper.contains(e.target)) {
                this.close();
            }
        });

        // Watch for changes to the original select's options
        this.observer = new MutationObserver(() => this.renderOptions());
        this.observer.observe(this.originalSelect, { childList: true, subtree: true, attributes: true, attributeFilter: ['selected'] });

        this.originalSelect.addEventListener('change', () => this.updateTriggerText());
    }

    renderOptions() {
        this.optionsContainer.innerHTML = '';
        const options = Array.from(this.originalSelect.options);

        if (options.length === 0) {
            this.trigger.innerHTML = `<span>No options</span><div class="custom-select-arrow"></div>`;
            return;
        }

        options.forEach((option, index) => {
            const optDiv = document.createElement('div');
            optDiv.className = 'custom-select-option';
            optDiv.setAttribute('role', 'option');
            optDiv.id = this.optionsContainer.id + '-opt-' + index;
            if (option.selected) optDiv.classList.add('selected');
            optDiv.innerText = option.innerText;

            optDiv.addEventListener('click', (e) => {
                e.stopPropagation();
                this.originalSelect.value = option.value;
                // Bubbling change event: page-level delegated listeners
                // (speedtest partition-select) must see dropdown selections,
                // matching native select behavior.
                this.originalSelect.dispatchEvent(new Event('change', { bubbles: true }));
                this.close();
                this.trigger.focus();
            });
            this.optionsContainer.appendChild(optDiv);
        });

        this.updateTriggerText();
    }

    updateTriggerText() {
        const selectedOption = this.originalSelect.options[this.originalSelect.selectedIndex];
        const text = selectedOption ? selectedOption.innerText : 'Select...';
        this.trigger.innerHTML = `<span>${text}</span><div class="custom-select-arrow"></div>`;

        // Update selected class in custom options
        const customOptions = this.optionsContainer.querySelectorAll('.custom-select-option');
        customOptions.forEach((opt, index) => {
            if (index === this.originalSelect.selectedIndex) {
                opt.classList.add('selected');
                opt.setAttribute('aria-selected', 'true');
            } else {
                opt.classList.remove('selected');
                opt.setAttribute('aria-selected', 'false');
            }
        });
        this.updateAriaSelected();
    }

    updateAriaSelected() {
        const idx = this.originalSelect.selectedIndex;
        if (idx >= 0) {
            this.trigger.setAttribute('aria-activedescendant', this.optionsContainer.id + '-opt-' + idx);
        } else {
            this.trigger.removeAttribute('aria-activedescendant');
        }
    }

    moveSelection(delta) {
        const options = Array.from(this.originalSelect.options);
        if (!options.length) return;
        let idx = this.originalSelect.selectedIndex + delta;
        idx = Math.max(0, Math.min(options.length - 1, idx));
        this.originalSelect.selectedIndex = idx;
        this.originalSelect.dispatchEvent(new Event('change', { bubbles: true }));
        this.updateAriaSelected();
    }

    toggle() {
        if (this.wrapper.classList.contains('open')) {
            this.close();
        } else {
            this.open();
        }
    }

    open() {
        // Close all other open custom selects, keeping their ARIA state
        // in sync (a bare class removal would leave aria-expanded="true").
        document.querySelectorAll('.custom-select-wrapper.open').forEach(wrapper => {
            if (wrapper !== this.wrapper) {
                wrapper.classList.remove('open');
                const otherTrigger = wrapper.querySelector('.custom-select-trigger');
                if (otherTrigger) otherTrigger.setAttribute('aria-expanded', 'false');
            }
        });
        this.wrapper.classList.add('open');
        this.trigger.setAttribute('aria-expanded', 'true');
    }

    close() {
        this.wrapper.classList.remove('open');
        this.trigger.setAttribute('aria-expanded', 'false');
    }
}

function initCustomSelects() {
    document.querySelectorAll('select').forEach(select => {
        // Prevent double initialization
        if (!select.parentElement || !select.parentElement.classList.contains('custom-select-wrapper')) {
            new CustomSelect(select);
        }
    });
}

// --- Centralized API Services ---
class DiskService {
    constructor() {
        this.cache = null;
        this.lastFetch = 0;
        this.fetchPromise = null;
    }

    async getDisks(force = false) {
        const now = Date.now();
        if (!force && this.cache && (now - this.lastFetch < 10000)) {
            return this.cache;
        }

        if (this.fetchPromise) {
            return this.fetchPromise;
        }

        this.fetchPromise = fetch('/api/disks')
            .then(res => res.json())
            .then(data => {
                this.cache = data;
                this.lastFetch = Date.now();
                this.fetchPromise = null;
                return data;
            })
            .catch(err => {
                this.fetchPromise = null;
                throw err;
            });

        return this.fetchPromise;
    }
}

class SpeedtestService {
    async start(drives, testType, size, timezone) {
        const isDebug = localStorage.getItem('disk_hunter_debug') === 'true';
        const debugConsole = document.getElementById('debug-console');
        const debugOutput = document.getElementById('debug-output');
        if (isDebug && debugConsole && debugOutput) {
            debugConsole.style.display = 'flex';
            debugOutput.innerHTML = `<span style="color: #3b82f6;">[System]</span> Initiate clicked. Sending request...<br>`;
        }

        const payload = { 
            drives: drives, 
            test_type: testType, 
            size: size,
            timezone: timezone
        };
        if (isDebug && debugOutput) {
            debugOutput.innerHTML += `<span style="color: #3b82f6;">[Payload]</span> ${JSON.stringify(payload)}<br>`;
        }

        try {
            const res = await fetch('/api/speedtest/start', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const result = await res.json();

            if (isDebug && debugOutput && result.debug) {
                debugOutput.innerHTML += `<span style="color: #a855f7;">[Backend Logs]</span><br>${result.debug.join('<br>')}<br>------------------------<br>`;
            }

            if (!res.ok) {
                if (isDebug && debugOutput) debugOutput.innerHTML += `<span style="color: red;">[Error]</span> ${result.message || 'Failed to start speedtest'}<br>`;
                throw new Error('Failed to start speedtest');
            }

            if (result.status !== 'success') {
                if (isDebug && debugOutput) debugOutput.innerHTML += `<span style="color: red;">[Error]</span> ${result.message}<br>`;
            } else {
                if (isDebug && debugOutput) debugOutput.innerHTML += `<span style="color: var(--accent-green);">[Success]</span> ${result.message}<br>`;
            }

            return result;
        } catch (err) {
            if (isDebug && debugOutput) debugOutput.innerHTML += `<span style="color: red;">[Critical Error]</span> ${err.message || err}<br>`;
            throw err;
        }
    }
}

class PartitionService {
    async action(drive, actionName, params) {
        const isDebug = localStorage.getItem('disk_hunter_debug') === 'true';
        const debugConsole = document.getElementById('debug-console');
        const debugOutput = document.getElementById('debug-output');
        if (isDebug && debugConsole && debugOutput) {
            debugConsole.style.display = 'flex';
            debugOutput.innerHTML = `<span style="color: #3b82f6;">[System]</span> Partition action clicked: ${actionName}. Sending request...<br>`;
        }

        const payload = { drive: drive, action: actionName, params: params };
        if (isDebug && debugOutput) {
            debugOutput.innerHTML += `<span style="color: #3b82f6;">[Payload]</span> ${JSON.stringify(payload)}<br>`;
        }

        try {
            const res = await fetch('/api/partitions/action', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify(payload)
            });
            const result = await res.json();

            if (isDebug && debugOutput && result.debug) {
                debugOutput.innerHTML += `<span style="color: #a855f7;">[Backend Logs]</span><br>${result.debug.join('<br>')}<br>------------------------<br>`;
            }

            if (!res.ok) {
                if (isDebug && debugOutput) debugOutput.innerHTML += `<span style="color: red;">[Error]</span> ${result.message || 'Failed to execute partition action'}<br>`;
                throw new Error('Failed to execute partition action');
            }

            if (result.status !== 'success') {
                if (isDebug && debugOutput) debugOutput.innerHTML += `<span style="color: red;">[Error]</span> ${result.message}<br>`;
            } else {
                if (isDebug && debugOutput) debugOutput.innerHTML += `<span style="color: var(--accent-green);">[Success]</span> ${result.message}<br>`;
            }

            return result;
        } catch (err) {
            if (isDebug && debugOutput) debugOutput.innerHTML += `<span style="color: red;">[Critical Error]</span> ${err.message || err}<br>`;
            throw err;
        }
    }
}

window.diskService = new DiskService();
window.speedtestService = new SpeedtestService();
window.partitionService = new PartitionService();

// Best-effort persistence of a serial -> Inventory ID mapping. Used by the
// Settings Inventory ID Manager and automatically by the shredding flow
// when a wipe is started with an Inventory ID, so the mapping is remembered
// for the next wipe of the same drive.
window.saveInventoryMapping = function(serial, inventoryId) {
    if (!serial || !inventoryId) return Promise.resolve(false);
    return fetch('/api/inventory', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serial: String(serial), inventory_id: String(inventoryId) })
    })
        .then(res => res.json())
        .then(data => data.status === 'success')
        .catch(() => false);
};

function fetchFeatures() {
    fetch('/api/system/features')
        .then(res => res.json())
        .then(data => {
            if (data.ENABLE_SHREDDER === false) {
                document.getElementById('nav-shredding')?.setAttribute('style', 'display: none !important');
                document.getElementById('nav-history')?.setAttribute('style', 'display: none !important');
            }
            if (data.ENABLE_SPEEDTEST === false) {
                document.getElementById('nav-speedtest')?.setAttribute('style', 'display: none !important');
                document.getElementById('nav-speedtest-history')?.setAttribute('style', 'display: none !important');
            }
            if (data.ENABLE_ISOWRITER === false) {
                document.getElementById('nav-iso')?.setAttribute('style', 'display: none !important');
                document.getElementById('nav-iso-history')?.setAttribute('style', 'display: none !important');
            }
            if (data.ENABLE_SMARTCTL === false) {
                document.getElementById('nav-smartctl')?.setAttribute('style', 'display: none !important');
                document.getElementById('nav-smart-history')?.setAttribute('style', 'display: none !important');
            }
            if (data.ENABLE_DATA_MANAGEMENT === false) {
                document.getElementById('nav-data-management')?.setAttribute('style', 'display: none !important');
                // Data Management moved under Settings: hide its settings row too
                document.getElementById('settings-row-data-management')?.setAttribute('style', 'display: none !important');
            }
            if (data.ENABLE_NETWORK_SHARE === false) {
                document.getElementById('nav-network-share')?.setAttribute('style', 'display: none !important');
            }
            if (data.POWER_ACTIONS_ENABLED === false) {
                document.getElementById('dashboard-power-controls')?.setAttribute('style', 'display: none !important');
            }
            if (data.ENABLE_DELETE_HISTORY === false) {
                // Hide clear history buttons
                const clearHistoryBtns = document.querySelectorAll('#btn-clear-history');
                clearHistoryBtns.forEach(btn => btn.setAttribute('style', 'display: none !important'));
                
                // Hide specific clear buttons in data management
                const dataMgmtClearBtns = [
                    'btn-clear-shred-logs', 'btn-clear-smart-logs', 'btn-clear-speedtest-logs',
                    'btn-clear-iso-logs', 'btn-clear-all-data-logs', 'btn-clear-all-pdfs',
                    'btn-clear-all-isos', 'btn-clear-all-images'
                ];
                dataMgmtClearBtns.forEach(id => {
                    document.getElementById(id)?.setAttribute('style', 'display: none !important');
                });
            }
            
            // Redirect if current page is disabled
            const currentPage = window.location.pathname.split('/').pop() || 'index.html';
            const disabledPagesMap = {
                'shredding.html': data.ENABLE_SHREDDER,
                'history.html': data.ENABLE_SHREDDER,
                'speedtest.html': data.ENABLE_SPEEDTEST,
                'speedtest_history.html': data.ENABLE_SPEEDTEST,
                'iso.html': data.ENABLE_ISOWRITER,
                'iso_history.html': data.ENABLE_ISOWRITER,
                'smartctl.html': data.ENABLE_SMARTCTL,
                'smart_history.html': data.ENABLE_SMARTCTL,
                'data-management.html': data.ENABLE_DATA_MANAGEMENT,
                'network-share.html': data.ENABLE_NETWORK_SHARE
            };
            if (disabledPagesMap[currentPage] === false) {
                window.location.href = 'index.html';
            }
        })
        .catch(err => console.error("Failed to fetch features:", err));
}

window.applyLocalization = function() {
    if (!window.localesData || !window.localesData[window.currentLanguage]) return;
    const langData = window.localesData[window.currentLanguage];
    document.querySelectorAll('[data-i18n]').forEach(el => {
        const key = el.getAttribute('data-i18n');
        if (langData[key]) {
            if (el.tagName === 'INPUT' && el.type === 'text') {
                el.placeholder = langData[key];
            } else {
                el.innerText = langData[key];
            }
        }
    });
};

window.translate = function(key, defaultVal) {
    if (window.localesData && window.localesData[window.currentLanguage] && window.localesData[window.currentLanguage][key]) {
        return window.localesData[window.currentLanguage][key];
    }
    return defaultVal;
};

function initPotatoToggle() {
    const btn = document.getElementById('btn-potato-toggle');
    if (!btn) return;
    const textEl = document.getElementById('potato-toggle-text');
    const sync = () => {
        const on = document.body.classList.contains('potato-mode');
        if (textEl) textEl.innerText = on ? 'Potato: ON' : 'Potato Mode';
        btn.classList.toggle('active', on);
    };
    sync();
    btn.addEventListener('click', () => {
        const on = !document.body.classList.contains('potato-mode');
        document.body.classList.toggle('potato-mode', on);
        localStorage.setItem('potatoMode', on ? 'true' : 'false');
        sync();
    });
}

function initLayoutToggle() {
    const btn = document.getElementById('btn-layout-toggle');
    if (!btn) return;

    const selectors = ['#disk-list-container', '#shred-list-container', '#drive-list-container', '#drive-selector'];
    const hasDriveList = selectors.some(sel => document.querySelector(sel));
    if (!hasDriveList) {
        btn.style.display = 'none';
        return;
    }

    window.applyGlobalLayout();

    btn.addEventListener('click', () => {
        const isIndex = window.location.pathname.endsWith('index.html') || window.location.pathname.endsWith('/');
        const defaultLayout = isIndex ? 'squares' : 'list';
        let currentLayout = localStorage.getItem('drive_view_layout') || defaultLayout;
        const nextLayout = currentLayout === 'list' ? 'squares' : 'list';
        localStorage.setItem('drive_view_layout', nextLayout);
        window.applyGlobalLayout();
        document.dispatchEvent(new CustomEvent('dh-layout-changed', { detail: nextLayout }));
    });
}

window.applyGlobalLayout = function() {
    const isIndex = window.location.pathname.endsWith('index.html') || window.location.pathname.endsWith('/');
    const defaultLayout = isIndex ? 'squares' : 'list';
    let layout = localStorage.getItem('drive_view_layout') || defaultLayout;
    
    const toggleText = document.getElementById('layout-toggle-text');
    if (toggleText) {
        toggleText.innerText = layout === 'list' ? 'Squares' : 'List';
    }

    const selectors = ['#disk-list-container', '#shred-list-container', '#drive-list-container', '#drive-selector'];
    selectors.forEach(sel => {
        const el = document.querySelector(sel);
        if (el) {
            if (layout === 'list') {
                el.classList.remove('squares-view');
                el.classList.add('list-view');
            } else {
                el.classList.remove('list-view');
                el.classList.add('squares-view');
            }
        }
    });
};

// --- Global Selection Toolbar (Select All / Deselect All / Filter) ---
// Auto-injects a toolbar above any container that has .drive-checkbox items.
// Works on shredding, smartctl, and speedtest pages without per-page changes.
function initSelectionToolbar() {
    const containerIds = ['shred-list-container', 'drive-list-container', 'drive-selector'];
    containerIds.forEach(id => {
        const container = document.getElementById(id);
        if (!container) return;

        // Insert toolbar before the container
        const toolbar = document.createElement('div');
        toolbar.className = 'selection-toolbar';
        toolbar.id = `toolbar-${id}`;
        toolbar.innerHTML = `
            <button class="sel-btn sel-all" data-target="${id}">Select All</button>
            <button class="sel-btn sel-none" data-target="${id}">Deselect All</button>
            <div class="sel-filter-wrapper">
                <input type="text" class="sel-filter" data-target="${id}" aria-label="Filter drives by model, serial or path" placeholder="Filter by model/serial/path (e.g. 860)..." />
            </div>
            <span class="sel-count" id="count-${id}">0 selected</span>
        `;

        container.parentNode.insertBefore(toolbar, container);

        // Select All: check all non-disabled, non-filtered checkboxes
        toolbar.querySelector('.sel-all').addEventListener('click', () => {
            const cards = container.querySelectorAll('.drive-card');
            cards.forEach(card => {
                if (card.dataset.filteredOut === 'true') return;
                const cb = card.querySelector('.drive-checkbox');
                if (cb && !cb.disabled && !cb.checked) {
                    cb.checked = true;
                    cb.dispatchEvent(new Event('change', { bubbles: true }));
                }
            });
            updateSelectionCount(id);
        });

        // Deselect All: uncheck all checkboxes
        toolbar.querySelector('.sel-none').addEventListener('click', () => {
            const cards = container.querySelectorAll('.drive-card');
            cards.forEach(card => {
                const cb = card.querySelector('.drive-checkbox');
                if (cb && cb.checked) {
                    cb.checked = false;
                    cb.dispatchEvent(new Event('change', { bubbles: true }));
                }
            });
            updateSelectionCount(id);
        });

        // Filter: hide/show cards based on text match
        const filterInput = toolbar.querySelector('.sel-filter');
        filterInput.addEventListener('input', () => {
            const query = filterInput.value.trim().toLowerCase();
            const cards = container.querySelectorAll('.drive-card');
            cards.forEach(card => {
                const text = (card.innerText || '').toLowerCase();
                if (query === '' || text.includes(query)) {
                    card.style.display = '';
                    card.dataset.filteredOut = 'false';
                } else {
                    card.style.display = 'none';
                    card.dataset.filteredOut = 'true';
                }
            });
        });
    });

    // Update counts periodically (catches programmatic selection changes)
    document.addEventListener('change', (e) => {
        if (e.target && e.target.classList && e.target.classList.contains('drive-checkbox')) {
            const container = e.target.closest('.drive-list-grid');
            if (container) updateSelectionCount(container.id);
        }
    });
}

function updateSelectionCount(containerId) {
    const container = document.getElementById(containerId);
    if (!container) return;
    const checked = container.querySelectorAll('.drive-checkbox:checked');
    const countEl = document.getElementById(`count-${containerId}`);
    if (countEl) countEl.innerText = `${checked.length} selected`;
}

// --- Global Notification System ---
const DH_NOTIF_KEY = 'dh_notifications';
const DH_NOTIF_READ_KEY = 'dh_notifications_read_ts';
const DH_NOTIF_MAX = 200;
const DH_NOTIF_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // keep a week of history

function getNotifications() {
    try {
        const list = JSON.parse(localStorage.getItem(DH_NOTIF_KEY)) || [];
        return Array.isArray(list) ? list : [];
    } catch (e) {
        return [];
    }
}

function saveNotifications(list) {
    list.sort((a, b) => b.ts - a.ts);
    const cut = Date.now() - DH_NOTIF_MAX_AGE_MS;
    localStorage.setItem(DH_NOTIF_KEY, JSON.stringify(list
        .filter(n => n.ts >= cut)
        .slice(0, DH_NOTIF_MAX)));
}

function getNotifUnreadCount() {
    const lastRead = parseInt(localStorage.getItem(DH_NOTIF_READ_KEY) || '0', 10);
    return getNotifications().filter(n => n.ts > lastRead).length;
}

function markAllNotificationsRead() {
    localStorage.setItem(DH_NOTIF_READ_KEY, String(Date.now()));
    updateNotifBadge();
}

function updateNotifBadge() {
    const badge = document.getElementById('notif-badge');
    if (!badge) return;
    const count = getNotifUnreadCount();
    if (count > 0) {
        badge.style.display = 'flex';
        badge.innerText = count > 99 ? '99+' : String(count);
    } else {
        badge.style.display = 'none';
    }
}

// Push a notification into the shared store and surface it on the current page.
function pushNotification(type, message, severity = 'info', opts = {}) {
    const entry = {
        id: 'n' + Date.now() + Math.random().toString(36).slice(2, 7),
        ts: Date.now(),
        type: type,
        message: message,
        severity: severity
    };
    const list = getNotifications();
    list.push(entry);
    saveNotifications(list);
    document.dispatchEvent(new CustomEvent('dh-notification', { detail: entry }));
    updateNotifBadge();
    // On the notifications page itself the list shows the entry, skip the banner.
    if (window.location.pathname.split('/').pop() !== 'notifications.html') {
        window.showNotificationBanner(entry.message, entry.severity);
    }
    if (opts && opts.silent) { /* reserved for future use */ }
    return entry;
}

// Temporary high-visibility banner at the top of the page.
window.showNotificationBanner = function(message, severity = 'info') {
    if (document.hidden) return;
    let banner = document.getElementById('global-notification-banner');
    if (!banner) {
        banner = document.createElement('div');
        banner.id = 'global-notification-banner';
        banner.className = 'global-notification-banner';
        document.body.appendChild(banner);
    }
    banner.className = 'global-notification-banner severity-' + severity + ' visible';
    banner.innerHTML = `
        <span class="banner-close" title="Dismiss">&#10005;</span>
        <span class="banner-text"></span>`;
    banner.querySelector('.banner-text').textContent = message;
    clearTimeout(window.__dhBannerTimer);
    window.__dhBannerTimer = setTimeout(() => {
        banner.classList.remove('visible');
    }, 6000);
    banner.querySelector('.banner-close').addEventListener('click', () => {
        clearTimeout(window.__dhBannerTimer);
        banner.classList.remove('visible');
    });
};

// Derive notifications from the existing WebSocket section events.
// Two payload shapes exist:
//  - task maps ({ id: { status } }) for ISO downloads/writes: a transition
//    from a running state into a terminal state becomes a notification.
//  - running-job lists ({ wiping: [...] } / { running_tests: [...] }): a job
//    vanishing from the list means it ended; the persistent history endpoint
//    then says whether it completed, failed, or hit a problematic disk.
const DH_RUNNING_STATES = ['running', 'preparing', 'starting', 'pending', 'downloading', 'writing', 'in_progress'];
const notifPrevStatus = {}; // section -> { id -> status }

function notifScanStatusMap(section, label, payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    const prev = notifPrevStatus[section] || {};
    const next = {};
    Object.entries(payload).forEach(([id, task]) => {
        if (!task || typeof task !== 'object') return;
        const st = String(task.status || '').toLowerCase();
        next[id] = st;
        const prevSt = prev[id];
        if (!prevSt) return; // ignore first sight (dedupe on page load / reconnect)
        if (DH_RUNNING_STATES.indexOf(prevSt) === -1) return; // only flag running -> terminal
        const description = task.filename
            ? task.filename
            : (task.device ? task.device.replace(/^\/dev\//, '') : (task.drive || id));
        if (st === 'completed') {
            pushNotification(section, label + ' completed: ' + description, 'success');
        } else if (st === 'error' || st === 'failed') {
            const detail = task.error ? ' (' + task.error + ')' : '';
            pushNotification(section, label + ' FAILED: ' + description + detail, 'error');
        }
    });
    notifPrevStatus[section] = next;
}

function notifScanRunningList(section, label, payload, listField, historyUrl) {
    const list = payload && Array.isArray(payload[listField]) ? payload[listField] : [];
    const prev = notifPrevStatus[section] || {};
    const next = {};
    list.forEach(job => {
        if (!job || !job.container) return;
        next[job.container] = 'running';
    });
    Object.keys(prev).forEach(container => {
        if (!(container in next)) {
            notifReportJobEnd(section, label, container, historyUrl);
        }
    });
    notifPrevStatus[section] = next;
}

// Find the newest terminal history entry for a container. History files are
// append-order (oldest first), so search from the end.
async function notifFindHistoryEntry(historyUrl, containerName) {
    try {
        const res = await fetch(historyUrl);
        const data = await res.json();
        const entries = (data && Array.isArray(data.history)) ? data.history : [];
        for (let i = entries.length - 1; i >= 0; i--) {
            const entry = entries[i];
            if (entry && entry.container_name === containerName && entry.status !== 'started') {
                return entry;
            }
        }
    } catch (e) { /* history unavailable */ }
    return null;
}

// A job container vanished from the running list: classify it from the
// persistent history so completions, failures and problematic disks each
// get the right severity in the notification and banner.
async function notifReportJobEnd(section, label, containerName, historyUrl) {
    let match = await notifFindHistoryEntry(historyUrl, containerName);
    if (!match) {
        // The monitor writes the history entry moments after the container
        // exits; retry once before falling back to a generic message.
        await new Promise(resolve => setTimeout(resolve, 3000));
        match = await notifFindHistoryEntry(historyUrl, containerName);
    }
    let message = label + ' job ended: ' + containerName;
    let severity = 'info';
    if (match) {
        const st = String(match.status || '').toLowerCase();
        if (st === 'completed') severity = 'success';
        else if (st === 'failed') severity = 'error';
        else if (st === 'stopped' || st === 'aborted') severity = 'warning';
        if (match.event) message = match.event;
    }
    pushNotification(section, message, severity);
}

function initNotificationSystem() {
    document.addEventListener('ws-wipe_status', (e) => notifScanRunningList('wipe', 'Wipe', e.detail, 'wiping', '/api/history'));
    document.addEventListener('ws-speedtest_status', (e) => notifScanRunningList('speedtest', 'Speed test', e.detail, 'running_tests', '/api/speedtest-history'));
    document.addEventListener('ws-smart_status', (e) => notifScanRunningList('smart', 'SMART test', e.detail, 'running_tests', '/api/smart-history'));
    document.addEventListener('ws-iso_download_status', (e) => notifScanStatusMap('iso_download', 'ISO download', e.detail));
    document.addEventListener('ws-iso_write_status', (e) => notifScanStatusMap('iso_write', 'ISO write', e.detail));

    // Problematic disks surfaced in the disks section.
    document.addEventListener('ws-disks', (e) => {
        const list = Array.isArray(e.detail) ? e.detail : [];
        notifScanDiskList(list);
    });
}

function notifScanDiskList(list) {
    (list || []).forEach(disk => {
        if (!disk || !disk.name) return;
        const name = disk.name;
        const issue =
            disk.warnings ||
            disk.problematic ||
            (/fail|warn|no_pm|uncorrect/i.test(String(disk.smart_status || '')) && String(disk.smart_status)) ||
            (/fail|warn/i.test(String(disk.health_status || '')) && disk.health_status) ||
            null;
        const prev = notifPrevStatus['disks'] || {};
        const prevIssue = prev[name + '__issue'] || null;
        const currentIssue = issue ? String(issue).trim() : null;
        if (currentIssue && currentIssue !== prevIssue) {
            pushNotification('disks', 'Drive warning on ' + name + ': ' + currentIssue, 'warning');
        }
        prev[name + '__issue'] = currentIssue;
        notifPrevStatus['disks'] = prev;
    });
}