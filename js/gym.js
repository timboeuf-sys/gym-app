// Browser-Funktionen für die Gym-App: Speicher (IndexedDB), Bildschirm wach halten, Ton, Teilen/Export, Fotos.
window.gym = (function () {
    const DB = 'gymapp', STORE = 'kv';
    let dbPromise = null;
    function db() {
        if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open(DB, 1);
            req.onupgradeneeded = () => req.result.createObjectStore(STORE);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        return dbPromise;
    }
    async function idbGet(key) {
        try {
            const d = await db();
            return await new Promise((resolve, reject) => {
                const r = d.transaction(STORE, 'readonly').objectStore(STORE).get(key);
                r.onsuccess = () => resolve(r.result === undefined ? null : r.result);
                r.onerror = () => reject(r.error);
            });
        } catch (e) { console.warn('idbGet', e); return localStorage.getItem('gym:' + key); }
    }
    function idbSet(key, value) {
        // zusätzlich in localStorage spiegeln (falls klein), damit nichts verloren geht
        try { if (value.length < 400000) localStorage.setItem('gym:' + key, value); } catch (e) { }
        return db().then(d => new Promise((resolve, reject) => {
            const tx = d.transaction(STORE, 'readwrite');
            tx.objectStore(STORE).put(value, key);
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => reject(tx.error);
        })).catch(e => console.warn('idbSet', e));
    }
    function idbDel(key) {
        try { localStorage.removeItem('gym:' + key); } catch (e) { }
        return db().then(d => new Promise(resolve => {
            const tx = d.transaction(STORE, 'readwrite');
            tx.objectStore(STORE).delete(key);
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
        })).catch(() => { });
    }
    async function loadBoth() {
        let main = await idbGet('gymdata.json');
        if (!main) main = localStorage.getItem('gym:gymdata.json');
        let active = await idbGet('aktives-training.json');
        const lsActive = localStorage.getItem('gym:aktives-training.json');
        if (!active && lsActive) active = lsActive;
        return JSON.stringify({ main: main, active: active });
    }
    async function persist() {
        try { if (navigator.storage && navigator.storage.persist) return await navigator.storage.persist(); } catch (e) { }
        return false;
    }
    async function storageInfo() {
        try {
            if (navigator.storage && navigator.storage.estimate) {
                const e = await navigator.storage.estimate();
                const p = navigator.storage.persisted ? await navigator.storage.persisted() : false;
                return JSON.stringify({ usage: e.usage || 0, quota: e.quota || 0, persisted: p });
            }
        } catch (e) { }
        return JSON.stringify({ usage: 0, quota: 0, persisted: false });
    }

    // ---- Bildschirm wach halten
    let wakeLock = null, wantWake = false;
    async function requestWake() {
        if (!wantWake || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
        try { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } catch (e) { }
    }
    function setWake(on) {
        wantWake = on;
        if (on) requestWake();
        else if (wakeLock) { wakeLock.release().catch(() => { }); wakeLock = null; }
    }
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') { requestWake(); if (dotnetRef) dotnetRef.invokeMethodAsync('OnVisible').catch(() => { }); }
    });

    // ---- Ton (Web Audio, muss einmal durch Antippen freigeschaltet werden)
    let audio = null;
    function unlock() {
        try {
            if (!audio) audio = new (window.AudioContext || window.webkitAudioContext)();
            if (audio.state === 'suspended') audio.resume();
            const o = audio.createOscillator(), g = audio.createGain();
            g.gain.value = 0.0001; o.connect(g); g.connect(audio.destination); o.start(); o.stop(audio.currentTime + 0.01);
        } catch (e) { }
    }
    ['touchend', 'click'].forEach(ev => document.addEventListener(ev, unlock, { passive: true }));
    function beep() {
        try {
            if (!audio) unlock();
            const t0 = audio.currentTime;
            [[880, 0, 0.18], [880, 0.26, 0.18], [1175, 0.52, 0.32]].forEach(([f, s, d]) => {
                const o = audio.createOscillator(), g = audio.createGain();
                o.type = 'sine'; o.frequency.value = f;
                g.gain.setValueAtTime(0.0001, t0 + s);
                g.gain.exponentialRampToValueAtTime(0.5, t0 + s + 0.02);
                g.gain.exponentialRampToValueAtTime(0.0001, t0 + s + d);
                o.connect(g); g.connect(audio.destination); o.start(t0 + s); o.stop(t0 + s + d + 0.05);
            });
        } catch (e) { }
        try { if (navigator.vibrate) navigator.vibrate([200, 100, 200]); } catch (e) { }
    }

    // ---- Datei teilen / speichern
    async function shareFile(name, mime, text) {
        const blob = new Blob([text], { type: mime });
        try {
            const file = new File([blob], name, { type: mime });
            if (navigator.canShare && navigator.canShare({ files: [file] })) {
                await navigator.share({ files: [file], title: name });
                return 'shared';
            }
        } catch (e) { if (e && e.name === 'AbortError') return 'aborted'; }
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = name; document.body.appendChild(a); a.click();
        setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 2000);
        return 'downloaded';
    }
    async function shareText(text) {
        try { if (navigator.share) { await navigator.share({ text }); return 'shared'; } }
        catch (e) { if (e && e.name === 'AbortError') return 'aborted'; }
        try { await navigator.clipboard.writeText(text); return 'copied'; } catch (e) { return 'failed'; }
    }
    // ---- Jahresrückblick: Zahlen hochzählen und Übersicht als Bild teilen
    function innerWidthPx() { return window.innerWidth || 390; }
    function countUp(sel) {
        const root = document.querySelector(sel);
        if (!root) return;
        root.querySelectorAll('[data-count]').forEach(el => {
            const target = parseFloat(el.dataset.count) || 0, dec = parseInt(el.dataset.dec || '0', 10), suf = el.dataset.suffix || '';
            const fmt = v => v.toLocaleString('de-DE', { minimumFractionDigits: dec, maximumFractionDigits: dec }) + suf;
            if (target <= 0) { el.textContent = fmt(target); return; }
            const delay = el.dataset.delay != null ? parseInt(el.dataset.delay, 10) : 250;
            const t0 = performance.now() + delay, dur = el.dataset.dur != null ? parseInt(el.dataset.dur, 10) : Math.min(1600, 700 + target * 2);
            el.textContent = fmt(0);
            const step = now => {
                const p = Math.min(1, Math.max(0, (now - t0) / dur));
                const e = 1 - Math.pow(1 - p, 3);
                el.textContent = fmt(dec ? target * e : Math.round(target * e));
                if (p < 1 && el.isConnected) requestAnimationFrame(step);
            };
            requestAnimationFrame(step);
        });
    }
    function loadImg(src) {
        return new Promise(res => { if (!src) return res(null); const i = new Image(); i.onload = () => res(i); i.onerror = () => res(null); i.src = src; });
    }
    async function shareReviewImage(d) {
        try {
            const W = 1080, H = 1920, c = document.createElement('canvas');
            c.width = W; c.height = H;
            const g = c.getContext('2d');
            const bg = g.createLinearGradient(0, 0, W, H);
            bg.addColorStop(0, '#0d2147'); bg.addColorStop(.5, '#081329'); bg.addColorStop(1, '#050b18');
            g.fillStyle = bg; g.fillRect(0, 0, W, H);
            g.globalAlpha = .2; g.fillStyle = '#2f7cff';
            g.beginPath(); g.arc(W * .9, H * .12, 360, 0, Math.PI * 2); g.fill();
            g.beginPath(); g.arc(W * .05, H * .9, 300, 0, Math.PI * 2); g.fill();
            g.globalAlpha = 1;
            const font = (w, s) => `${w} ${s}px -apple-system, "SF Pro Display", "Segoe UI", Roboto, sans-serif`;
            g.fillStyle = 'rgba(255,255,255,.85)'; g.font = font(800, 40); g.textAlign = 'left';
            g.fillText('RÜCKBLICK ' + d.year, 90, 190);
            // Avatar + Name
            const av = await loadImg(d.avatar);
            const cx = 90 + 80, cy = 330;
            g.save(); g.beginPath(); g.arc(cx, cy, 80, 0, Math.PI * 2); g.closePath();
            g.fillStyle = 'rgba(255,255,255,.25)'; g.fill(); g.clip();
            if (av) { const s = Math.max(160 / av.width, 160 / av.height); g.drawImage(av, cx - av.width * s / 2, cy - av.height * s / 2, av.width * s, av.height * s); }
            else { g.fillStyle = '#fff'; g.font = font(800, 80); g.textAlign = 'center'; g.fillText((d.name || 'I').charAt(0).toUpperCase(), cx, cy + 28); }
            g.restore();
            g.textAlign = 'left'; g.fillStyle = '#fff'; g.font = font(800, 64);
            g.fillText(d.name || 'Mein Jahr', 300, 350);
            g.font = font(800, 92);
            g.fillText('Deine Übersicht', 90, 560);
            g.fillText('für ' + d.year, 90, 665);
            // Kacheln
            const rows = d.rows || [];
            let y = 760; const gap = 30, cw = (W - 180 - gap) / 2, ch = 190;
            rows.forEach((r, i) => {
                const wide = i === rows.length - 1 && rows.length % 2 === 1;
                const col = wide ? 0 : i % 2, x = 90 + col * (cw + gap), w = wide ? W - 180 : cw;
                if (!wide && col === 0 && i > 0) y += ch + gap;
                if (wide && i > 0) y += ch + gap;
                g.fillStyle = 'rgba(255,255,255,.16)';
                const rr = 36; g.beginPath(); g.moveTo(x + rr, y); g.arcTo(x + w, y, x + w, y + ch, rr); g.arcTo(x + w, y + ch, x, y + ch, rr); g.arcTo(x, y + ch, x, y, rr); g.arcTo(x, y, x + w, y, rr); g.fill();
                g.fillStyle = '#fff'; g.font = font(800, 76); g.fillText(r[1], x + 40, y + 100);
                g.fillStyle = 'rgba(255,255,255,.8)'; g.font = font(600, 36); g.fillText(r[0], x + 40, y + 155);
            });
            g.fillStyle = 'rgba(255,255,255,.7)'; g.font = font(600, 34); g.textAlign = 'center';
            g.fillText('Gym-App · ' + d.year, W / 2, H - 90);
            const blob = await new Promise(res => c.toBlob(res, 'image/png'));
            if (!blob) return 'failed';
            const name = 'rueckblick-' + d.year + '.png';
            const file = new File([blob], name, { type: 'image/png' });
            try {
                if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file] }); return 'shared'; }
            } catch (e) { if (e && e.name === 'AbortError') return 'aborted'; }
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click();
            setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 2000);
            return 'downloaded';
        } catch (e) { return 'failed'; }
    }
    async function copyText(text) {
        try { await navigator.clipboard.writeText(text); return true; } catch (e) { return false; }
    }

    // ---- Fotos: auswählen, verkleinern, in IndexedDB ablegen
    function pickPhoto(dotnet) {
        const input = document.createElement('input');
        input.type = 'file'; input.accept = 'image/*';
        input.onchange = () => {
            const f = input.files && input.files[0];
            if (!f) return;
            const img = new Image();
            const url = URL.createObjectURL(f);
            img.onload = async () => {
                const max = 1280, s = Math.min(1, max / Math.max(img.width, img.height));
                const c = document.createElement('canvas');
                c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
                c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
                const data = c.toDataURL('image/jpeg', 0.82);
                URL.revokeObjectURL(url);
                const id = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
                await idbSet('photo:' + id, data);
                dotnet.invokeMethodAsync('OnPhoto', id);
            };
            img.onerror = () => dotnet.invokeMethodAsync('OnPhoto', '');
            img.src = url;
        };
        input.click();
    }
    async function getPhoto(id) { return await idbGet('photo:' + id); }
    function openImage(data) {
        const w = window.open();
        if (w) w.document.write('<body style="margin:0;background:#000"><img src="' + data + '" style="width:100%"></body>');
    }

    // ---- Sonstiges
    let dotnetRef = null;
    function register(ref) { dotnetRef = ref; initGestures(); initTabbar(); initLive(); initPress(); initSlide(); setTimeout(heal, 300); setTimeout(heal, 1500); if (updatePending) notifyUpdate(); }

    // ---- iOS-Fehler bei Home-Bildschirm-Apps (beide kosten genau die Höhe der Statusleiste):
    // 1. Kaltstart: mit height:100% bekommt die App zu wenig Höhe, darunter zeichnet WebKit nichts.
    //    Abhilfe: html/body/.app auf 100vh (CSS, html[data-standalone]).
    // 2. Nach dem ersten Öffnen der Tastatur schrumpft das Fenster und bleibt klein.
    //    Abhilfe: die volle App-Fläche kurz aus- und einblenden, dann misst WebKit neu.
    // Bleibt das Fenster danach trotzdem kurz, wird die App auf das sichtbare Fenster begrenzt
    // (html[data-vshort]), damit die Leiste nie abgeschnitten wird.
    const root = document.documentElement;
    const standalone = (() => { try { return navigator.standalone === true || matchMedia('(display-mode: standalone)').matches; } catch (_) { return false; } })();
    if (standalone) root.setAttribute('data-standalone', '1');
    let maxH = 0;
    const screenH = () => innerHeight > innerWidth ? Math.max(screen.width, screen.height) : Math.min(screen.width, screen.height);
    const typing = () => { const a = document.activeElement; return !!a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT' || a.isContentEditable); };
    const keyboardUp = () => typing() || (window.visualViewport && visualViewport.height < innerHeight - 80);
    function shortBy() {
        if (!standalone || innerHeight <= innerWidth) return 0;
        const d = Math.round(Math.max(screenH(), maxH) - innerHeight);
        return d >= 4 && d <= 90 ? d : 0;
    }
    function heal() {
        if (!standalone || keyboardUp()) return;
        maxH = Math.max(maxH, innerHeight);
        if (shortBy() > 0) {
            const app = document.querySelector('.app');
            if (app) {
                const page = document.getElementById('page'); const y = page ? page.scrollTop : 0;
                app.style.display = 'none'; void app.offsetHeight; app.style.display = '';
                if (page) page.scrollTop = y;
            }
        }
        maxH = Math.max(maxH, innerHeight);
        const d = shortBy();
        if (d > 0) root.setAttribute('data-vshort', '1'); else root.removeAttribute('data-vshort');
    }
    function fixViewport() { heal(); return shortBy(); }
    function viewportInfo() {
        return `Bildschirm ${screenH()} · Fenster ${innerHeight} · 100vh ${Math.round(document.getElementById('vh-probe')?.offsetHeight || 0)}`
            + (standalone ? ' · Home-Bildschirm' : ' · Browser') + (root.hasAttribute('data-vshort') ? ' · gekürzt' : '');
    }
    let healTimer = 0;
    const healSoon = (ms) => { clearTimeout(healTimer); healTimer = setTimeout(heal, ms); };
    addEventListener('resize', () => healSoon(120));
    addEventListener('orientationchange', () => healSoon(350));
    addEventListener('pageshow', () => healSoon(60));
    addEventListener('load', () => { healSoon(50); setTimeout(heal, 700); setTimeout(heal, 2000); });
    document.addEventListener('focusout', () => healSoon(160));
    document.addEventListener('visibilitychange', () => { if (!document.hidden) healSoon(120); });

    // ---- Nach dem App-Wechsel: iOS verwirft manchmal Grafik-Ebenen, dann bleiben Flächen schwarz.
    //      Beim Zurückkommen kurz in Hintergrundfarbe abdecken und alles neu zeichnen lassen.
    let hiddenAt = 0;
    function repaintAll() {
        const app = document.querySelector('.app');
        if (!app) return;
        let cov = document.getElementById('resume-cover');
        if (!cov) { cov = document.createElement('div'); cov.id = 'resume-cover'; document.body.appendChild(cov); }
        cov.className = 'on';
        const page = document.getElementById('page'); const y = page ? page.scrollTop : 0;
        requestAnimationFrame(() => {
            app.style.display = 'none'; void app.offsetHeight; app.style.display = '';
            if (page) page.scrollTop = y;
            document.querySelectorAll('.tabbar, .mini-live, .restbar').forEach(el => { el.style.transform = 'translateZ(0)'; void el.offsetHeight; el.style.transform = ''; });
            setTimeout(() => { cov.className = 'off'; }, 140);
        });
    }
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) { hiddenAt = Date.now(); return; }
        if (hiddenAt && Date.now() - hiddenAt > 700) repaintAll();
    });
    addEventListener('pageshow', e => { if (e.persisted) repaintAll(); });
    if (window.visualViewport) visualViewport.addEventListener('resize', () => healSoon(160));

    // ---- Gesten wie bei iOS: vom linken Rand zurückwischen, Sheets nach unten ziehen
    let gesturesReady = false;
    // ---- Tab-Leiste wie iOS: Tippen = Linse springt rüber; halten oder auf dem aktiven Tab ziehen
    //      = Linse hebt ab und folgt dem Finger, Loslassen wählt den Tab darunter
    // ---- Vibration wie bei einer App: iOS (ab 18) vibriert beim Umschalten eines Schalters
    //      <input type=checkbox switch>. Muss in einer Nutzeraktion (Tippen) passieren.
    function haptic() {
        try {
            if (navigator.vibrate && !/iPhone|iPad|iPod/.test(navigator.userAgent)) { navigator.vibrate(12); return; }
            const label = document.createElement('label');
            label.ariaHidden = 'true';
            label.style.display = 'none';
            const input = document.createElement('input');
            input.type = 'checkbox';
            input.setAttribute('switch', '');
            label.appendChild(input);
            document.head.appendChild(label);
            label.click();
            document.head.removeChild(label);
        } catch { }
    }

    // ---- Knöpfe geben beim Antippen nach und federn zurück (überall gleich). Über die Web-Animations-API und die
    //      Eigenschaft „scale“, damit nichts mit transform/transition der Elemente oder Blazor kollidiert.
    function initPress() {
        if (initPress.done || !Element.prototype.animate) return;
        initPress.done = true;
        const calm = matchMedia('(prefers-reduced-motion: reduce)');
        const SPRING = 'cubic-bezier(.3,1.7,.5,1)';
        let p = null;
        const amount = el => {
            if (el.classList.contains('check')) return .82;
            return Math.min(.975, Math.max(.86, 1 - 8 / (el.offsetWidth || 1)));   // rund 8 px schmaler, egal wie groß
        };
        const push = () => { if (p && !p.anim) p.anim = p.el.animate([{ scale: '1' }, { scale: String(p.s) }], { duration: 130, easing: 'ease-out', fill: 'forwards' }); };
        const release = tapped => {
            if (!p) return;
            const { el, s, anim, timer } = p; p = null; clearTimeout(timer);
            if (anim) {
                const now = getComputedStyle(el).scale; anim.cancel();
                const from = parseFloat(now) || 1;
                // sehr kurz gedrückt: erst noch ganz eindrücken, dann zurückfedern
                if (tapped && from > s + .01) el.animate([{ scale: String(from), easing: 'ease-out' }, { scale: String(s), offset: .28, easing: SPRING }, { scale: '1' }], { duration: 330 });
                else el.animate([{ scale: String(from) }, { scale: '1' }], { duration: 280, easing: SPRING });
            } else if (tapped) el.animate([{ scale: '1', easing: 'ease-out' }, { scale: String(s), offset: .3, easing: SPRING }, { scale: '1' }], { duration: 340 });
        };
        document.addEventListener('pointerdown', e => {
            release(false);
            if (calm.matches || !e.isPrimary || e.button > 0 || !e.target.closest) return;
            const el = e.target.closest('button, a.btn, label.btn');
            if (!el || el.disabled || el.closest('.tabbar, .story, .swipe-del') || el.offsetHeight > 320) return;
            // .press-in: nur der Inhalt wird kleiner, die Tippfläche bleibt (sonst rutscht der Rand unter dem Finger weg)
            p = { el: el.querySelector(':scope > .press-in') || el, s: amount(el), x: e.clientX, y: e.clientY, anim: null, timer: 0 };
            p.timer = setTimeout(push, 55);   // kurz warten: könnte ein Scrollen werden
        }, true);
        document.addEventListener('pointermove', e => { if (p && (Math.abs(e.clientX - p.x) > 10 || Math.abs(e.clientY - p.y) > 10)) release(false); }, { capture: true, passive: true });
        document.addEventListener('pointerup', () => release(true), true);
        document.addEventListener('pointercancel', () => release(false), true);
    }

    // ---- Fenster (Menüs, Dialoge): gedrückt halten und über die Knöpfe wischen – der unter dem Finger leuchtet,
    //      Loslassen wählt ihn, woanders loslassen wählt nichts. In scrollbaren Fenstern erst nach kurzem Halten.
    function initSlide() {
        if (initSlide.done) return;
        initSlide.done = true;
        let st = null;
        const buttonAt = (box, el) => { const b = el && el.closest ? el.closest('button') : null; return b && box.contains(b) && !b.disabled ? b : null; };
        const heat = b => {
            if (st.hot === b) return;
            if (st.hot) delete st.hot.dataset.hot;
            st.hot = b; if (b) b.dataset.hot = '';
        };
        const drop = () => { if (!st) return; clearTimeout(st.timer); heat(null); st = null; };
        const cool = b => setTimeout(() => { delete b.dataset.hot; }, 280);   // beim Schließen noch sichtbar
        document.addEventListener('touchstart', e => {
            drop();
            if (e.touches.length !== 1 || !e.target.closest) return;
            const box = e.target.closest('.sheet-panel, .dialog');
            if (!box || box.closest('.closing') || e.target.closest('input, textarea, select, label, .seg, .chips, .chart, .pk')) return;
            const t = e.touches[0];
            if (box.classList.contains('sheet-panel') && t.clientY - box.getBoundingClientRect().top < 38) return;   // Griff: Fenster wegziehen
            let scrolls = false;
            for (let n = e.target; n && n !== box.parentElement; n = n.parentElement) if (n.scrollHeight > n.clientHeight + 2 && /auto|scroll/.test(getComputedStyle(n).overflowY)) scrolls = true;
            const first = buttonAt(box, e.target);
            st = { box, x0: t.clientX, y0: t.clientY, on: !scrolls, moved: false, hot: null, first, timer: 0 };
            if (st.on) heat(first);
            else st.timer = setTimeout(() => { if (st) { st.on = true; heat(st.first); } }, 220);
        }, { capture: true, passive: true });
        document.addEventListener('touchmove', e => {
            if (!st) return;
            const t = e.touches[0], far = Math.abs(t.clientX - st.x0) > 10 || Math.abs(t.clientY - st.y0) > 10;
            if (!st.on) { if (far) drop(); return; }                          // normales Scrollen
            if (e.cancelable) e.preventDefault();
            if (far) st.moved = true;
            if (st.moved) heat(buttonAt(st.box, document.elementFromPoint(t.clientX, t.clientY)));
        }, { capture: true, passive: false });
        document.addEventListener('touchend', e => {
            if (!st) return;
            clearTimeout(st.timer);
            if (!st.moved) { heat(st.first); if (st.hot) cool(st.hot); st = null; return; }   // normales Tippen: der Klick kommt vom Browser
            if (e.cancelable) e.preventDefault();
            const b = st.hot; st = null;
            if (b) { cool(b); b.click(); }
        }, { capture: true, passive: false });
        document.addEventListener('touchcancel', drop, true);
    }

    // ---- Training: Satz abhaken vibriert, Feld antippen markiert den Inhalt (Tippen ersetzt die Zahl),
    //      Satz nach links wischen = Löschen, Kopfzeile zeigt beim Scrollen die Dauer
    function initLive() {
        if (initLive.done) return;
        initLive.done = true;
        document.addEventListener('click', e => {
            const t = e.target.closest ? e.target.closest('.check, .tabbar .tab, .pk-main, .swipe-del') : null;
            if (t) haptic();
        }, true);
        document.addEventListener('focusin', e => {
            const el = e.target;
            if (!(el instanceof HTMLInputElement) || !el.classList.contains('cell')) return;
            const sel = () => { try { el.setSelectionRange(0, el.value.length); } catch { el.select(); } };
            sel(); setTimeout(sel, 0); setTimeout(sel, 60);
        });
        // erster Antipper legt bei iOS sonst den Cursor ans Ende und hebt die Markierung auf
        document.addEventListener('mouseup', e => {
            const el = e.target;
            if (el instanceof HTMLInputElement && el.classList.contains('cell') && el._selOnce !== true) { e.preventDefault(); el._selOnce = true; }
        }, true);
        document.addEventListener('focusout', e => { if (e.target instanceof HTMLInputElement) e.target._selOnce = false; });

        // Satz nach links wischen = Löschen. Gleiche Technik wie beim Herunterziehen des Trainings: 1:1 am Finger,
        // nur transform auf einer eigenen Ebene, höchstens ein Schreibvorgang pro Bild.
        let sw = null, raf = 0, suppress = false;
        const DEL = 92, CURVE = 'cubic-bezier(.25,1,.4,1)';
        const parts = row => ({ row, set: row.querySelector('.set-r'), lbl: row.querySelector('.sd-lbl') });
        const paint = (q, x) => {
            const r = -x;                                            // sichtbare rote Breite
            q.set.style.transform = `translate3d(${x}px,0,0)`;
            // Beschriftung bleibt mittig in der roten Fläche und wächst mit, so ist sie nie abgeschnitten
            const k = Math.max(.4, Math.min(1, r / DEL));
            q.lbl.style.transform = `translate3d(${(DEL - r) / 2}px,0,0) scale(${k})`;
            q.lbl.style.opacity = Math.max(0, Math.min(1, (r - 14) / 40));
        };
        const flushRow = () => { if (raf) { cancelAnimationFrame(raf); raf = 0; } if (sw && sw.active) paint(sw, sw.x); };
        const glide = (q, x, ms) => {
            q.set.style.transition = `transform ${ms}ms ${CURVE}`;
            q.lbl.style.transition = `transform ${ms}ms ${CURVE}, opacity ${ms}ms ${CURVE}`;
            paint(q, x);
        };
        const closeRow = row => {
            const q = parts(row); row.classList.remove('open', 'armed'); glide(q, 0, 340);
            clearTimeout(row._t);
            row._t = setTimeout(() => {
                row.classList.remove('sliding');
                [q.set, q.lbl].forEach(el => { el.style.transition = ''; el.style.transform = ''; el.style.opacity = ''; });
            }, 360);
        };
        const closeOpen = except => document.querySelectorAll('.swipe.open').forEach(x => { if (x !== except) closeRow(x); });
        const rowDown = (target, x, y) => {
            const row = target.closest ? target.closest('.swipe') : null;
            closeOpen(row);
            if (!row || target.closest('.swipe-del') || row.classList.contains('gone')) return;
            sw = Object.assign(parts(row), { x0: x, y0: y, base: row.classList.contains('open') ? -DEL : 0, x: 0, active: false, hist: [] });
        };
        const rowMove = (x, y, e) => {
            if (!sw) return;
            if (!sw.active) {
                const dx = x - sw.x0, dy = y - sw.y0;
                if (Math.abs(dy) > 8 && Math.abs(dy) >= Math.abs(dx)) { sw = null; return; }
                if (Math.abs(dx) < 8) return;
                if (dx > 0 && !sw.base) { sw = null; return; }       // nach rechts gibt es nichts zu öffnen
                sw.active = true; sw.x0 = x; sw.w = sw.row.offsetWidth;   // ab hier zählen, damit nichts springt
                clearTimeout(sw.row._t);
                sw.row.classList.add('sliding');
                sw.set.style.transition = 'none'; sw.lbl.style.transition = 'none';
            }
            if (e.cancelable) e.preventDefault();
            sw.x = Math.max(-sw.w, Math.min(0, sw.base + x - sw.x0));
            sw.hist.push([e.timeStamp, x]); if (sw.hist.length > 16) sw.hist.shift();
            sw.row.classList.toggle('armed', -sw.x > sw.w * 0.55);
            if (!raf) raf = requestAnimationFrame(() => { raf = 0; if (sw && sw.active) paint(sw, sw.x); });
        };
        const rowUp = (tEnd, cancelled) => {
            if (!sw) return;
            flushRow();
            const s = sw; sw = null;
            if (!s.active) {
                if (s.base && !cancelled) { closeRow(s.row); suppress = true; setTimeout(() => { suppress = false; }, 350); }   // Tippen schließt
                return;
            }
            suppress = true; setTimeout(() => { suppress = false; }, 350);
            const h = s.hist.filter(q => tEnd - q[0] <= 100);
            const v = h.length < 2 ? 0 : (h[h.length - 1][1] - h[0][1]) / Math.max(1, tEnd - h[0][0]);   // px/ms, negativ = nach links
            const r = -s.x;
            // Löschen nur, wenn wirklich weit gezogen wurde; Schwung allein öffnet nur den Knopf
            if (!cancelled && r > s.w * 0.55 && v < 0.25) {
                haptic();
                const row = s.row, ms = Math.round(Math.min(260, Math.max(140, (s.w - r) / Math.max(1, -v))));
                row.classList.add('gone'); glide(s, -s.w, ms);
                row.style.height = row.offsetHeight + 'px'; void row.offsetHeight;
                row.style.transition = `height .24s ${CURVE} ${ms - 40}ms, margin .24s ${CURVE} ${ms - 40}ms, opacity .2s ease ${ms}ms`;
                row.style.height = '0px'; row.style.marginTop = '0px'; row.style.opacity = '0';
                setTimeout(() => { const b = row.querySelector('.swipe-del'); if (b) b.click(); }, ms + 215);
            } else if (!cancelled && r - v * 200 > DEL * 0.55) {
                s.row.classList.add('open'); s.row.classList.remove('armed'); glide(s, -DEL, 340);
            } else closeRow(s.row);
        };
        document.addEventListener('touchstart', e => { if (e.touches.length > 1) { rowUp(e.timeStamp, true); return; } const t = e.touches[0]; rowDown(e.target, t.clientX, t.clientY); }, { capture: true, passive: true });
        document.addEventListener('touchmove', e => { const t = e.touches[0]; if (t) rowMove(t.clientX, t.clientY, e); }, { capture: true, passive: false });
        document.addEventListener('touchend', e => rowUp(e.timeStamp, false), true);
        document.addEventListener('touchcancel', e => rowUp(e.timeStamp, true), true);
        // Maus am PC
        document.addEventListener('pointerdown', e => { if (e.pointerType === 'mouse' && e.button === 0) rowDown(e.target, e.clientX, e.clientY); }, true);
        document.addEventListener('pointermove', e => { if (e.pointerType === 'mouse') rowMove(e.clientX, e.clientY, e); }, true);
        document.addEventListener('pointerup', e => { if (e.pointerType === 'mouse') rowUp(e.timeStamp, false); }, true);
        document.addEventListener('click', e => {
            if (suppress && e.target.closest && e.target.closest('.swipe') && !e.target.closest('.swipe-del')) { e.stopPropagation(); e.preventDefault(); }
        }, true);

        // Kopfzeile: nach dem Hochscrollen der Kennzahlen steht oben die Dauer (wie Hevy)
        document.addEventListener('scroll', e => {
            const host = e.target;
            if (!(host instanceof HTMLElement)) return;
            const head = host.querySelector && host.querySelector(':scope .live-head');
            if (head) head.classList.toggle('scrolled', host.scrollTop > 64);
        }, true);
    }
    // Eigenes Übungsbild: quadratisch mittig zuschneiden und als JPEG verkleinern
    function resizeImage(dataUrl, size) {
        return new Promise(resolve => {
            const img = new Image();
            img.onload = () => {
                try {
                    const c = document.createElement('canvas'); c.width = c.height = size;
                    const g = c.getContext('2d');
                    const s = Math.min(img.naturalWidth, img.naturalHeight);
                    g.fillStyle = '#fff'; g.fillRect(0, 0, size, size);
                    g.drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, size, size);
                    resolve(c.toDataURL('image/jpeg', 0.82));
                } catch { resolve(''); }
            };
            img.onerror = () => resolve('');
            img.src = dataUrl;
        });
    }
    function initTabbar() {
        if (initTabbar.done) return;
        initTabbar.done = true;
        let st = null, suppressClick = false;
        const PAD = 5, LIFT_MS = 260;
        const tabsOf = bar => Array.from(bar.querySelectorAll('.tab'));
        const cur = bar => parseInt(bar.style.getPropertyValue('--ti')) || 0;
        const geo = bar => { const r = bar.getBoundingClientRect(), n = tabsOf(bar).length || 3; return { r, n, slot: (r.width - 2 * PAD) / n }; };
        const slotAt = (bar, x) => { const g = geo(bar); return Math.max(0, Math.min(g.n - 1, Math.floor((x - g.r.left - PAD) / g.slot))); };
        const place = (bar, x) => {
            const g = geo(bar), ti = cur(bar);
            let cx = x - g.r.left;
            const lo = PAD + g.slot / 2, hi = g.r.width - PAD - g.slot / 2;
            cx = Math.max(lo - 8, Math.min(hi + 8, cx));               // am Rand leicht über das Ende hinaus
            bar.style.setProperty('--dx', (cx - (PAD + g.slot * ti + g.slot / 2)).toFixed(1) + 'px');
            const under = Math.max(0, Math.min(g.n - 1, Math.round((cx - lo) / g.slot)));
            bar.dataset.under = under;
            tabsOf(bar).forEach((t, i) => t.classList.toggle('under', i === under));
        };
        const lift = () => {
            if (!st || st.lifted) return;
            st.lifted = true;
            st.bar.classList.remove('hop', 'landing');
            st.bar.classList.add('lifted');
            place(st.bar, st.x);
        };
        const finish = (cancel) => {
            const s = st; st = null;
            if (!s) return;
            clearTimeout(s.timer);
            if (!s.lifted) return;                                       // normaler Tipp: click übernimmt
            suppressClick = true; setTimeout(() => { suppressClick = false; }, 450);
            const bar = s.bar, from = cur(bar);
            const target = cancel ? from : parseInt(bar.dataset.under ?? from);
            bar.classList.remove('lifted');
            bar.classList.add('landing');
            tabsOf(bar).forEach(t => t.classList.remove('under'));
            bar.style.setProperty('--ti', target);                       // sofort Zielplatz, Rest federt
            bar.style.setProperty('--dx', '0px');
            clearTimeout(bar._landT); bar._landT = setTimeout(() => bar.classList.remove('landing'), 600);
            if (target !== from) haptic();
            if (target !== from && dotnetRef) dotnetRef.invokeMethodAsync('TabDrop', target).catch(() => { });
        };
        document.addEventListener('pointerdown', e => {
            const bar = e.target.closest ? e.target.closest('.tabbar') : null;
            if (!bar || (e.pointerType === 'mouse' && e.button !== 0)) return;
            const idx = slotAt(bar, e.clientX);
            st = { bar, id: e.pointerId, x0: e.clientX, y0: e.clientY, x: e.clientX, lifted: false, onSel: idx === cur(bar) };
            st.timer = setTimeout(lift, LIFT_MS);
        }, true);
        document.addEventListener('pointermove', e => {
            if (!st || e.pointerId !== st.id) return;
            st.x = e.clientX;
            if (!st.lifted) {
                const dx = Math.abs(e.clientX - st.x0), dy = Math.abs(e.clientY - st.y0);
                if (st.onSel && dx > 7) { clearTimeout(st.timer); lift(); }
                else if (dx > 16 || dy > 16) { clearTimeout(st.timer); st = null; }
                return;
            }
            place(st.bar, e.clientX);
            if (e.cancelable) e.preventDefault();
        }, { capture: true, passive: false });
        document.addEventListener('pointerup', e => { if (st && e.pointerId === st.id) finish(false); }, true);
        document.addEventListener('pointercancel', e => { if (st && e.pointerId === st.id) finish(true); }, true);
        document.addEventListener('contextmenu', e => { if (e.target.closest && e.target.closest('.tabbar')) e.preventDefault(); }, true);
        document.addEventListener('click', e => {
            const bar = e.target.closest ? e.target.closest('.tabbar') : null;
            if (!bar) return;
            if (suppressClick) { suppressClick = false; e.stopPropagation(); e.preventDefault(); return; }
            const tab = e.target.closest('.tab');
            const i = tab ? tabsOf(bar).indexOf(tab) : -1;
            if (i >= 0 && i !== cur(bar)) {
                bar.classList.remove('hop'); void bar.offsetWidth; bar.classList.add('hop');
                clearTimeout(bar._hopT); bar._hopT = setTimeout(() => bar.classList.remove('hop'), 620);
            }
        }, true);
    }
    function initGestures() {
        if (gesturesReady) return; gesturesReady = true;
        const EDGE = 28, EASE = 'cubic-bezier(.2,.8,.2,1)';
        let sw = null, sh = null, pd = null, pr = null, refreshing = false;
        const clear = el => { if (!el) return; el.style.transition = ''; el.style.transform = ''; el.style.filter = ''; el.style.boxShadow = ''; el.style.willChange = ''; };
        // Ziehen: höchstens einmal pro Bild zeichnen (flüssig, kein Doppel-Setzen pro Frame)
        let rafId = 0, rafFn = null;
        const frame = fn => { rafFn = fn; if (!rafId) rafId = requestAnimationFrame(() => { rafId = 0; const f = rafFn; rafFn = null; if (f) f(); }); };
        const flush = () => { if (rafId) { cancelAnimationFrame(rafId); rafId = 0; } const f = rafFn; rafFn = null; if (f) f(); };
        // iOS-Gummiband beim Runterziehen: folgt mit Widerstand (wie UIScrollView)
        const rubber = (x, dim) => (1 - 1 / (x * 0.55 / dim + 1)) * dim;
        const PTR_ARM = 64, PTR_HOLD = 70;

        document.addEventListener('touchstart', e => {
            if (e.touches.length !== 1) return;
            const t = e.touches[0];
            if (e.target.closest && e.target.closest('.story')) return;   // Rückblick hat eigene Gesten
            // Sheet am oberen Rand greifen
            const panel = e.target.closest && e.target.closest('.sheet-panel');
            if (panel) {
                const r = panel.getBoundingClientRect();
                if (t.clientY - r.top < 38) sh = { panel, y0: t.clientY, y: t.clientY, hist: [[e.timeStamp, t.clientY]], on: false };
                return;
            }
            const app = document.querySelector('.app');
            // Laufendes Workout nach unten ziehen = minimieren (am Kopf immer, im Inhalt nur ganz oben)
            const cur = document.getElementById('page');
            // Startseite ganz oben nach unten ziehen = aktualisieren
            const ptr = cur && cur.querySelector('.ptr');
            if (ptr && !refreshing && cur.scrollTop <= 0 && !document.querySelector('.ov-backdrop')) {
                pr = { x0: t.clientX, y0: t.clientY, phase: 'wait', cur, ptr, page: ptr.closest('.page'), d: 0 };
                return;
            }
            const head = cur && cur.querySelector('.live-head');
            if (head && t.clientX > EDGE && !document.querySelector('.ov-backdrop')) {
                const fromHead = head.contains(e.target);
                if (fromHead || cur.scrollTop <= 0) { pd = { x0: t.clientX, y0: t.clientY, y: t.clientY, hist: [], phase: 'wait', cur, fromHead }; return; }
            }
            if (!app || app.dataset.back !== '1' || t.clientX > EDGE) return;
            sw = { x0: t.clientX, y0: t.clientY, x: t.clientX, hist: [], phase: 'wait' };
        }, { passive: true });

        document.addEventListener('touchmove', e => {
            const t = e.touches[0];
            if (sh) {
                const dy = t.clientY - sh.y0;
                if (!sh.on && dy > 6) sh.on = true;
                if (!sh.on) return;
                e.preventDefault();
                sh.y = t.clientY; sh.hist.push([e.timeStamp, t.clientY]); if (sh.hist.length > 16) sh.hist.shift();
                sh.panel.style.transition = 'none';
                sh.panel.style.transform = `translateY(${Math.max(0, dy)}px)`;
                return;
            }
            if (pr) {
                const dy = t.clientY - pr.y0, dx = t.clientX - pr.x0;
                if (pr.phase === 'wait') {
                    if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) { pr = null; return; }
                    if (dy < -4 || pr.cur.scrollTop > 0) { pr = null; return; }
                    if (dy > 2 && Math.abs(dy) >= Math.abs(dx)) e.preventDefault();   // iOS-eigenes Nachgeben gar nicht erst starten
                    if (dy <= 4) return;
                    pr.phase = 'drag'; pr.off = dy; pr.h = window.innerHeight;
                    pr.page.style.transition = 'none'; pr.page.style.willChange = 'transform';
                }
                e.preventDefault();
                const d = rubber(Math.max(0, dy - pr.off), pr.h);
                pr.d = d;
                const s = pr;
                frame(() => {
                    s.page.style.transform = `translate3d(0,${d.toFixed(1)}px,0)`;
                    s.ptr.style.setProperty('--p', Math.min(1, d / PTR_ARM).toFixed(3));
                    s.ptr.style.setProperty('--r', (d * 3).toFixed(0) + 'deg');
                });
                if (d >= PTR_ARM && !pr.armed) { pr.armed = true; haptic(); } else if (d < PTR_ARM - 8) pr.armed = false;
                return;
            }
            if (pd) {
                const dy = t.clientY - pd.y0, dx = t.clientX - pd.x0;
                if (pd.phase === 'wait') {
                    if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) { pd = null; return; }
                    if (dy < -6) { pd = null; return; }               // nach oben = ganz normal scrollen
                    if (!pd.fromHead && pd.cur.scrollTop > 0) { pd = null; return; }
                    if (dy > 2 && Math.abs(dy) >= Math.abs(dx)) e.preventDefault();   // iOS-Gummiband nicht starten – sonst läuft die Seite schneller als der Finger
                    if (dy <= 6) return;
                    document.documentElement.classList.add('pulling');
                    let ok = false; try { ok = dotnetRef.invokeMethod('PullBegin'); } catch (_) { }
                    if (!ok) { document.documentElement.classList.remove('pulling'); pd = null; return; }
                    pd.phase = 'drag'; pd.h = window.innerHeight; pd.off = dy; pd.d = 0;
                    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
                    pd.cur.style.transition = 'none'; pd.cur.style.willChange = 'transform';
                    pd.cur.style.boxShadow = '0 -10px 40px rgba(0,0,0,.45)';
                    pd.dim = document.getElementById('pull-dim');
                    pd.rb = document.querySelector('.dock > .restbar');
                    if (pd.dim) { pd.dim.style.transition = 'none'; pd.dim.style.opacity = '1'; }
                    if (pd.rb) { pd.rb.style.transition = 'none'; pd.rb.style.willChange = 'transform'; pd.rb.style.animation = 'none'; }   // Einblend-Animation nicht erneut abspielen
                }
                e.preventDefault();
                pd.y = t.clientY; pd.hist.push([e.timeStamp, t.clientY]); if (pd.hist.length > 16) pd.hist.shift();
                // Die ersten Pixel sanft aufholen, danach exakt unter dem Finger (1:1)
                const raw = Math.max(0, dy - pd.off);
                const d = raw + pd.off * Math.min(1, raw / 40);
                pd.d = d;
                const s = pd;
                frame(() => {
                    s.cur.style.transform = `translate3d(0,${d.toFixed(1)}px,0)`;
                    if (s.dim) s.dim.style.opacity = Math.max(0, 1 - d / (s.h * 0.85)).toFixed(3);
                    if (s.rb) s.rb.style.transform = `translate3d(0,${d.toFixed(1)}px,0)`;
                });
                return;
            }
            if (!sw) return;
            const dx = t.clientX - sw.x0, dy = t.clientY - sw.y0;
            if (sw.phase === 'wait') {
                if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) { sw = null; return; }
                if (!(dx > 8 && dx > Math.abs(dy))) return;
                let ok = false; try { ok = dotnetRef.invokeMethod('SwipeBegin'); } catch (_) { }
                if (!ok) { sw = null; return; }
                sw.phase = 'drag'; sw.w = window.innerWidth; sw.cur = document.getElementById('page');
            }
            e.preventDefault();
            sw.x = t.clientX; sw.hist.push([e.timeStamp, t.clientX]); if (sw.hist.length > 16) sw.hist.shift();
            const d = Math.max(0, dx), p = Math.min(1, d / sw.w);
            if (sw.cur) { sw.cur.style.transition = 'none'; sw.cur.style.transform = `translateX(${d}px)`; sw.cur.style.boxShadow = '-12px 0 32px rgba(0,0,0,.38)'; }
            const pk = document.getElementById('page-peek');
            if (pk) { pk.style.transition = 'none'; pk.style.transform = `translateX(${-28 + 28 * p}%)`; pk.style.filter = `brightness(${0.72 + 0.28 * p})`; }
        }, { passive: false });

        // Tempo beim Loslassen (px/ms): nur die letzten 100 ms bis zum Abheben zählen. Steht der Finger,
        // kommen keine Bewegungen mehr – dann ist das Tempo 0 und nicht das von vor der Pause.
        const speed = (h, tEnd) => {
            const w = h.filter(x => tEnd - x[0] <= 100);
            if (w.length < 2) return 0;
            return (w[w.length - 1][1] - w[0][1]) / Math.max(1, tEnd - w[0][0]);
        };
        // Wie bei Apple („Designing Fluid Interfaces“): Wo käme die Seite mit diesem Schwung zum Stehen?
        // iOS rechnet beim Scrollen mit ≈ 499 ms · Tempo; hier bewusst weniger, damit es echten Schwung braucht.
        const PULL_LINE = 0.62;    // erst unterhalb von 62 % der Höhe minimiert es ohne Schwung
        const PULL_COAST = 350;    // Auslaufweg in ms · Tempo (kleiner = mehr Schwung nötig)
        const project = v => v * PULL_COAST;

        const end = e => {
            const tEnd = e.timeStamp, cancelled = e.type === 'touchcancel';
            if (sh) {
                const s = sh; sh = null;
                if (!s.on) return;
                const dy = s.y - s.y0, v = speed(s.hist, tEnd);
                if (dy > 110 || (v > 0.55 && dy > 30)) {
                    const bd = s.panel.closest('.ov-backdrop');
                    s.panel.style.transition = `transform .24s ${EASE}`;
                    s.panel.style.transform = 'translateY(100%)';
                    if (bd) bd.click();
                } else {
                    s.panel.style.transition = `transform .3s cubic-bezier(.3,1.3,.5,1)`;
                    s.panel.style.transform = 'translateY(0)';
                    setTimeout(() => clear(s.panel), 320);
                }
                return;
            }
            if (pr) {
                const s = pr; pr = null;
                if (s.phase !== 'drag') return;
                flush();
                const msg = s.page.querySelector('.ptr-msg');
                const back = () => {
                    if (msg) msg.classList.remove('show');
                    s.page.style.transition = 'transform .42s cubic-bezier(.25,1,.4,1)'; s.page.style.transform = 'translate3d(0,0,0)';
                    s.ptr.classList.remove('spin'); s.ptr.style.transition = 'opacity .25s'; s.ptr.style.setProperty('--p', '0');
                    setTimeout(() => { s.page.style.transition = ''; s.page.style.transform = ''; s.page.style.willChange = ''; s.ptr.style.transition = ''; refreshing = false; }, 440);
                };
                if (s.d < PTR_ARM) { refreshing = true; back(); return; }
                refreshing = true;
                s.page.style.transition = 'transform .32s cubic-bezier(.25,1,.4,1)'; s.page.style.transform = `translate3d(0,${PTR_HOLD}px,0)`;
                s.ptr.style.setProperty('--p', '1'); s.ptr.classList.add('spin');
                const t0 = performance.now();
                const done = () => setTimeout(back, Math.max(650, 1100 - (performance.now() - t0)));   // letzte Meldung kurz stehen lassen
                try { dotnetRef.invokeMethodAsync('PullRefresh').then(done, done); } catch (_) { done(); }
                return;
            }
            if (pd) {
                const s = pd; pd = null;
                if (s.phase !== 'drag') return;
                flush();
                const v = speed(s.hist, tEnd), d = s.d;   // v in px/ms, positiv = nach unten
                // Minimieren nur, wenn die Seite (mit Schwung weitergedacht) unter der Linie landet:
                // stehen geblieben → erst weit unten, mit kräftigem Schwung schon nach kurzem Weg.
                const commit = !cancelled && d > 24 && d + project(v) > s.h * PULL_LINE;
                const cur = s.cur, dim = s.dim, rb = s.rb;
                const reset = () => {
                    if (dim) { dim.style.transition = ''; dim.style.opacity = ''; }
                    if (rb) clear(rb);
                    document.documentElement.classList.remove('pulling');
                };
                if (commit) {
                    // mit dem Schwung des Fingers weiter nach unten fahren
                    const ms = Math.round(Math.min(380, Math.max(200, (s.h - d) / Math.max(1.6, v * 1.15))));
                    const tr = `transform ${ms}ms cubic-bezier(.25,.9,.3,1)`;
                    cur.style.transition = tr; cur.style.transform = `translate3d(0,${s.h}px,0)`;
                    if (rb) { rb.style.transition = tr; rb.style.transform = `translate3d(0,${s.h}px,0)`; }
                    if (dim) { dim.style.transition = `opacity ${ms}ms ease-out`; dim.style.opacity = '0'; }
                    haptic();
                    setTimeout(() => { clear(document.getElementById('page-peek')); try { dotnetRef.invokeMethod('SwipeCommit'); } catch (_) { } reset(); }, ms + 20);
                } else {
                    const ms = Math.round(360 + Math.min(140, d * 0.35));   // langer Weg zurück = etwas ruhiger
                    const tr = `transform ${ms}ms cubic-bezier(.25,1,.4,1)`;
                    cur.style.transition = tr; cur.style.transform = 'translate3d(0,0,0)';
                    if (rb) { rb.style.transition = tr; rb.style.transform = 'translate3d(0,0,0)'; }
                    if (dim) { dim.style.transition = `opacity ${ms}ms ease-out`; dim.style.opacity = '1'; }
                    setTimeout(() => { clear(cur); try { dotnetRef.invokeMethod('SwipeCancel'); } catch (_) { } reset(); }, ms + 20);
                }
                return;
            }
            if (!sw) return;
            const s = sw; sw = null;
            if (s.phase !== 'drag') return;
            const dx = s.x - s.x0, v = speed(s.hist, tEnd);
            let commit = dx > s.w * 0.33 || (v > 0.45 && dx > 30);
            if (commit) { try { commit = dotnetRef.invokeMethod('SwipeCheck'); } catch (_) { commit = false; } }
            const cur = s.cur, pk = document.getElementById('page-peek');
            const tr = `transform .3s ${EASE}, filter .3s ${EASE}`;
            if (cur) { cur.style.transition = tr; cur.style.transform = commit ? 'translateX(100%)' : 'translateX(0)'; }
            if (pk) { pk.style.transition = tr; pk.style.transform = commit ? 'translateX(0)' : 'translateX(-28%)'; pk.style.filter = commit ? 'brightness(1)' : 'brightness(.72)'; }
            setTimeout(() => {
                if (commit) { clear(document.getElementById('page-peek')); try { dotnetRef.invokeMethod('SwipeCommit'); } catch (_) { } }
                else { clear(cur); try { dotnetRef.invokeMethod('SwipeCancel'); } catch (_) { } }
            }, 310);
        };
        document.addEventListener('touchend', end);
        document.addEventListener('touchcancel', end);
    }

    // ---- Gleitende Auswahl im Umschalter
    function segPill(el, first) {
        if (!el) return;
        const pill = el.querySelector(':scope > .seg-pill'), on = el.querySelector(':scope > button.on');
        if (!pill) return;
        if (!on) { pill.style.opacity = '0'; return; }
        const instant = first || !pill.dataset.ready;
        if (instant) pill.style.transition = 'none';
        pill.style.opacity = '1';
        pill.style.width = on.offsetWidth + 'px';
        pill.style.transform = `translateX(${on.offsetLeft}px)`;
        if (instant) { void pill.offsetWidth; pill.style.transition = ''; pill.dataset.ready = '1'; }
    }
    // Diagramme: antippen oder waagrecht darüberwischen wählt Balken/Punkt (senkrecht scrollt weiter)
    function chartScrub(el, ref, padL, plotW, vbW, count, mode, xs) {
        if (!el) return;
        el._cs = { ref, padL, plotW, vbW, count, mode, xs: xs || null };
        if (el._csOn) return;
        el._csOn = true;
        let active = false, last = -1;
        const index = (clientX) => {
            const c = el._cs, r = el.getBoundingClientRect();
            if (!r.width) return -1;
            const x = (clientX - r.left) * c.vbW / r.width;
            if (c.mode === 'line' && c.xs) {
                let best = 0, bd = Infinity;
                for (let i = 0; i < c.xs.length; i++) { const d = Math.abs(c.xs[i] - x); if (d < bd) { bd = d; best = i; } }
                return best;
            }
            const i = Math.floor((x - c.padL) / (c.plotW / c.count));
            return Math.max(0, Math.min(c.count - 1, i));
        };
        const pick = (clientX) => {
            const i = index(clientX);
            if (i < 0 || i === last) return;
            last = i;
            try { el._cs.ref.invokeMethod('Pick', i); } catch { el._cs.ref.invokeMethodAsync('Pick', i); }
        };
        el.addEventListener('pointerdown', e => { active = true; last = -1; pick(e.clientX); });
        el.addEventListener('pointermove', e => { if (active) pick(e.clientX); });
        const end = () => { active = false; };
        el.addEventListener('pointerup', end);
        el.addEventListener('pointercancel', end);
        el.addEventListener('pointerleave', end);
    }
    function scrollTopSmooth(id) { const el = document.getElementById(id); if (el) el.scrollTo({ top: 0, behavior: 'smooth' }); }
    function isStandalone() { return !!(window.navigator.standalone || window.matchMedia('(display-mode: standalone)').matches); }
    function isIos() { return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); }
    function scrollTop(id) { const el = document.getElementById(id); if (el) el.scrollTop = 0; }
    function scrollBottom(id) { const el = document.getElementById(id); if (el) setTimeout(() => el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' }), 50); }
    function getScroll(id) { const el = document.getElementById(id); return el ? el.scrollTop : 0; }
    function setScroll(id, y) { const el = document.getElementById(id); if (el) el.scrollTop = y; }
    function setTheme(t) {
        document.documentElement.setAttribute('data-theme', t);
        const m = document.querySelector('meta[name=theme-color]');
        if (m) m.setAttribute('content', t === 'light' ? '#f3f4f6' : '#111214');
    }
    function focus(id) { const el = document.getElementById(id); if (el) { el.focus(); if (el.select) el.select(); } }
    function blurActive() { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); }
    // ---- Updates: neue Version erkennen, sobald Internet da ist
    let updatePending = false, swReg = null;
    function notifyUpdate() {
        if (!navigator.serviceWorker.controller) return;   // allererste Installation: nichts melden
        updatePending = true;
        if (dotnetRef) dotnetRef.invokeMethodAsync('OnUpdateReady').catch(() => { });
    }
    function checkUpdate() { if (swReg && navigator.onLine !== false) swReg.update().catch(() => { }); }
    function watchUpdates(reg) {
        if (!reg) return;
        swReg = reg;
        if (reg.waiting) notifyUpdate();
        reg.addEventListener('updatefound', () => {
            const nw = reg.installing;
            if (!nw) return;
            nw.addEventListener('statechange', () => { if (nw.state === 'installed') notifyUpdate(); });
        });
        checkUpdate();
        document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkUpdate(); });
        window.addEventListener('online', checkUpdate);
        setInterval(checkUpdate, 20 * 60 * 1000);
    }
    /// Merkt sich die zuletzt gestartete Version und gibt die vorige zurück ("" beim ersten Start).
    function swapVersion(v) {
        let old = '';
        try { old = localStorage.getItem('gym-version') || ''; localStorage.setItem('gym-version', v); } catch { }
        return old;
    }
    function applyUpdate() {
        navigator.serviceWorker.getRegistration().then(reg => {
            const w = reg && reg.waiting;
            if (!w) { location.reload(); return; }
            let done = false;
            const go = () => { if (!done) { done = true; location.reload(); } };
            navigator.serviceWorker.addEventListener('controllerchange', go);
            w.postMessage('skipWaiting');
            setTimeout(go, 1500);
        });
    }
    // ---- Online-Backup: Dateien im eigenen (privaten) GitHub-Repository lesen und schreiben
    const GH = 'https://api.github.com';
    const ghHeaders = (token, accept) => ({ 'Authorization': 'Bearer ' + token, 'Accept': accept || 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' });
    const ghUrl = (repo, path) => `${GH}/repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}`;
    function b64utf8(str) {
        const bytes = new TextEncoder().encode(str);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        return btoa(bin);
    }
    async function ghMsg(r) { try { const j = await r.json(); return j.message || ''; } catch (_) { return ''; } }
    async function ghSha(repo, token, path) {
        const r = await fetch(ghUrl(repo, path), { headers: ghHeaders(token, 'application/vnd.github.object+json'), cache: 'no-store' });
        if (r.status === 404) return null;
        if (!r.ok) { const e = new Error(await ghMsg(r) || ('HTTP ' + r.status)); e.status = r.status; throw e; }
        const j = await r.json();
        return j.sha || null;
    }
    /** Stand einer Datei im Repo (sha; leer, wenn es sie nicht gibt). */
    async function ghStat(repo, token, path) {
        try { const sha = await ghSha(repo, token, path); return JSON.stringify({ ok: true, sha: sha || '' }); }
        catch (e) { return JSON.stringify({ ok: false, status: e && e.status || 0, error: String(e && e.message || e) }); }
    }
    /** Statuszeile unter dem Ladekreis der Startseite. */
    function ptrStatus(text, kind) {
        const el = document.querySelector('#page .ptr-msg');
        if (!el) return;
        el.textContent = text;
        el.className = 'ptr-msg show' + (kind ? ' ' + kind : '');
        void el.offsetWidth; el.classList.add('pop');
    }
    /** Repo prüfen: gibt es das, ist es privat? */
    async function ghCheck(repo, token) {
        try {
            const r = await fetch(`${GH}/repos/${repo}`, { headers: ghHeaders(token), cache: 'no-store' });
            if (!r.ok) return JSON.stringify({ ok: false, status: r.status, error: await ghMsg(r) });
            const j = await r.json();
            return JSON.stringify({ ok: true, private: !!j.private, name: j.full_name || repo });
        } catch (e) { return JSON.stringify({ ok: false, status: 0, error: String(e && e.message || e) }); }
    }
    /** Datei anlegen oder ersetzen. Fehlt der Stand (sha) oder ist er veraltet, wird er geholt und einmal neu versucht. */
    async function ghPut(repo, token, path, text, message, sha) {
        try {
            let s = sha || null;
            const content = b64utf8(text);
            for (let attempt = 0; attempt < 2; attempt++) {
                const body = { message, content };
                if (s) body.sha = s;
                const r = await fetch(ghUrl(repo, path), { method: 'PUT', headers: { ...ghHeaders(token), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
                if (r.ok) { const j = await r.json(); return JSON.stringify({ ok: true, sha: (j.content && j.content.sha) || '' }); }
                if ((r.status === 409 || r.status === 422) && attempt === 0) { s = await ghSha(repo, token, path); continue; }
                return JSON.stringify({ ok: false, status: r.status, error: await ghMsg(r) });
            }
            return JSON.stringify({ ok: false, status: 409, error: 'Konflikt' });
        } catch (e) { return JSON.stringify({ ok: false, status: e && e.status || 0, error: String(e && e.message || e) }); }
    }
    /** Datei als Text lesen. */
    async function ghGet(repo, token, path) {
        try {
            const r = await fetch(ghUrl(repo, path), { headers: ghHeaders(token, 'application/vnd.github.raw+json'), cache: 'no-store' });
            if (!r.ok) return JSON.stringify({ ok: false, status: r.status, error: await ghMsg(r) });
            return JSON.stringify({ ok: true, text: await r.text() });
        } catch (e) { return JSON.stringify({ ok: false, status: 0, error: String(e && e.message || e) }); }
    }
    // Kleine Einstellungen (Online-Backup, Freunde) doppelt halten: localStorage + IndexedDB ("ls:"-Schlüssel).
    // iOS hat einmal den localStorage geleert, die Datenbank aber behalten – so geht nichts mehr verloren.
    function rawPut(key, value) {
        return db().then(d => new Promise(res => {
            const tx = d.transaction(STORE, 'readwrite');
            if (value == null || value === '') tx.objectStore(STORE).delete(key); else tx.objectStore(STORE).put(value, key);
            tx.oncomplete = () => res(true); tx.onerror = () => res(false);
        })).catch(() => false);
    }
    async function rawGet(key) {
        try {
            const d = await db();
            return await new Promise(res => {
                const r = d.transaction(STORE, 'readonly').objectStore(STORE).get(key);
                r.onsuccess = () => res(r.result == null ? '' : String(r.result)); r.onerror = () => res('');
            });
        } catch (_) { return ''; }
    }
    const lsGet = k => { try { return localStorage.getItem(k) || ''; } catch (_) { return ''; } };
    const lsSet = (k, v) => {
        try { if (v == null || v === '') localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (_) { }
        rawPut('ls:' + k, v);
    };
    /// Beim Start: fehlt ein Wert im localStorage, aber die Datenbank hat ihn → zurückholen; sonst Datenbank auffrischen.
    async function lsRestore(keys) {
        const restored = [];
        for (const k of keys) {
            const ls = lsGet(k), ib = await rawGet('ls:' + k);
            if (!ls && ib) { try { localStorage.setItem(k, ib); restored.push(k); } catch (_) { } }
            else if (ls && ls !== ib) await rawPut('ls:' + k, ls);
        }
        return restored.join(',');
    }

    return { innerWidth: innerWidthPx, countUp, shareReviewImage, ghCheck, ghPut, ghGet, ghStat, ptrStatus, lsGet, lsSet, lsRestore, idbGet, idbSet, idbDel, loadBoth, persist, storageInfo, setWake, beep, shareFile, shareText, copyText, pickPhoto, getPhoto, openImage,
        register, isStandalone, isIos, fixViewport, viewportInfo, segPill, chartScrub, scrollTopSmooth, scrollTop, scrollBottom, getScroll, setScroll, setTheme, focus, blurActive, watchUpdates, applyUpdate, swapVersion, checkUpdate, haptic, resizeImage };
})();
