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

/* Sticky mobile CTA (index): visible only after the hero CTA has scrolled
   out of view upward. CSS shows the bar at ≤768px only. */
(function () {
  var bar = document.getElementById('sticky-cta');
  var hero = document.getElementById('hero-cta');
  if (!bar || !hero || !('IntersectionObserver' in window)) return;
  document.body.classList.add('has-sticky-cta');
  new IntersectionObserver(function (entries) {
    var e = entries[0];
    var past = !e.isIntersecting && e.boundingClientRect.top < 0;
    bar.classList.toggle('is-visible', past);
  }).observe(hero);
})();
