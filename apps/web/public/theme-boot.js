// Applies the saved appearance before the first paint. A static file: the
// Content-Security-Policy allows no inline scripts. Display preference only.
/* global window, document */
(function () {
  var mode = 'light';
  try {
    var saved = localStorage.getItem('coldoutbox:theme');
    if (saved === 'dark' || saved === 'light') mode = saved;
    else if (window.matchMedia('(prefers-color-scheme: dark)').matches) mode = 'dark';
  } catch {
    mode = 'light';
  }
  document.documentElement.setAttribute('data-mode', mode);
})();
