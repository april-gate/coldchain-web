/* April Gate — operator session bar (every /operator/ page).
 *
 * Fills #agSession in the nav from /api/me: organization (a switcher when the
 * user belongs to more than one), email, role and Sign out. Adds the demo
 * banner ("Demo account: read-only sample data.") and the staff bar ("Viewing
 * <Organization> as April Gate staff."). Elements marked
 * data-requires="writeDeployments|deviceSetup|admin" are hidden when the role
 * can't do that; the server refuses those actions anyway.
 *
 * CSP-safe: no inline handlers, no innerHTML, text set with textContent.
 */
(function () {
  var slot = document.getElementById('agSession');

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function banners() {
    var box = document.querySelector('.ag-banners');
    if (box) return box;
    box = el('div', 'ag-banners');
    var nav = document.querySelector('nav');
    if (nav) nav.appendChild(box); else document.body.insertBefore(box, document.body.firstChild);
    return box;
  }
  function banner(cls, text, role) {
    var b = el('div', 'ag-banner ' + cls, text);
    b.setAttribute('role', role || 'status');
    banners().appendChild(b);
    return b;
  }
  // <html data-can-write-deployments="0"> etc.; session.css hides
  // [data-requires=…] elements, including ones a page renders later.
  function applyPermissions(can) {
    var root = document.documentElement;
    root.setAttribute('data-can-write-deployments', can.writeDeployments ? '1' : '0');
    root.setAttribute('data-can-device-setup', can.deviceSetup ? '1' : '0');
    root.setAttribute('data-can-admin', can.admin ? '1' : '0');
  }
  function signedOut() {
    location.replace('/auth/login?return_to=' + encodeURIComponent(location.pathname + location.search));
  }

  fetch('/api/me', { cache: 'no-store', credentials: 'same-origin' })
    .then(function (r) { if (r.status === 401) { signedOut(); throw new Error('signed out'); } return r.json(); })
    .then(function (me) {
      if (!me || !me.ok) return;
      window.agSession = me;
      applyPermissions(me.can || {});
      if (me.demo) banner('ag-banner--demo', 'Demo account: read-only sample data.');
      if (me.staff_view) banner('ag-banner--staff', 'Viewing ' + me.organization.name + ' as April Gate staff.');
      if (!slot) return;

      var wrap = el('span', 'ag-session-inner');
      if (me.organizations && me.organizations.length > 1) {
        var label = el('label', 'ag-visually-hidden', 'Organization');
        label.setAttribute('for', 'agOrgSwitch');
        var sel = el('select', 'ag-org-switch');
        sel.id = 'agOrgSwitch';
        me.organizations.forEach(function (o) {
          var opt = el('option', null, o.name + (o.status === 'demo' ? ' (demo)' : ''));
          opt.value = o.id;
          if (o.id === me.organization.id) opt.selected = true;
          sel.appendChild(opt);
        });
        sel.addEventListener('change', function () {
          sel.disabled = true;
          fetch('/auth/switch', {
            method: 'POST', credentials: 'same-origin', cache: 'no-store',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ organization_id: sel.value })
          }).then(function (r) { return r.json().then(function (j) { return { r: r, j: j }; }); })
            .then(function (x) {
              if (x.r.ok && x.j.ok) { location.assign('/operator/'); return; }
              sel.disabled = false; sel.value = me.organization.id;
              alertBox(x.j.error || 'Could not switch organization.');
            })
            .catch(function () { sel.disabled = false; sel.value = me.organization.id; alertBox('Could not switch organization.'); });
        });
        wrap.appendChild(label);
        wrap.appendChild(sel);
      } else {
        wrap.appendChild(el('span', 'ag-org', me.organization.name));
      }
      var who = el('span', 'ag-user', (me.user.email || 'Signed in') + (me.role ? ' · ' + me.role : ''));
      wrap.appendChild(who);
      var out = el('a', 'ag-signout', 'Sign out');
      out.href = '/auth/logout';
      wrap.appendChild(out);
      slot.textContent = '';
      slot.appendChild(wrap);
    })
    .catch(function () { /* signed out (redirecting) or offline: leave the bar empty */ });

  function alertBox(msg) {
    var b = banner('ag-banner--error', msg, 'alert');
    setTimeout(function () { b.remove(); }, 6000);
  }
})();
