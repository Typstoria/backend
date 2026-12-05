// Client metadata and project names are inserted as text by the browser script.
export function consentPage(nonce: string, sharesWebOrigin: boolean): string {
  return String.raw`<!doctype html>
<html lang="uk">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Доступ до Typstoria</title>
<style nonce="${nonce}">
  :root { font: 16px/1.5 system-ui, sans-serif; color: #102b49; background: #f1f6fa; }
  body { margin: 0; padding: clamp(12px, 4vw, 32px); }
  main { max-width: 34rem; margin: 0 auto; padding: clamp(16px, 4vw, 28px); background: white; border: 1px solid #cfdde7; border-radius: 12px; overflow-wrap: anywhere; }
  h1 { margin: 0 0 16px; font-size: 1.45rem; }
  p, form, details, fieldset { margin: 0 0 16px; }
  ul { padding-inline-start: 1.3rem; }
  summary, label, button { cursor: pointer; }
  form > label { display: grid; gap: 4px; margin-bottom: 12px; }
  input, button, .sign-in { box-sizing: border-box; min-height: 44px; border: 1px solid #cfdde7; border-radius: 6px; background: white; color: inherit; padding: 8px 12px; font: inherit; }
  button:disabled { opacity: .55; cursor: default; }
  input[type=checkbox] { min-height: 0; padding: 0; }
  .primary, .sign-in { border-color: #096b88; background: #096b88; color: white; }
  .sign-in { display: inline-block; text-decoration: none; }
  fieldset { min-width: 0; padding: 8px 12px; border: 1px solid #cfdde7; border-radius: 6px; }
  legend { font-weight: 600; }
  #projects label { display: flex; align-items: center; gap: 8px; min-height: 44px; }
  #projects label + label { border-top: 1px solid #e1e9ee; }
  #projects p { margin: 8px 0; }
  #status { color: #a03036; margin: 12px 0 0; }
  #status:empty { display: none; }
</style>
<body><main>
<h1>Доступ до Typstoria</h1>
<div id="request" hidden>
  <p id="client"></p>
  <details><summary>Запитані дозволи</summary><ul id="scopes"></ul><p id="redirect"></p></details>
</div>
<div id="web-login" hidden>
  <p>Увійдіть у Typstoria, щоб вибрати проєкти для підключення.</p>
  <p><a id="sign-in" class="sign-in">Увійти в Typstoria</a></p>
</div>
<div id="standalone-login" hidden>
  <form id="login">
    <label>Електронна пошта <input name="email" type="email" autocomplete="username" required></label>
    <label>Пароль <input name="password" type="password" autocomplete="current-password" required></label>
    <button class="primary">Увійти</button>
  </form>
  <details><summary>Вхід з іншого сеансу</summary>
    <form id="token">
      <label>Токен доступу Typstoria <input name="token" type="password" autocomplete="off" required></label>
      <button>Продовжити</button>
    </form>
  </details>
</div>
<form id="grant" hidden>
  <p id="account"></p>
  <p id="access-summary">Застосунок отримає доступ до вибраних проєктів на строк до 30 днів.</p>
  <fieldset><legend>Проєкти</legend><div id="projects"></div><button type="button" id="more" hidden>Показати ще</button></fieldset>
  <button id="allow" class="primary" disabled>Дозволити доступ</button>
</form>
<button type="button" id="deny" disabled>Відхилити</button>
<p id="status" role="alert"></p>
</main>
<script nonce="${nonce}">
const sharesWebOrigin = ${sharesWebOrigin};
const $ = (id) => document.getElementById(id);
const sessionKey = 'typstoria.session';
const projectKey = 'typstoria.mcp-project';
const scopeLabels = {
  'projects:read': 'Перегляд проєктів',
  'documents:read': 'Перегляд документів і файлів',
  'context:read': 'Перегляд контексту й матеріалів',
  'annotations:read': 'Перегляд анотацій',
  'history:read': 'Перегляд історії версій',
  'changes:read': 'Перегляд пропозицій змін',
  'changes:propose': 'Створення пропозицій змін',
  'uploads:stage': 'Завантаження ресурсів для пропозицій',
  'compile:run': 'Компіляція та перевірка пропозицій',
  'compile:read': 'Перегляд результатів компіляції',
};
const errorMessages = {
  interaction_expired: 'Запит на підключення застарів. Почніть підключення ще раз у застосунку.',
  interaction_already_completed: 'Запит уже опрацьовано. Поверніться до застосунку.',
  invalid_project_selection: 'Вибрані проєкти недоступні. Оновіть сторінку й перевірте вибір.',
  connection_limit: 'Досягнуто ліміту підключень. Відкличте невикористане підключення в налаштуваннях облікового запису.',
};
let accessToken, cursor, busy = false, ready = false, leaving = false;
const rendered = new Set();
let hint;
function stored(key) {
  try {
    return JSON.parse(localStorage.getItem(key) || 'null');
  } catch {
    return null;
  }
}
async function send(url, options) {
  let response;
  try {
    response = await fetch(url, options);
  } catch {
    throw Error('Не вдалося з’єднатися з Typstoria. Спробуйте ще раз.');
  }
  if (response.ok) return response.json();
  const error = await response.json().catch(() => ({}));
  const message = response.status === 401
    ? 'Не вдалося підтвердити вхід. Увійдіть у Typstoria й повторіть дію.'
    : Object.hasOwn(errorMessages, error.error) ? errorMessages[error.error] : 'Не вдалося виконати дію. Спробуйте ще раз.';
  if (response.status === 401 && accessToken) {
    try {
      if (sharesWebOrigin && stored(sessionKey)?.accessToken === accessToken)
        localStorage.removeItem(sessionKey);
    } catch {
      // Browser storage can be unavailable.
    }
    accessToken = undefined;
    $('grant').hidden = true;
    $('web-login').hidden = !sharesWebOrigin;
    $('standalone-login').hidden = sharesWebOrigin;
  }
  throw Error(message);
}
function headers() {
  return { 'Content-Type': 'application/json', ...(accessToken ? { Authorization: 'Bearer ' + accessToken } : {}) };
}
function syncControls() {
  const locked = busy || leaving;
  $('allow').disabled = locked || !$('projects').querySelector(':checked');
  $('more').disabled = locked;
  $('deny').disabled = locked || !ready;
}
async function run(action) {
  if (busy || leaving) return;
  busy = true;
  $('status').textContent = '';
  syncControls();
  try {
    await action();
  } catch (error) {
    $('status').textContent = error.message;
  } finally {
    busy = false;
    syncControls();
  }
}
function addProject(project, checked = false) {
  if (rendered.has(project.id)) return;
  rendered.add(project.id);
  const label = document.createElement('label');
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.name = 'project';
  box.value = project.id;
  box.checked = checked;
  label.append(box, project.title);
  $('projects').append(label);
}
async function projects() {
  const params = new URLSearchParams({ limit: '20' });
  if (cursor) params.set('cursor', cursor);
  const data = await send('/api/projects?' + params, { headers: headers() });
  for (const project of data.items) addProject(project);
  cursor = data.nextCursor;
  $('more').hidden = !cursor;
  if (!rendered.size) {
    const empty = document.createElement('p');
    empty.textContent = 'У цьому обліковому записі ще немає проєктів.';
    $('projects').append(empty);
  }
}
async function signedIn() {
  const account = await send('/api/auth/me', { headers: headers() });
  if (!account.emailVerified) {
    $('status').textContent = 'Підтвердьте електронну пошту в Typstoria й оновіть цю сторінку.';
    return;
  }
  $('account').textContent = account.email;
  $('projects').replaceChildren();
  rendered.clear();
  cursor = null;
  hint = stored(projectKey);
  const age = Date.now() - hint?.createdAt;
  if (hint?.userId === account.id && age >= 0 && age < 600000 &&
      Number.isInteger(hint.projectId) && hint.projectId > 0 && hint.projectId <= 2147483647) {
    const pending = await fetch('/api/projects/' + hint.projectId, { headers: headers() }).catch(() => null);
    if (pending?.ok) addProject(await pending.json(), true);
  }
  await projects();
  $('grant').hidden = false;
  $('web-login').hidden = true;
  $('standalone-login').hidden = true;
}
async function initialize() {
  const data = await send(location.pathname + '/details');
  $('client').textContent = 'Застосунок «' + data.name + '» просить доступ.';
  $('redirect').textContent = 'Після підтвердження ви повернетеся до ' + new URL(data.redirectUri).host + '.';
  for (const scope of data.scopes) {
    const item = document.createElement('li');
    item.textContent = scopeLabels[scope] || 'Додатковий дозвіл';
    $('scopes').append(item);
  }
  if (data.scopes.includes('changes:propose'))
    $('access-summary').textContent += ' Пропозиції змін ви підтверджуєте в редакторі.';
  $('request').hidden = false;
  ready = true;
  if (sharesWebOrigin) {
    $('sign-in').href = '/auth/login?' + new URLSearchParams({ returnTo: location.pathname });
    const session = stored(sessionKey);
    if (typeof session?.accessToken === 'string' && Date.parse(session.expiresAt) > Date.now()) {
      accessToken = session.accessToken;
      await signedIn();
      return;
    }
    $('web-login').hidden = false;
  } else {
    $('standalone-login').hidden = false;
  }
}
$('login').onsubmit = (event) => {
  event.preventDefault();
  void run(async () => {
    const body = Object.fromEntries(new FormData(event.target));
    event.target.reset();
    accessToken = (await send('/api/auth/login', { method: 'POST', headers: headers(), body: JSON.stringify(body) })).accessToken;
    await signedIn();
  });
};
$('token').onsubmit = (event) => {
  event.preventDefault();
  void run(async () => {
    accessToken = new FormData(event.target).get('token').trim();
    event.target.reset();
    await signedIn();
  });
};
$('more').onclick = () => void run(projects);
$('projects').onchange = syncControls;
async function finish(body) {
  const result = await send(location.pathname, { method: 'POST', headers: headers(), body: JSON.stringify(body) });
  accessToken = undefined;
  try {
    const latest = stored(projectKey);
    if (hint && latest?.createdAt === hint.createdAt && latest.userId === hint.userId)
      localStorage.removeItem(projectKey);
  } catch {
    // An expired hint is ignored.
  }
  leaving = true;
  location.replace(result.resumeUrl);
}
$('grant').onsubmit = (event) => {
  event.preventDefault();
  void run(async () => {
    const projectIds = new FormData(event.target).getAll('project').map(Number);
    if (!projectIds.length || projectIds.length > 50) throw Error('Виберіть від 1 до 50 проєктів.');
    await finish({ projectIds });
  });
};
$('deny').onclick = () => void run(() => finish({ deny: true }));
void run(initialize);
</script></body></html>`;
}
