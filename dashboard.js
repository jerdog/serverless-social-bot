// Serves the feedback dashboard: a self-contained HTML page (no external assets)
// that lists the bot's generated posts and replies and lets you upvote/downvote
// each one. Votes are persisted via /api/vote and can be used to tune the model.
//
// The page is one template literal, so its inline script can't use template
// literals (or unescaped backslashes) of its own.

export function renderDashboard() {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>serverless-social-bot · dashboard</title>
<style>
  /* Sizes are in rem so browser and OS text-size settings apply. --control is the
     border of anything interactive and needs 3:1 against its background; --line is
     decorative and doesn't. */
  :root {
    color-scheme: light dark;
    --bg:#f6f7f9; --panel:#fff; --line:#dfe3ea; --control:#7b8595; --fg:#161a20; --muted:#525c6b;
    --chip:#eaeef4; --accent:#1d4fc4; --fill:#1d4fc4;
    --up:#0b6b38; --up-bg:#dcf5e6; --down:#b3211f; --down-bg:#fde7e6; --info:#0b5aa8; --info-bg:#e1effd;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg:#0f1115; --panel:#171a21; --line:#2b313d; --control:#717c8f; --fg:#e6e8ee; --muted:#a7b0be;
      --chip:#222734; --accent:#8bb6ff;
      --up:#5be39a; --up-bg:#12351f; --down:#ff8f8f; --down-bg:#431a1c; --info:#82bdff; --info-bg:#12304f;
    }
  }
  * { box-sizing:border-box; }
  html { scroll-padding-top:4.5rem; }
  @media (prefers-reduced-motion: no-preference) { html { scroll-behavior:smooth; } }
  body { margin:0; background:var(--bg); color:var(--fg); overflow-wrap:break-word;
    font:1rem/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; }
  a { color:var(--accent); }
  h1, h2, h3, p, dl, dd, ol, ul, blockquote { margin:0; padding:0; }
  h1 { font-size:1.25rem; }
  h2 { font-size:1.125rem; }
  h3 { font-size:1rem; }
  [hidden] { display:none !important; }
  :focus-visible { outline:3px solid var(--accent); outline-offset:2px; }
  /* Visually hidden, but still read out. */
  .vh { position:absolute; width:1px; height:1px; margin:-1px; overflow:hidden;
    clip-path:inset(50%); white-space:nowrap; }
  .skip { position:absolute; left:1rem; top:-10rem; z-index:3; padding:.6rem 1rem;
    background:var(--panel); border-radius:.5rem; }
  .skip:focus { top:.5rem; }
  .wrap { max-width:84rem; margin:0 auto; padding-inline:clamp(1rem,3vw,1.75rem); }
  .row { display:flex; flex-wrap:wrap; align-items:center; gap:.5rem .75rem; }
  .push { margin-left:auto; }
  .sub { color:var(--muted); font-size:.875rem; }

  .masthead { padding-block:1.25rem .75rem; }
  .sections { background:var(--bg); border-bottom:1px solid var(--line); }
  /* Pulled out by the links' own padding, so their text lines up with the page. */
  .sections ul { list-style:none; display:flex; flex-wrap:wrap; gap:.25rem; padding-block:.4rem;
    padding-inline:calc(clamp(1rem,3vw,1.75rem) - .75rem); }
  .sections a { display:block; padding:.5rem .75rem; border-radius:.5rem; color:var(--fg);
    text-decoration:none; font-weight:600; font-size:.9375rem; }
  .sections a:hover { background:var(--chip); text-decoration:underline; }
  /* Sticky only where it is one row: on a phone it would cover the content. */
  @media (min-width:48rem) { .sections { position:sticky; top:0; z-index:2; } }

  main { padding-block:1.5rem 3rem; display:grid; gap:1.5rem; }
  .columns { display:grid; gap:1.5rem; align-items:start; }
  .side { display:grid; gap:1.5rem; }
  main > *, .columns > *, .side > *, .panel > *, .post > *, .posts > * { min-width:0; }
  @media (min-width:64rem) { .columns { grid-template-columns:minmax(0,1fr) 25rem; } }
  .panel { background:var(--panel); border:1px solid var(--line); border-radius:.75rem;
    padding:clamp(1rem,2.5vw,1.25rem); display:grid; gap:1rem; }

  .stats { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,9.5rem),1fr)); gap:.75rem;
    margin-top:.75rem; }
  .stat { background:var(--panel); border:1px solid var(--line); border-radius:.75rem; padding:.85rem 1rem; }
  .stat dt { font-size:.875rem; color:var(--muted); }
  .stat .n { font-size:1.5rem; font-weight:650; line-height:1.3; }

  .pill { display:inline-block; font-size:.8125rem; font-weight:600; padding:.1rem .5rem;
    border-radius:.375rem; background:var(--chip); color:var(--fg); overflow-wrap:anywhere; }
  .pill.reply { background:var(--info-bg); color:var(--info); }

  .filters { display:flex; flex-wrap:wrap; gap:.75rem; align-items:end; }
  .field { display:grid; gap:.25rem; min-width:0; flex:1 1 8rem; }
  .field.wide { flex:3 1 14rem; }
  .field label { font-size:.875rem; font-weight:600; }
  input, select { width:100%; min-height:2.75rem; background:var(--bg); color:var(--fg);
    border:1px solid var(--control); border-radius:.5rem; padding:.5rem .65rem; font:inherit; }
  button { min-height:2.75rem; padding:.5rem 1rem; border-radius:.5rem; cursor:pointer;
    font:inherit; font-weight:600; background:var(--chip); color:var(--fg); border:1px solid var(--control); }
  button:hover { border-color:var(--fg); }
  button[aria-disabled=true] { cursor:progress; }
  button.danger { color:var(--down); border-color:currentColor; background:var(--panel); }
  button.danger.solid { background:#b3211f; color:#fff; }

  .posts { list-style:none; display:grid; }
  .posts > li { border-top:1px solid var(--line); }
  .post { padding-block:1.1rem; display:grid; gap:.6rem; }
  .posts > li:last-child .post { padding-bottom:0; }
  .quote { white-space:pre-wrap; font-size:1.0625rem; }
  .context { border-left:3px solid var(--control); padding-left:.75rem; color:var(--muted); white-space:pre-wrap; }
  .vote-btn[aria-pressed=true][data-vote="1"] { background:var(--up-bg); color:var(--up); border:2px solid currentColor; }
  .vote-btn[aria-pressed=true][data-vote="-1"] { background:var(--down-bg); color:var(--down); border:2px solid currentColor; }
  /* A tick as well as a color. Its alt text is empty: aria-pressed already says it. */
  .vote-btn[aria-pressed=true]::before { content:"✓ "; content:"✓ " / ""; }
  .empty { color:var(--muted); text-align:center; padding:1.75rem 0; }
  #more { justify-self:center; }

  table { width:100%; border-collapse:collapse; font-size:.9375rem; }
  th, td { text-align:left; padding:.55rem .25rem; border-bottom:1px solid var(--line); }
  thead th { color:var(--muted); font-size:.875rem; }
  tbody th { font-weight:500; overflow-wrap:anywhere; }
  .num { text-align:right; font-variant-numeric:tabular-nums; }

  dialog { background:var(--panel); color:var(--fg); border:1px solid var(--control); border-radius:.75rem;
    padding:1.5rem; width:min(28rem, calc(100vw - 2rem)); }
  dialog::backdrop { background:rgb(0 0 0 / .6); }
  dialog p { margin-block:.75rem 1.25rem; }
  #toast { position:fixed; bottom:1.25rem; left:50%; transform:translateX(-50%); z-index:4;
    width:max-content; max-width:calc(100vw - 2rem); display:flex; align-items:center; gap:.75rem;
    background:var(--panel); border:2px solid var(--control); border-radius:.6rem; padding:.6rem 1rem;
    opacity:0; pointer-events:none; }
  #toast.show { opacity:1; pointer-events:auto; }
