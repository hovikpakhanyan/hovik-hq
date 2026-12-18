(function (root) {
  var TITLES = { agents: 'Agents', chat: 'Chat', listings: 'Listings', tasks: 'Tasks', markets: 'Markets', hot: 'Hot Prospects' };
  var TABS = { agents: 'Agents', chat: 'Chat', tasks: 'Tasks', listings: 'Listings', pipeline: 'Pipeline', markets: 'Markets', hot: 'Hot Prospects' };
  var homes = new Map();
  var wins = new Map();
  var zTop = 1;
  var owner = '';
  var writing = true;

  function node(key) {
    if (key === 'agents') return document.querySelector('.agents');
    if (key === 'chat') return document.querySelector('.chat');
    return document.getElementById(key + '-panel');
  }
  function host() { return document.getElementById('workspace'); }
  function phone() { return window.innerWidth <= 1000; }
  function keyName() { return owner ? 'hq.windows.v1.' + owner : ''; }
  function read() {
    if (!keyName()) return {};
    try { return JSON.parse(localStorage.getItem(keyName()) || '{}') || {}; }
    catch (e) { return {}; }
  }
  function write() {
    if (!writing || !keyName()) return;
    var layout = read();
    wins.forEach(function (win, name) {
      layout[name] = { x: win.x, y: win.y, w: win.w, h: win.h, min: win.min, max: win.max };
    });
    localStorage.setItem(keyName(), JSON.stringify(layout));
  }
  function box() {
    var el = host();
    var r = el.getBoundingClientRect();
    return { w: r.width, h: r.height, left: r.left, top: r.top };
  }
  function clamp(win) {
    var b = box();
    var minW = Math.min(300, Math.max(160, b.w - 16));
    var minH = Math.min(220, Math.max(140, b.h - 72));
    win.w = Math.max(minW, Math.min(win.w || minW, Math.max(minW, b.w - 8)));
    win.h = Math.max(minH, Math.min(win.h || minH, Math.max(minH, b.h - 8)));
    win.x = Math.max(0, Math.min(win.x || 0, Math.max(0, b.w - win.w)));
    win.y = Math.max(0, Math.min(win.y || 0, Math.max(0, b.h - win.h)));
  }
  function place(win) {
    var el = win.el;
    el.hidden = !!win.min;
    el.style.zIndex = String(20 + win.z);
    el.classList.toggle('is-max', !win.min && (phone() || win.max));
    if (!win.min && !phone() && !win.max) {
      el.style.left = win.x + 'px';
      el.style.top = win.y + 'px';
      el.style.width = win.w + 'px';
      el.style.height = win.h + 'px';
    } else {
      el.style.left = '';
      el.style.top = '';
      el.style.width = '';
      el.style.height = '';
    }
    var maxBtn = el.querySelector('[data-act="max"]');
    if (maxBtn) maxBtn.setAttribute('aria-pressed', win.max || phone() ? 'true' : 'false');
  }
  function dock() {
    var items = document.getElementById('win-dock-items');
    if (!items) return;
    var current = front();
    var stage = document.querySelector('.stage');
    stage.classList.toggle('windows-open', wins.size > 0);
    stage.classList.toggle('window-visible', !!current);
    items.querySelectorAll('[data-tab]').forEach(function (btn) {
      btn.setAttribute('aria-pressed', current && current.tab === btn.dataset.tab ? 'true' : 'false');
    });
  }
  function focusTab(name) {
    var tab = document.querySelector('#win-dock [data-tab="' + name + '"]');
    if (tab) tab.focus();
  }
  function minimize(win) {
    win.min = true;
    place(win);
    dock();
    write();
    focusTab(win.tab);
  }
  function focus(name) {
    var win = wins.get(name);
    if (!win) return;
    wins.forEach(function (other) {
      if (other !== win && !other.min) { other.min = true; place(other); }
    });
    win.min = false;
    win.z = ++zTop;
    place(win);
    dock();
    write();
    var title = win.el.querySelector('.hq-win-title');
    if (title) title.focus();
  }
  function frame(name) {
    var el = document.createElement('section');
    el.className = 'hq-win';
    el.dataset.module = name;
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', TITLES[name] || name);
    el.innerHTML = '<header class="hq-win-bar">' +
      '<button type="button" class="hq-win-title">' + (TITLES[name] || name) + '</button>' +
      '<button type="button" data-act="min" aria-label="Minimize ' + (TITLES[name] || name) + '">–</button>' +
      '<button type="button" data-act="max" aria-label="Maximize ' + (TITLES[name] || name) + '">□</button>' +
      '<button type="button" data-act="close" aria-label="Close ' + (TITLES[name] || name) + '">×</button>' +
      '</header><div class="hq-win-body"></div>' +
      '<button type="button" class="hq-win-resize" aria-label="Resize ' + (TITLES[name] || name) + '"></button>';
    return el;
  }
  function open(name, tab) {
    tab = TABS[tab] ? tab : name;
    if (!TITLES[name] || !node(name)) return null;
    var existing = wins.get(name);
    if (existing) { existing.tab = tab; focus(name); return existing; }
    var content = node(name);
    if (!homes.has(content)) homes.set(content, { parent: content.parentNode, next: content.nextSibling });
    var el = frame(name);
    el.querySelector('.hq-win-body').appendChild(content);
    content.classList.add('in-window');
    host().appendChild(el);
    var saved = read()[name] || {};
    var b = box();
    var width = Math.min(840, Math.max(300, b.w - 40));
    var win = {
      key: name, tab: tab, el: el, content: content,
      x: Number.isFinite(saved.x) ? saved.x : Math.max(0, Math.round((b.w - width) / 2)),
      y: Number.isFinite(saved.y) ? saved.y : 12,
      w: Number.isFinite(saved.w) ? saved.w : width,
      h: Number.isFinite(saved.h) ? saved.h : Math.max(220, b.h - 32),
      min: false,
      max: phone() ? true : !!saved.max,
      z: ++zTop
    };
    clamp(win);
    wins.set(name, win);
    wire(win);
    focus(name);
    return win;
  }
  function close(name) {
    var win = wins.get(name);
    if (!win) return;
    var home = homes.get(win.content);
    win.content.classList.remove('in-window');
    if (home && home.parent) {
      if (home.next && home.next.parentNode === home.parent) home.parent.insertBefore(win.content, home.next);
      else home.parent.appendChild(win.content);
    }
    var hadFocus = win.el.contains(document.activeElement);
    win.el.remove();
    wins.delete(name);
    dock();
    write();
    if (hadFocus) focusTab(win.tab);
  }
  function front() {
    var best = null;
    wins.forEach(function (win) { if (!win.min && (!best || win.z > best.z)) best = win; });
    return best;
  }
  function wire(win) {
    var bar = win.el.querySelector('.hq-win-bar');
    bar.addEventListener('pointerdown', function (e) {
      if (e.button !== undefined && e.button !== 0) return;
      win.z = ++zTop;
      place(win);
      if (e.target.closest('button') && !e.target.classList.contains('hq-win-title')) return;
      if (phone() || win.max) return;
      var b = box();
      var drag = { x: e.clientX - b.left - win.x, y: e.clientY - b.top - win.y };
      bar.setPointerCapture(e.pointerId);
      function move(ev) {
        if (ev.pointerId !== e.pointerId) return;
        win.x = ev.clientX - b.left - drag.x;
        win.y = ev.clientY - b.top - drag.y;
        clamp(win);
        place(win);
      }
      function up(ev) {
        if (ev.pointerId !== e.pointerId) return;
        bar.removeEventListener('pointermove', move);
        bar.removeEventListener('pointerup', up);
        write();
      }
      bar.addEventListener('pointermove', move);
      bar.addEventListener('pointerup', up);
    });
    win.el.querySelector('[data-act="min"]').addEventListener('click', function () { minimize(win); });
    win.el.querySelector('[data-act="max"]').addEventListener('click', function () {
      if (phone()) { win.min = false; focus(win.key); return; }
      win.max = !win.max;
      win.min = false;
      place(win);
      write();
    });
    win.el.querySelector('[data-act="close"]').addEventListener('click', function () { close(win.key); });
    var handle = win.el.querySelector('.hq-win-resize');
    handle.addEventListener('pointerdown', function (e) {
      if (phone() || win.max) return;
      e.preventDefault();
      e.stopPropagation();
      var b = box();
      var start = { x: e.clientX, y: e.clientY, w: win.w, h: win.h };
      handle.setPointerCapture(e.pointerId);
      function move(ev) {
        win.w = start.w + (ev.clientX - start.x);
        win.h = start.h + (ev.clientY - start.y);
        clamp(win);
        place(win);
      }
      function up(ev) {
        if (ev.pointerId !== e.pointerId) return;
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
        write();
      }
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
    });
  }
  function bind(userId) {
    var next = String(userId || '');
    if (next === owner && wins.size) return;
    writing = false;
    Array.from(wins.keys()).forEach(close);
    writing = true;
    owner = next;
    dock();
  }
  function reset() {
    if (keyName()) localStorage.removeItem(keyName());
    writing = false;
    Array.from(wins.keys()).forEach(close);
    writing = true;
  }
  function bootLaunchers() {
    var items = document.getElementById('win-dock-items');
    Object.keys(TABS).forEach(function (name) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'win-chip';
      btn.textContent = TABS[name];
      btn.dataset.tab = name;
      btn.addEventListener('click', function () {
        var current = front();
        if (current && current.tab === name) { minimize(current); return; }
        if (name === 'pipeline' || name === 'listings') root.openBook(name);
        else open(name);
      });
      items.appendChild(btn);
    });
    dock();
    var resetBtn = document.getElementById('win-reset');
    if (resetBtn) resetBtn.addEventListener('click', reset);
    window.addEventListener('resize', function () {
      wins.forEach(function (win) { clamp(win); place(win); });
    });
  }
  root.HQWindows = {
    open: open,
    close: close,
    closeFront: function () { var win = front(); if (win) close(win.key); },
    bind: bind,
    reset: reset,
    front: function () { var win = front(); return win ? win.key : ''; },
    z: function (name) { var win = wins.get(name); return win ? win.z : 0; },
    ownerKey: keyName
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootLaunchers);
  else bootLaunchers();
})(typeof globalThis !== 'undefined' ? globalThis : this);
