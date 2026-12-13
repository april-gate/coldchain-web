/* April Gate — site.js (public marketing pages only; see site.css).
   Mobile nav menu. Loaded with `defer`. */
(function () {
  var nav = document.querySelector('.site-nav');
  var btn = nav && nav.querySelector('.site-nav-menu');
  if (!btn) return;

  function setOpen(open) {
    nav.classList.toggle('is-open', open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.textContent = open ? 'Close' : 'Menu';
  }
  btn.addEventListener('click', function () { setOpen(!nav.classList.contains('is-open')); });
  // Close after following a link (e.g. "How it works" on the same page) and on Escape.
  nav.querySelectorAll('.site-nav-links a').forEach(function (a) {
    a.addEventListener('click', function () { setOpen(false); });
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && nav.classList.contains('is-open')) { setOpen(false); btn.focus(); }
  });
})();