</style>
</head>
<body>
<a class="skip" href="#content">Skip to content</a>
<header class="wrap masthead row">
  <h1>serverless-social-bot</h1>
  <span class="sub">Rate what the bot writes to build a labeled dataset for tuning.</span>
  <button type="button" id="refresh" class="push">Refresh</button>
</header>
<nav class="sections" aria-label="Sections"><ul class="wrap">
  <li><a href="#overview">Overview</a></li>
  <li><a href="#posts">Posts &amp; replies</a></li>
  <li><a href="#models">Votes by model</a></li>
  <li><a href="#data">Manage data</a></li>
</ul></nav>
<main class="wrap" id="content" tabindex="-1">
  <section id="overview">
    <h2>Overview</h2>
    <dl class="stats" id="stats"></dl>
  </section>
  <div class="columns">
    <section class="panel" id="posts">
      <div class="row">
        <h2>Posts &amp; replies</h2>
        <span class="sub push" id="count" role="status"></span>
      </div>
      <form class="filters" id="filters" role="search" aria-label="Posts and replies">
        <div class="field wide"><label for="f-text">Search text</label>
          <input id="f-text" type="search"></div>
        <div class="field"><label for="f-type">Kind</label>
          <select id="f-type">
            <option value="">All kinds</option>
            <option value="post">Posts</option>
            <option value="reply">Replies</option>
          </select></div>
        <div class="field"><label for="f-vote">Rating</label>
          <select id="f-vote">
            <option value="">Any rating</option>
            <option value="0">Unrated</option>
            <option value="1">👍 Upvoted</option>
            <option value="-1">👎 Downvoted</option>
          </select></div>
        <div class="field"><label for="f-model">Model</label>
          <select id="f-model"><option value="">All models</option></select></div>
        <button type="reset">Clear filters</button>
      </form>
      <p class="sub">Press an active vote again to clear it.</p>
      <p class="empty" id="message">Loading…</p>
      <ol class="posts" id="list" role="list"></ol>
      <button type="button" id="more" hidden>Show more</button>
    </section>
    <div class="side">
      <section class="panel" id="models">
        <h2>Votes by model</h2>
        <table>
          <caption class="vh">Votes on content from each model</caption>
          <thead><tr><th scope="col">Model</th><th scope="col" class="num">Items</th>
            <th scope="col" class="num">Up</th><th scope="col" class="num">Down</th></tr></thead>
          <tbody id="model-rows"></tbody>
        </table>
      </section>
      <section class="panel" id="data">
        <h2>Manage data</h2>
        <p class="sub">Deletes every recorded post, reply and vote from this dashboard. Nothing is removed
          from Bluesky or Mastodon.</p>
        <div><button type="button" class="danger" id="clear">Delete all records…</button></div>
      </section>
    </div>
  </div>
