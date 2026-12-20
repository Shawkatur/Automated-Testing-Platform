/** Single-page "TaskNest" demo app used as the target of the sample frontend/E2E suites. */
export const DEMO_PAGE = /* html */ `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>TaskNest - demo app</title>
<style>
  *{box-sizing:border-box} body{margin:0;font:15px/1.5 system-ui,sans-serif;background:#f4f5f7;color:#1d1d1f}
  header{display:flex;align-items:center;justify-content:space-between;padding:12px 20px;background:#1f3a5f;color:#fff}
  header .brand{font-weight:700;font-size:18px}
  nav ul{list-style:none;display:flex;gap:16px;margin:0;padding:0} nav a{color:#fff;text-decoration:none;opacity:.85} nav a.active{opacity:1;font-weight:600}
  #menu-toggle{display:none;background:none;border:1px solid #fff6;color:#fff;border-radius:6px;padding:4px 10px;font-size:18px}
  main{max-width:720px;margin:32px auto;padding:0 16px}
  .card{background:#fff;border-radius:10px;padding:24px;box-shadow:0 1px 3px #0002}
  label{display:block;margin:12px 0 4px;font-weight:600} input{width:100%;padding:10px;border:1px solid #ccd;border-radius:6px;font-size:15px}
  button.primary{margin-top:16px;background:#2563eb;color:#fff;border:0;border-radius:6px;padding:10px 18px;font-size:15px;cursor:pointer}
  .error{color:#b91c1c;margin-top:12px;min-height:1.5em}
  #todo-form{display:flex;gap:8px} #todo-form input{flex:1} #todo-form button{margin-top:0}
  #todo-list{list-style:none;padding:0} #todo-list li{display:flex;justify-content:space-between;padding:10px 0;border-bottom:1px solid #eee}
  #todo-list li.done span{text-decoration:line-through;color:#888}
  .hidden{display:none!important}
  @media (max-width: 768px){
    #menu-toggle{display:block}
    nav{position:absolute;top:52px;left:0;right:0;background:#1f3a5f;display:none} nav.open{display:block}
    nav ul{flex-direction:column;padding:12px 20px}
  }
</style></head>
<body>
<header id="app-header" class="hidden">
  <span class="brand">TaskNest</span>
  <button id="menu-toggle" aria-label="Toggle menu" aria-expanded="false">☰</button>
  <nav id="nav-menu"><ul>
    <li><a href="#/todos" data-nav="todos">Todos</a></li>
    <li><a href="#/profile" data-nav="profile">Profile</a></li>
    <li><a href="#/login" id="logout">Log out</a></li>
  </ul></nav>
</header>
<main>
  <section id="login-view" class="card">
    <h1>Sign in to TaskNest</h1>
    <form id="login-form" novalidate>
      <label for="email">Email</label><input id="email" type="email" autocomplete="username">
      <label for="password">Password</label><input id="password" type="password" autocomplete="current-password">
      <button class="primary" id="login-btn" type="submit">Sign in</button>
      <div class="error" id="login-error" role="alert"></div>
    </form>
    <p style="color:#666;font-size:13px">Demo credentials: demo@example.com / demo123</p>
  </section>
  <section id="todos-view" class="card hidden">
    <h1 id="page-title">My todos</h1>
    <form id="todo-form"><input id="new-todo" placeholder="What needs doing?" aria-label="New todo"><button class="primary" id="add-todo" type="submit">Add</button></form>
    <div class="error" id="todo-error"></div>
    <p id="todo-count"></p>
    <ul id="todo-list"></ul>
  </section>
  <section id="profile-view" class="card hidden">
    <h1>Profile</h1>
    <p>Signed in as <strong id="profile-email"></strong></p>
  </section>
</main>
<script>
const $ = (s) => document.querySelector(s);
const api = async (path, opts = {}) => {
  const res = await fetch('/demo/api' + path, { ...opts, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + (localStorage.demoToken || ''), ...(opts.headers || {}) } });
  const body = res.status === 204 ? null : await res.json();
  if (!res.ok) throw Object.assign(new Error(body && body.error || res.statusText), { status: res.status });
  return body;
};
function show(view) {
  for (const v of ['login', 'todos', 'profile']) $('#' + v + '-view').classList.toggle('hidden', v !== view);
  $('#app-header').classList.toggle('hidden', view === 'login');
  document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === view));
  $('#nav-menu').classList.remove('open');
}
async function loadTodos() {
  const { items, total } = await api('/todos');
  $('#todo-count').textContent = total + ' item' + (total === 1 ? '' : 's');
  $('#todo-list').innerHTML = '';
  for (const t of items) {
    const li = document.createElement('li'); li.className = t.done ? 'done' : ''; li.dataset.id = t.id;
    const span = document.createElement('span'); span.textContent = t.title; li.append(span);
    const del = document.createElement('button'); del.textContent = 'Delete'; del.className = 'delete';
    del.onclick = async () => { await api('/todos/' + t.id, { method: 'DELETE' }); loadTodos(); };
    li.append(del); $('#todo-list').append(li);
  }
}
async function route() {
  const hash = location.hash || '#/login';
  if (!localStorage.demoToken || hash === '#/login') { localStorage.removeItem('demoToken'); return show('login'); }
  if (hash === '#/profile') { show('profile'); $('#profile-email').textContent = localStorage.demoEmail; return; }
  show('todos');
  try { await loadTodos(); } catch (e) { if (e.status === 401) location.hash = '#/login'; }
}
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault(); $('#login-error').textContent = '';
  try {
    const { token, user } = await api('/login', { method: 'POST', body: JSON.stringify({ email: $('#email').value, password: $('#password').value }) });
    localStorage.demoToken = token; localStorage.demoEmail = user.email; location.hash = '#/todos';
  } catch (err) { $('#login-error').textContent = err.message; }
});
$('#todo-form').addEventListener('submit', async (e) => {
  e.preventDefault(); $('#todo-error').textContent = '';
  try { await api('/todos', { method: 'POST', body: JSON.stringify({ title: $('#new-todo').value }) }); $('#new-todo').value = ''; await loadTodos(); }
  catch (err) { $('#todo-error').textContent = err.message; }
});
$('#menu-toggle').addEventListener('click', () => {
  const open = $('#nav-menu').classList.toggle('open'); $('#menu-toggle').setAttribute('aria-expanded', String(open));
});
window.addEventListener('hashchange', route);
route();
</script>
</body></html>`;