</main>
<dialog id="confirm" aria-labelledby="confirm-title" aria-describedby="confirm-text">
  <h2 id="confirm-title">Delete all records?</h2>
  <p id="confirm-text"></p>
  <form method="dialog" class="row">
    <button value="cancel" autofocus>Cancel</button>
    <button value="delete" class="danger solid">Delete all</button>
  </form>
</dialog>
<div id="toast"><span id="toast-ok" role="status"></span><span id="toast-error" role="alert"></span>
  <button type="button" id="toast-close" hidden>Dismiss</button></div>
<script>
(function () {
  var PAGE = 25;
  var items = [];
  var shown = PAGE;
  var $ = function (id) { return document.getElementById(id); };

  // Build an element. Text always goes in through textContent: posts and the
  // replies' context are written by strangers.
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // Two live regions: results wait for a pause in speech, failures interrupt. A
  // failure also stays up until dismissed, since it usually needs acting on.
  var toastTimer, failedControl;
  function hideToast() {
    $('toast').classList.remove('show');
    $('toast-ok').textContent = $('toast-error').textContent = '';
    $('toast-close').hidden = true;
  }
  function toast(msg, failed) {
    clearTimeout(toastTimer);
    $('toast').classList.add('show');
    $('toast-ok').textContent = failed ? '' : msg;
    $('toast-error').textContent = failed ? msg : '';
    $('toast-close').hidden = !failed;
    if (!failed) toastTimer = setTimeout(hideToast, 5000);
  }
  $('toast-close').onclick = function () {
    hideToast();
    if (failedControl) failedControl.focus();
  };

  function request(path, options) {
    return fetch(path, options).then(function (res) {
      if (!res.ok) throw new Error('The bot answered with an error (HTTP ' + res.status + ').');
      return res.json();
    }, function () {
      // An expired Cloudflare Access session redirects to another origin, which
      // fetch reports as a bare network error.
      throw new Error('Could not reach the bot. If you have been signed in a while, reload the page to sign in again.');
    });
  }

  function modelOf(item) { return item.model || 'unknown'; }

  // Back-compat: older records used a singular platform field.
  function platformsOf(item) { return item.platforms || (item.platform ? [item.platform] : []); }

  function matches(item) {
    var text = $('f-text').value.trim().toLowerCase();
    var type = $('f-type').value;
    var vote = $('f-vote').value;
    var model = $('f-model').value;
    return (!text || ((item.content || '') + ' ' + (item.context || '')).toLowerCase().indexOf(text) !== -1) &&
      (!type || item.type === type) &&
      (!vote || (item.vote || 0) === Number(vote)) &&
      (!model || modelOf(item) === model);
  }

  function tally(list) {
    var t = { total: list.length, up: 0, down: 0 };
    list.forEach(function (i) {
      if (i.vote === 1) t.up++;
      else if (i.vote === -1) t.down++;
    });
    return t;
  }

  function renderStats() {
    var t = tally(items);
    var rated = t.up + t.down;
    var replies = items.filter(function (i) { return i.type === 'reply'; }).length;
    $('stats').textContent = '';
    [
      ['Recorded', t.total, (t.total - replies) + ' posts, ' + replies + ' replies'],
      ['Waiting for a rating', t.total - rated, rated + ' rated so far'],
      ['Approval', rated ? Math.round(t.up / rated * 100) + '%' : '—', t.up + ' up, ' + t.down + ' down']
    ].forEach(function (s) {
      var box = el('div', 'stat');
      box.appendChild(el('dt', '', s[0]));
      box.appendChild(el('dd', 'n', String(s[1])));
      box.appendChild(el('dd', 'sub', s[2]));
      $('stats').appendChild(box);
    });
  }

  // Votes grouped by the model that produced each item: an at-a-glance A/B view.
  function renderModels() {
    var names = items.map(modelOf).filter(function (m, i, all) { return all.indexOf(m) === i; }).sort();
    $('model-rows').textContent = '';
    names.forEach(function (name) {
      var t = tally(items.filter(function (i) { return modelOf(i) === name; }));
      var row = el('tr');
      var head = el('th', '', name);
      head.scope = 'row';
      row.appendChild(head);
      [t.total, t.up, t.down].forEach(function (n) { row.appendChild(el('td', 'num', String(n))); });
      $('model-rows').appendChild(row);
    });
    $('models').hidden = names.length === 0;

    var select = $('f-model');
    var current = select.value;
    select.length = 1;
    names.forEach(function (name) { select.add(new Option(name, name)); });
    select.value = names.indexOf(current) === -1 ? '' : current;
  }

  function voteButton(item, value, label, about) {
    var btn = el('button', 'vote-btn', label);
    btn.type = 'button';
    btn.setAttribute('data-vote', value);
    btn.setAttribute('aria-pressed', String(item.vote === value));
    // Every card has the same buttons, so their names say which item they rate.
    btn.appendChild(el('span', 'vh', ' ' + about));
    btn.onclick = function () { castVote(item, value, btn); };
    return btn;
  }

  function renderCard(item, number) {
    var platforms = platformsOf(item);
    var kind = item.type === 'reply' ? 'Reply' : 'Post';
    var about = kind.toLowerCase() + ' ' + number;
    var card = el('article', 'post');

    var top = el('div', 'row');
    var title = el('h3', '', kind + (platforms.length ? ' on ' + platforms.map(function (p) {
      return p.charAt(0).toUpperCase() + p.slice(1);
    }).join(' and ') : ''));
    title.id = 'item-' + number;
    title.tabIndex = -1;
    card.setAttribute('aria-labelledby', title.id);
    top.appendChild(title);
    top.appendChild(el('span', 'pill ' + (item.type === 'reply' ? 'reply' : ''), modelOf(item)));
    var date = new Date(item.createdAt);
    if (item.createdAt && !isNaN(date)) {
      var time = el('time', 'sub push', date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }));
      time.dateTime = date.toISOString();
      top.appendChild(time);
    }
    card.appendChild(top);

    if (item.context) {
      var context = el('blockquote', 'context');
      context.appendChild(el('span', 'vh', 'In reply to: '));
      context.appendChild(document.createTextNode(item.context));
      card.appendChild(context);
    }
    card.appendChild(el('p', 'quote', item.content || ''));

    var votes = el('div', 'vote row');
    votes.setAttribute('role', 'group');
    votes.setAttribute('aria-label', 'Rate ' + about);
    votes.appendChild(voteButton(item, 1, '👍 Upvote', about));
    votes.appendChild(voteButton(item, -1, '👎 Downvote', about));
    card.appendChild(votes);

    var li = el('li');
    li.appendChild(card);
    return li;
  }

  function renderList() {
    var found = items.filter(matches);
    var visible = found.slice(0, shown);
    $('list').textContent = '';
    visible.forEach(function (item, i) { $('list').appendChild(renderCard(item, i + 1)); });
    $('more').hidden = found.length <= shown;
    $('count').textContent = found.length ? 'Showing ' + visible.length + ' of ' + found.length : '';
    $('message').hidden = found.length > 0;
    $('message').textContent = items.length
      ? 'Nothing matches these filters.'
      : 'No generated content yet. Run the bot to fill this list.';
  }

  // Updates the buttons in place. Rebuilding the list would drop keyboard focus,
  // and under the Unrated filter would whisk the item away before a misclick
  // could be undone.
  function castVote(item, value, btn) {
    if (item.saving) return;
    var next = item.vote === value ? 0 : value;
    item.saving = true;
    request('/api/vote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: item.type, platform: platformsOf(item)[0] || '', id: item.id, vote: next })
    }).then(function () {
      item.vote = next;
      Array.prototype.forEach.call(btn.parentNode.children, function (b) {
        b.setAttribute('aria-pressed', String(Number(b.getAttribute('data-vote')) === next));
      });
      renderStats();
      renderModels();
      toast(next === 0 ? 'Vote cleared' : next === 1 ? 'Upvote saved' : 'Downvote saved');
    }).catch(function (err) {
      failedControl = btn;
      toast('Vote not saved. ' + err.message, true);
    }).then(function () { item.saving = false; });
  }

  function load() {
    return request('/api/feedback').then(function (data) {
      items = Array.isArray(data.items) ? data.items : [];
      shown = PAGE;
      renderStats();
      renderModels();
      renderList();
    }).catch(function (err) {
      failedControl = $('refresh');
      // A failed refresh keeps whatever is already on screen.
      if (!items.length) $('message').textContent = 'Could not load posts and replies.';
      toast('Could not load posts and replies. ' + err.message, true);
      return false;
    });
  }

  // Typing re-filters after a pause, so the count isn't announced on every key.
  var typing;
  $('f-text').oninput = function () {
    clearTimeout(typing);
    typing = setTimeout(applyFilters, 300);
  };
  function applyFilters() {
    clearTimeout(typing);
    shown = PAGE;
    renderList();
  }
  // Selects only. The text field's change event fires as focus leaves it, and
  // rebuilding the list then would swallow the click that took the focus.
  ['f-type', 'f-vote', 'f-model'].forEach(function (id) { $(id).onchange = applyFilters; });
  $('filters').onsubmit = function (e) { e.preventDefault(); applyFilters(); };
  // The reset event fires before the fields change.
  $('filters').onreset = function () { setTimeout(applyFilters, 0); };

  $('more').onclick = function () {
    var next = shown + 1;
    shown += PAGE;
    renderList();
    $('item-' + next).focus();
  };

  $('refresh').onclick = function () {
    var btn = this;
    if (btn.getAttribute('aria-disabled') === 'true') return;
    btn.setAttribute('aria-disabled', 'true');
    load().then(function (result) {
      btn.removeAttribute('aria-disabled');
      if (result !== false) toast('Up to date');
    });
  };

  $('clear').onclick = function () {
    $('confirm-text').textContent = 'This permanently deletes ' + items.length +
      ' recorded posts and replies, with their votes. It cannot be undone.';
    $('confirm').returnValue = '';
    $('confirm').showModal();
  };
  $('confirm').onclose = function () {
    if (this.returnValue !== 'delete') return;
    request('/api/feedback/clear', { method: 'POST' })
      .then(function () { return load(); })
      .then(function (result) { if (result !== false) toast('All records deleted'); })
      .catch(function (err) {
        failedControl = $('clear');
        toast('Records not deleted. ' + err.message, true);
      });
  };

  load();
})();
</script>
</body>
</html>`;
}
